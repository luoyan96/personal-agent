import { AssistantStickerId, OpenImResearchPointer } from '@research-agent-platform/contracts'
import { randomUUID } from 'node:crypto'
import { authorizeAssistantProactiveDelivery } from './personal-priority-worker.js'
import { transaction } from './database.js'
import { ApiError } from './errors.js'
import { serviceFor } from './execution-worker.js'
import { OpenImBridge } from './openim-bridge.js'
import { imConfiguration } from './openim-client.js'
import type { DatabaseSync } from 'node:sqlite'
import type { Config } from './config.js'
import { OpenImClient } from './openim-client.js'
import { isDatabaseBusy, waitForWorkerDatabase } from './worker-database.js'

const progressTransportAttempts = 3

export class OpenImWorker {
  readonly owner=randomUUID()
  readonly bridge:OpenImBridge
  private retryAfter=0
  private checkedFriends=new Map<string,number>()
  constructor(readonly db:DatabaseSync,readonly config:Config,client=new OpenImClient(config)){this.bridge=new OpenImBridge(db,config,client)}
  snapshot(id:string){
    if(this.db.prepare("SELECT 1 FROM personal_followups WHERE fired_message_id=? AND status IN ('completed','cancelled')").get(id))throw new Error('Followup delivery stopped')
    const row=this.db.prepare('SELECT m.document,c.owner_id FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id WHERE m.id=?').get(id)!
    const document=JSON.parse(String(row.document)),turn=document.turnId?this.db.prepare(`SELECT owner_id,
      json_extract(request_json,'$.assistantSticker.messageId') sticker_message_id,
      json_extract(request_json,'$.assistantSticker.id') sticker_id FROM chat_turns WHERE id=?`).get(document.turnId):null
    const contact=document.senderContactId?this.db.prepare('SELECT owner_id,kind FROM chat_contacts WHERE id=?').get(document.senderContactId):null
    const owner=String(turn?.owner_id??(document.origin==='human'?contact?.owner_id:null)??row.owner_id),actor=serviceFor(this.db,owner,this.config).c.actor,chat=this.bridge.chat(actor),message=chat.projectedMessage(id),mapping=this.bridge.mapping(chat,message.conversationId)
    if((document.origin==='model'&&document.turnId||document.noticeId)&&message.text!==document.text)throw Error('Message sources are no longer authorized')
    authorizeAssistantProactiveDelivery(chat,message)
    const senderContact=message.senderContactId??chat.human().id,sender=this.bridge.identity(chat,senderContact),pointer=OpenImResearchPointer.parse({type:'research_message',bridgeVersion:'1.0.0',conversationId:message.conversationId,messageId:id,sequence:message.sequence})
    const stickerId=message.origin==='model'&&message.turnId&&turn?.sticker_message_id===message.id
      ? AssistantStickerId.safeParse(turn.sticker_id).data : undefined
    const extension=stickerId ? JSON.stringify({type:'dafeiyu_sticker',version:1,id:stickerId}) : ''
    return {actor,mapping,sender,pointer,extension}
  }
  async tick(){
    if(Date.now()<this.retryAfter)return false
    try{imConfiguration(this.config)}catch{return false}
    // A busy local database is independent of remote delivery. Retry only
    // the transaction and keep every provisioning/send request outside it.
    const write = <T>(operation:()=>T) => waitForWorkerDatabase(()=>transaction(this.db,operation))
    const revoked=await write(()=>{
      const lease=this.db.prepare(`SELECT l.*,i.user_id FROM im_token_leases l JOIN sessions s ON s.token_hash=l.session_hash JOIN auth_accounts a ON a.member_id=l.member_id JOIN chat_contacts c ON c.owner_id=l.member_id AND c.kind='human' JOIN im_identities i ON i.contact_id=c.id
        WHERE (l.state='ready' AND (l.expires_at<=? OR s.expires_at<=? OR s.revoked_at IS NOT NULL OR a.disabled=1)) OR (l.state!='ready' AND l.operation_until<=?) LIMIT 1`).get(new Date().toISOString(),new Date().toISOString(),Date.now())
      if(!lease)return null
      const operationID=randomUUID();this.db.prepare("UPDATE im_token_leases SET state='revoking',operation_id=?,operation_until=? WHERE member_id=? AND platform_id=?").run(operationID,Date.now()+120000,lease.member_id!,lease.platform_id!)
      return {member_id:String(lease.member_id),platform_id:Number(lease.platform_id),user_id:String(lease.user_id),operationID}
    })
    if(revoked){
      try{await this.bridge.client.request('/auth/force_logout',{userID:revoked.user_id,platformID:revoked.platform_id});await write(()=>this.db.prepare('DELETE FROM im_token_leases WHERE member_id=? AND platform_id=? AND operation_id=?').run(revoked.member_id!,revoked.platform_id!,revoked.operationID))}
      catch{this.retryAfter=Date.now()+10000;await write(()=>this.db.prepare('UPDATE im_token_leases SET operation_until=? WHERE member_id=? AND platform_id=? AND operation_id=?').run(this.retryAfter,revoked.member_id!,revoked.platform_id!,revoked.operationID));return false}
      return true
    }
    const friendOwner=await write(()=>this.db.prepare("SELECT DISTINCT l.member_id FROM im_token_leases l JOIN sessions s ON s.token_hash=l.session_hash JOIN auth_accounts a ON a.member_id=l.member_id WHERE l.state='ready' AND l.expires_at>? AND s.expires_at>? AND s.revoked_at IS NULL AND a.disabled=0 ORDER BY l.member_id").all(new Date().toISOString(),new Date().toISOString()).find(row=>(this.checkedFriends.get(String(row.member_id))??0)<Date.now()-60000))
    if(friendOwner){
      this.checkedFriends.set(String(friendOwner.member_id),Date.now())
      try{await this.bridge.reconcileFriends(serviceFor(this.db,String(friendOwner.member_id),this.config).c.actor)}catch(error){if(!isDatabaseBusy(error))this.retryAfter=Date.now()+10000;return false}
    }
    // A membership change blocks SDK group sends until this live reconciliation removes stale recipients.
    const changed=await write(()=>this.db.prepare("SELECT i.conversation_id,m.owner_id FROM im_conversations i JOIN chat_conversations c ON c.id=i.conversation_id JOIN chat_members x ON x.conversation_id=c.id AND x.status='joined' JOIN chat_contacts m ON m.id=x.contact_id AND m.kind='human' JOIN auth_accounts a ON a.member_id=m.owner_id AND a.disabled=0 WHERE i.group_id IS NOT NULL AND (i.status='pending' OR i.synced_version!=json_extract(c.document,'$.version')) ORDER BY i.updated_at,(m.owner_id=c.owner_id) DESC LIMIT 1").get())
    if(changed){try{const actor=serviceFor(this.db,String(changed.owner_id),this.config).c.actor;const mapped=await this.bridge.syncConversation(actor,String(changed.conversation_id));if(mapped.transportStatus!=='ready'){this.retryAfter=Date.now()+10000;return false}}catch(error){if(!isDatabaseBusy(error))this.retryAfter=Date.now()+10000;return false}}
    const claim=await write(()=>{
      // Only an expired claim with no persisted submission can be reclaimed.
      // Historic/restored uncertain rows remain quarantined, even with no ID.
      const now=Date.now()
      this.db.prepare(`UPDATE im_message_outbox SET status=CASE WHEN operation_id IS NOT NULL THEN 'uncertain'
        WHEN attempts>=? AND EXISTS (SELECT 1 FROM assistant_progress_deliveries p WHERE p.message_id=im_message_outbox.message_id)
        THEN 'denied' ELSE 'pending' END,lease_until=NULL,updated_at=? WHERE status='sending' AND lease_until<=?`)
        .run(progressTransportAttempts,new Date(now).toISOString(),now)
      const row=this.db.prepare(`SELECT o.message_id,o.attempts,p.message_id IS NOT NULL progress
        FROM im_message_outbox o LEFT JOIN assistant_progress_deliveries p ON p.message_id=o.message_id
        WHERE o.status='pending' AND o.operation_id IS NULL AND coalesce(p.retry_at,0)<=? ORDER BY o.rowid LIMIT 1`).get(now)
      if(!row)return null
      try{this.snapshot(String(row.message_id))}catch(error){if(isDatabaseBusy(error))throw error;this.db.prepare("UPDATE im_message_outbox SET status='denied' WHERE message_id=?").run(row.message_id!);return ''}
      const leaseUntil=Date.now()+120000,attempt=Number(row.attempts)+1
      const changed=this.db.prepare("UPDATE im_message_outbox SET status='sending',lease_until=?,attempts=?,updated_at=? WHERE message_id=? AND status='pending' AND operation_id IS NULL AND attempts=?").run(leaseUntil,attempt,new Date().toISOString(),row.message_id!,row.attempts!)
      return changed.changes===1?{id:String(row.message_id),attempt,leaseUntil,progress:row.progress===1}:null
    })
    if(claim===null)return false;if(!claim)return true
    const {id,attempt,leaseUntil,progress}=claim
    let sending=false,operationID:string|null=null
    try{
      const value=await write(()=>this.snapshot(id))
      const synced=await this.bridge.syncConversation(value.actor,value.mapping.researchConversationId)
      if(synced.transportStatus!=='ready')throw new Error('Transport not ready')
      operationID=randomUUID()
      const submission=await write(()=>{
        // Recheck the whole message and mapping after any lock wait, in the
        // same transaction that records the submission fence.
        const current=this.snapshot(id),{mapping,sender,pointer,extension}=current
        if(mapping.transportStatus!=='ready')throw new Error('Transport not ready')
        const chat=this.bridge.chat(current.actor),self=this.bridge.identity(chat,chat.human().id).userID
        const changed=this.db.prepare("UPDATE im_message_outbox SET operation_id=? WHERE message_id=? AND status='sending' AND attempts=? AND lease_until=? AND lease_until>? AND operation_id IS NULL").run(operationID,id,attempt,leaseUntil,Date.now())
        return changed.changes===1?{mapping,sender,pointer,extension,self}:null
      })
      if(!submission)throw new Error('IM claim no longer owned')
      const {mapping,sender,pointer,extension,self}=submission
      sending=true
      const response=await this.bridge.client.request('/msg/send_msg',{sendID:sender.userID,recvID:mapping.groupID?'':sender.userID===self?mapping.peerUserID:self,groupID:mapping.groupID??'',senderNickname:sender.contact.displayName,senderFaceURL:'',senderPlatformID:10,sessionType:mapping.groupID?3:1,contentType:110,content:{data:JSON.stringify(pointer),description:extension?'大肥鱼表情':'科研协作记录',extension},isOnlineOnly:false,notOfflinePush:true},operationID)
      // A successful remote response is evidence of receipt. Retry its local
      // persistence on SQLite contention without submitting the message again.
      await write(()=>this.db.prepare("UPDATE im_message_outbox SET status='sent',lease_until=NULL,server_message_id=coalesce(nullif(?,''),server_message_id),updated_at=? WHERE message_id=? AND attempts=? AND operation_id=? AND status IN ('sending','uncertain','sent')").run(String(response.serverMsgID??''),new Date().toISOString(),id,attempt,operationID))
    }catch(error){
      // A lost send response is not proof of failure: never blindly replay and duplicate an IM message.
      const at=Date.now()
      const revoked=error instanceof ApiError && ['FORBIDDEN','NOT_FOUND'].includes(error.code) ||
        error instanceof Error && error.message==='AUTHORITY_REVOKED'
      const abandoned=progress && !sending && (revoked || attempt>=progressTransportAttempts)
      const status=sending?'uncertain':abandoned?'denied':'pending'
      await write(()=>{
        const result=this.db.prepare("UPDATE im_message_outbox SET status=?,lease_until=NULL,updated_at=? WHERE message_id=? AND status='sending' AND attempts=? AND lease_until=? AND operation_id IS ?")
          .run(status,new Date(at).toISOString(),id,attempt,leaseUntil,sending?operationID:null)
        if(progress && status==='pending' && result.changes===1)
          this.db.prepare('UPDATE assistant_progress_deliveries SET retry_at=? WHERE message_id=?').run(at+60_000*2**(attempt-1),id)
      })
      if(progress)return true
      if(!sending){if(!isDatabaseBusy(error))this.retryAfter=Date.now()+10000;return false}
    }
    return true
  }
}
