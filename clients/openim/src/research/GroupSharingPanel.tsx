import { Alert, Button, Input, Modal, Select, Spin, Tag } from 'antd';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Conversation, RequestFor } from '@research-agent-platform/contracts';
import { useConversationStore } from '@/store';
import { researchApi } from './api';
import { locateMessage, timelineScope } from './chat-timeline';
import { useResearchStore } from './store';
import { usePersonalOperation } from './usePersonalOperation';
import { useResearchRead } from './useResearchRead';
import { useWorkspaceAvailability } from './useWorkspaceAvailability';
import { useWorkspaceConversation } from './workspace-api';
import { GroupAssignmentDraft } from './GroupAssignmentDraft';
import { notifyGroupOrganizationChanged, useGroupOrganization } from './GroupOrganization';
import { GroupProjectReferences } from './TeamProjectReferences';

type Change = RequestFor<'changeGroupSharing'>['body'];
const kindNames = { decision:'决定', constraint:'约束', open_question:'未决问题', next_step:'下一步', task_draft:'任务草案' };

export function GroupSharingPanel({group}:{group:Conversation}) {
  const service = useWorkspaceAvailability(true);
  const supported = service.supports(79);
  const organizationSupported = service.supports(86);
  const [open,setOpen] = useState(false);
  const [busy,setBusy] = useState(false);
  const inFlight = useRef(false);
  const [error,setError] = useState('');
  const [draft,setDraft] = useState<{kind:Exclude<keyof typeof kindNames,'task_draft'>;text:string;sourceMessageIds:string[]}>({kind:'decision',text:'',sourceMessageIds:[]});
  const [publishing,setPublishing] = useState(false);
  const [correction,setCorrection] = useState<{id:string;version:number;text:string}>();
  const [sourceId,setSourceId] = useState<string>();
  const [assignmentId,setAssignmentId] = useState<string>();
  const [minutes,setMinutes] = useState<30|60|120>(30);
  const navigate = useNavigate();
  const openConversation = useWorkspaceConversation();
  const generation = useResearchStore(s=>s.generation);
  const imId = useConversationStore(s=>s.currentConversation?.conversationID);
  const operation = usePersonalOperation(open,`group-sharing:${group.id}`);
  const read = useResearchRead(signal=>researchApi('groupSharing',{params:{id:group.id},signal}),`group-sharing:${group.id}`,open&&supported);
  const organization = useGroupOrganization(group.id,open&&organizationSupported);
  const orgSession = organization.data?.data.session;
  const evidence = useResearchRead(signal=>researchApi('chatMessages',{params:{id:group.id},query:{limit:100,afterSequence:Math.max(0,group.lastSequence-100)},signal}),
    `group-sharing-evidence:${group.id}`,open&&publishing);
  const source = useResearchRead(signal=>researchApi('chatMessageDetails',{params:{id:group.id,messageId:sourceId!},signal}),
    `group-sharing-source:${group.id}:${sourceId}`,open&&!!sourceId);
  const sourceMessage=source.data?.data.message;
  const change = async (body:Change, after?:(data:{id:string;conversationId?:string},isCurrent:()=>boolean)=>void|Promise<void>) => {
    const scope=operation.capture();
    if(!scope.isCurrent()||inFlight.current)return;
    inFlight.current=true;
    setError('');setBusy(true);
    try {
      const result=await researchApi('changeGroupSharing',{params:{id:group.id},body});
      if(scope.isCurrent()){
        await read.refresh();
        if(scope.isCurrent())await after?.(result.data,scope.isCurrent);
      }
    } catch(cause) { if(scope.isCurrent())setError(cause instanceof Error?cause.message:'处理失败，请重试。'); }
    finally { inFlight.current=false;if(scope.isCurrent())setBusy(false); }
  };
  const refreshOrganization=async()=>{notifyGroupOrganizationChanged(group.id);await organization.refresh();};
  const close=()=>{setOpen(false);setBusy(false);setError('');setCorrection(undefined);setSourceId(undefined);setAssignmentId(undefined);setPublishing(false);setDraft({kind:'decision',text:'',sourceMessageIds:[]});};
  if(!supported)return null;
  return <>
    <Button className="mb-3" block onClick={()=>setOpen(true)}>群共享记录</Button>
    <Modal title="群共享记录" open={open} onCancel={close} footer={null} width={620}>
      <p className="text-[var(--sub-text)]">在群聊中 @群助理 并请它整理讨论，或请它起草任务。</p>
      {organizationSupported&&<section className="my-3 space-y-2 rounded border border-[var(--gap-text)] p-3" aria-label="讨论整理">
        {organization.error&&<Alert type="error" message={organization.error} action={<Button size="small" onClick={()=>void organization.refresh()}>重试</Button>}/>}
        {organization.loading&&!organization.data&&!organization.error&&<Spin size="small"/>}
        {organization.data&&<>
          <Tag color={orgSession?'blue':undefined}>{orgSession?'讨论整理中':'讨论整理已关闭'}</Tag>
          {orgSession?<>
            <p>授权范围为本群自 {new Date(orgSession.startedAt).toLocaleTimeString()} 起的讨论，{new Date(orgSession.endsAt).toLocaleTimeString()} 自动结束。整理结果会出现在这里。</p>
            {organization.data.data.canManage&&<Button size="small" disabled={busy} onClick={()=>void change({action:'stop_organization',sessionId:orgSession.id},refreshOrganization)}>停止整理</Button>}
          </>:organization.data.data.canManage&&<>
            <p>从开启时起整理本群讨论。群成员可查看状态和共享记录。</p>
            <div className="flex flex-wrap gap-2">
              <Select aria-label="整理时长" size="small" value={minutes} onChange={setMinutes} disabled={busy}
                options={[{value:30,label:'30 分钟'},{value:60,label:'1 小时'},{value:120,label:'2 小时'}]}/>
              <Button size="small" disabled={busy} onClick={()=>void change({action:'start_organization',minutes},refreshOrganization)}>开启讨论整理</Button>
            </div>
          </>}
        </>}
      </section>}
      {open&&<GroupProjectReferences groupId={group.id}/>}
      {read.loading&&!read.data&&<Spin size="small"/>}
      {(error||read.error)&&<Alert type="error" message={error||read.error} action={<Button onClick={()=>void read.refresh()}>刷新</Button>}/>}
      {read.data?.data.canPublish&&<Button size="small" onClick={()=>setPublishing(v=>!v)}>{publishing?'收起发布表单':'发布共享条目'}</Button>}
      {publishing&&<div className="my-3 space-y-2">
        <Select aria-label="条目类型" value={draft.kind} options={(Object.keys(kindNames) as (keyof typeof kindNames)[]).filter(kind=>kind!=='task_draft').map(value=>({value,label:kindNames[value]}))}
          onChange={kind=>setDraft(v=>({...v,kind}))}/>
        <Input.TextArea aria-label="条目正文" value={draft.text} maxLength={1200} onChange={e=>setDraft(v=>({...v,text:e.target.value}))}/>
        <Select className="w-full" aria-label="选择来源消息" placeholder="选择本群近期来源消息" mode="multiple" value={draft.sourceMessageIds}
          loading={evidence.loading} options={evidence.data?.data.filter(item=>item.origin==='human'&&item.text&&item.text!=='这条消息已撤回').map(item=>({value:item.id,label:`#${item.sequence} ${item.text?.slice(0,75)}`}))}
          onChange={sourceMessageIds=>{
            if(sourceMessageIds.length>12){setError('每条共享记录最多可选择 12 条来源消息。');return;}
            setError('');setDraft(v=>({...v,sourceMessageIds}));
          }}/>
        {evidence.error&&<Alert type="error" message={evidence.error}/>}
        <Button disabled={busy||!draft.text.trim()||!draft.sourceMessageIds.length} onClick={()=>void change({action:'publish',...draft},()=>{
          setDraft({kind:'decision',text:'',sourceMessageIds:[]});setPublishing(false);
        })}>发布给本群</Button>
      </div>}
      {read.data&&!read.data.data.entries.length&&<p className="mt-3">当前没有可读取的群共享条目。</p>}
      {(read.data?.data.entries??[]).map(entry=>{
        const ref={id:entry.id,version:entry.version};
        const selected=entry.selectedVersion===entry.version;
        return <section key={entry.id} className="mt-3 space-y-2 rounded border border-[var(--gap-text)] p-3">
          <div><Tag>{kindNames[entry.kind]}</Tag><span>版本 {entry.version}</span>{entry.republished&&<Tag className="ml-2">重新发布</Tag>}
            {entry.selectedVersion!==null&&!selected&&<Tag color="gold" className="ml-2">已有新版本</Tag>}</div>
          <p className="whitespace-pre-wrap break-words">{entry.text}</p>
          {!!entry.sourceMessageIds.length&&<details><summary>来源消息</summary>{entry.sourceMessageIds.map((id,index)=><Button key={id} type="link" size="small" onClick={()=>setSourceId(id)}>打开来源 {index+1}</Button>)}</details>}
          {!!entry.history.length&&<details><summary>历史版本</summary>{entry.history.map(version=><p key={version.version} className="whitespace-pre-wrap">版本 {version.version} · {version.text}</p>)}</details>}
          <div className="flex flex-wrap gap-2">
            <Button size="small" disabled={busy} onClick={()=>Modal.confirm({title:selected?'打开个人助理？':'引用此版本到个人助理？',content:entry.text,
              okText:selected?'打开个人助理':'确认引用',onOk:()=>change({action:'confirm_personal',entry:ref},async(data,isCurrent)=>{
                if(data.conversationId)await openConversation(data.conversationId,isCurrent,'personal');
              })})}>{selected?'在个人助理查看':'引用到个人助理'}</Button>
            <Button size="small" disabled={busy} onClick={()=>setCorrection({...ref,text:entry.text})}>提出纠错</Button>
            {entry.canWithdraw&&<Button size="small" disabled={busy} onClick={()=>Modal.confirm({title:'重新发布给当前群成员？',content:entry.text,okText:'重新发布',onOk:()=>change({action:'republish',entry:ref})})}>重新发布</Button>}
            {entry.canWithdraw&&<Button size="small" danger disabled={busy} onClick={()=>Modal.confirm({title:'撤回这条共享记录？',content:'新的引用和已有摘录读取将停止。',okText:'撤回',onOk:()=>change({action:'withdraw',entry:ref})})}>撤回</Button>}
            {entry.kind==='task_draft'&&entry.canManage&&organizationSupported&&
              <Button size="small" disabled={busy} onClick={()=>setAssignmentId(value=>value===entry.id?undefined:entry.id)}>{assignmentId===entry.id?'收起分工草案':'核对分工草案'}</Button>}
            {entry.kind==='task_draft'&&entry.canManage&&!organizationSupported&&<Button size="small" disabled={busy} onClick={()=>Modal.confirm({title:'在任务模块准备这份草案？',content:entry.text,
              okText:'准备草案',onOk:()=>change({action:'open_task_draft',entry:ref},data=>navigate(`/workbench?view=history&plan=${encodeURIComponent(data.id)}`))})}>打开任务草案</Button>}
          </div>
          {open&&assignmentId===entry.id&&<GroupAssignmentDraft groupId={group.id} entry={ref} summary={entry.text} busy={busy}
            onClose={()=>setAssignmentId(undefined)} onDispatch={(body,onSent)=>void change(body,onSent)}/>}
          {correction?.id===entry.id&&<div className="space-y-2">
            <Input.TextArea aria-label="纠错建议" value={correction.text} maxLength={1200} onChange={e=>setCorrection({...correction,text:e.target.value})}/>
            {correction.version!==entry.version&&<Alert type="warning" message="条目已有新版本。请重新打开纠错表单核对内容。"/>}
            <Button size="small" disabled={busy||correction.version!==entry.version||!correction.text.trim()||correction.text.trim()===entry.text} onClick={()=>void change({action:'propose_correction',entry:{id:correction.id,version:correction.version},text:correction.text},()=>setCorrection(undefined))}>提交给原管理者</Button>
            <Button size="small" onClick={()=>setCorrection(undefined)}>取消</Button>
          </div>}
          {entry.corrections.map(proposal=><div key={proposal.id} className="border-t border-[var(--gap-text)] pt-2">
            <Tag>纠错建议 · 待审核</Tag><p className="whitespace-pre-wrap">{proposal.text}</p>
            {entry.canManage&&<div className="flex gap-2">{[true,false].map(approve=><Button key={String(approve)} size="small" disabled={busy} onClick={()=>Modal.confirm({
              title:approve?'通过建议并发布新版本？':'拒绝这条纠错建议？',content:proposal.text,okText:approve?'通过并发布':'拒绝',onOk:()=>change({action:'review_correction',entry:ref,correctionId:proposal.id,approve}),
            })}>{approve?'通过并发布':'拒绝'}</Button>)}</div>}
          </div>)}
        </section>;
      })}
    </Modal>
    <Modal title="群共享条目的来源" open={open&&!!sourceId} onCancel={()=>setSourceId(undefined)} footer={null}>
      {source.loading&&!source.data&&<Spin size="small"/>}
      {source.error&&<Alert type="error" message={source.error}/>}
      {sourceMessage&&<>
        <p className="whitespace-pre-wrap break-words">{sourceMessage.text??'附件或协作消息'}</p>
        {imId&&<Button size="small" onClick={()=>{
          locateMessage(timelineScope(generation,imId),{messageId:sourceMessage.id,sequence:sourceMessage.sequence});close();
        }}>定位到聊天</Button>}
      </>}
    </Modal>
  </>;
}
