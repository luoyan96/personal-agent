import { Alert, Button, Input, Select, Spin } from 'antd';
import { useState } from 'react';
import type { GroupDraftAssignment, GroupSharedReference, RequestFor } from '@research-agent-platform/contracts';
import { researchApi } from './api';
import { useResearchRead } from './useResearchRead';

type Dispatch = Extract<RequestFor<'changeGroupSharing'>['body'],{action:'dispatch_group_assignment_draft'}>;
type DraftRow = GroupDraftAssignment & {key:number};

function blankAssignment(text = ''): GroupDraftAssignment {
  return { title:text.slice(0,200), memberId:null, scope:text, acceptanceCriteria:'', timingNote:null, suggestedDate:null };
}

function rowIdentity(item: GroupDraftAssignment) {
  return `${item.memberId??''}:${item.title.normalize('NFKC').toLocaleLowerCase().replace(/\s+/gu,'')}`;
}

function AssignmentEditor({entry,summary,assignments,members,busy,onConfirm,onClose}:{
  entry:GroupSharedReference; summary:string; assignments:GroupDraftAssignment[];
  members:{id:string;displayName:string}[]; busy:boolean;
  onConfirm:(body:Dispatch)=>void; onClose:()=>void;
}) {
  const initial = assignments.length ? assignments : [blankAssignment(summary)];
  const [rows,setRows] = useState<DraftRow[]>(()=>initial.map((item,key)=>({...item,key})));
  const [baseline,setBaseline] = useState(()=>new Map(initial.map((item,key)=>[key,item])));
  const [version,setVersion] = useState(entry.version);
  const [nextKey,setNextKey] = useState(initial.length);
  const update = (key:number,change:Partial<GroupDraftAssignment>) => setRows(items=>items.map(item=>item.key===key?{...item,...change}:item));
  const memberIds = new Set(members.map(member=>member.id));
  const stale = version!==entry.version;
  const ready = !stale && rows.every(item=>item.memberId && memberIds.has(item.memberId) && item.title.trim() && item.scope.trim() && item.acceptanceCriteria.trim());
  const mergeNewSuggestions = () => {
    const newRows = new Map(assignments.map(item=>[rowIdentity(item),item]));
    const merged = rows.map(({key,...item})=>{
      const original = baseline.get(key);
      const updated = original&&newRows.get(rowIdentity(original));
      return { ...(updated&&JSON.stringify(item)===JSON.stringify(original)?updated:item), key };
    });
    const revised = new Map(baseline);
    for (const [key,original] of baseline) {
      const identity = rowIdentity(original);
      const suggestion = newRows.get(identity);
      if (suggestion) revised.set(key,suggestion);
      newRows.delete(identity);
    }
    let key = nextKey;
    for (const suggestion of newRows.values()) {
      if (merged.length>=20) break;
      merged.push({...suggestion,key});
      revised.set(key++,suggestion);
    }
    setRows(merged);
    setBaseline(revised);
    setNextKey(key);
    setVersion(entry.version);
  };
  return <div className="space-y-3" aria-label="核对分工和共享范围">
    <p>每位受邀成员会看到自己那项任务的标题、工作范围、验收要求和时间备注。接受后才承担责任。</p>
    {stale&&<Alert type="warning" message="草案已有新版建议。请合并后核对，已编辑的分工会保留。"
      action={<Button size="small" disabled={busy} onClick={mergeNewSuggestions}>合并新版建议</Button>}/>}
    {!members.length&&<Alert type="info" message="当前没有可邀请且能读取草案来源的成员。"/>}
    {rows.map(item=><fieldset key={item.key} className="space-y-2 rounded border border-[var(--gap-text)] p-2" disabled={busy}>
      <Input aria-label="任务标题" placeholder="任务标题" maxLength={200} value={item.title} onChange={event=>update(item.key,{title:event.target.value})}/>
      <Select className="w-full" aria-label="受邀成员" placeholder="选择受邀成员" showSearch optionFilterProp="label"
        options={members.map(member=>({value:member.id,label:member.displayName}))} value={item.memberId??undefined}
        disabled={busy} onChange={memberId=>update(item.key,{memberId})}/>
      <Input.TextArea aria-label="工作范围" placeholder="工作范围" maxLength={1200} value={item.scope} onChange={event=>update(item.key,{scope:event.target.value})}/>
      <Input.TextArea aria-label="验收要求" placeholder="验收要求" maxLength={1200} value={item.acceptanceCriteria} onChange={event=>update(item.key,{acceptanceCriteria:event.target.value})}/>
      <Input aria-label="时间备注" placeholder="讨论或建议时间（选填）" maxLength={240} value={item.timingNote??''} onChange={event=>update(item.key,{timingNote:event.target.value||null})}/>
      <label>建议日期 <Input aria-label="建议日期" type="date"
        value={item.suggestedDate?.kind==='date'?item.suggestedDate.date:item.suggestedDate?.at.slice(0,10)??''}
        onChange={event=>update(item.key,{suggestedDate:event.target.value?{kind:'date',date:event.target.value,timezone:Intl.DateTimeFormat().resolvedOptions().timeZone}:null})}/></label>
      {rows.length>1&&<Button size="small" disabled={busy} onClick={()=>setRows(items=>items.filter(row=>row.key!==item.key))}>删除这项分工</Button>}
    </fieldset>)}
    <div className="flex flex-wrap gap-2">
      <Button size="small" disabled={busy||rows.length>=20} onClick={()=>{setRows(items=>[...items,{...blankAssignment(),key:nextKey}]);setNextKey(nextKey+1);}}>添加分工</Button>
      <Button size="small" type="primary" disabled={!ready} loading={busy} onClick={()=>onConfirm({action:'dispatch_group_assignment_draft',entry,
        assignments:rows.map(({key:_,memberId,...item})=>({...item,memberId:memberId!}))})}>发出 {rows.length} 份任务邀请</Button>
      <Button size="small" disabled={busy} onClick={onClose}>取消</Button>
    </div>
  </div>;
}

export function GroupAssignmentDraft({groupId,entry,summary,busy,onDispatch,onClose}:{
  groupId:string; entry:GroupSharedReference; summary:string; busy:boolean;
  onDispatch:(body:Dispatch,onSent:()=>Promise<void>)=>void; onClose:()=>void;
}) {
  const read = useResearchRead(signal=>researchApi('groupAssignmentDraft',{params:{id:groupId,entryId:entry.id},signal}),
    `group-assignment-draft:${groupId}:${entry.id}`);
  if (read.error) return <Alert type="error" message={read.error} action={<Button size="small" onClick={()=>void read.refresh()}>重试</Button>}/>;
  if (!read.data) return <Spin size="small"/>;
  const {entry:latest,assignments,members,sentCount} = read.data.data;
  if (sentCount) return <Alert type="success" message={`已发出 ${sentCount} 份任务邀请`}/>;
  return <AssignmentEditor entry={latest} summary={summary} assignments={assignments} members={members}
    busy={busy} onClose={onClose} onConfirm={body=>onDispatch(body,read.refresh)}/>;
}
