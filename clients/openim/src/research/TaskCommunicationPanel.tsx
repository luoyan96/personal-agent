import { Alert, Button, Input, Select, Tag } from 'antd';
import { useState } from 'react';
import type { RequestFor } from '@research-agent-platform/contracts';
import { researchApi } from './api';
import { useResearchRead } from './useResearchRead';
import { usePersonalOperation } from './usePersonalOperation';
import { useWorkspaceAvailability } from './useWorkspaceAvailability';
import { useWorkspaceConversation } from './workspace-api';

type Change = RequestFor<'changeTaskCommunication'>['body'];

export function TaskCommunicationPanel({taskId}:{taskId:string}) {
  const supported=useWorkspaceAvailability(true).supports(79);
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [groupId,setGroupId]=useState<string>(),[sourceGroup,setSourceGroup]=useState<string>(),[entryId,setEntryId]=useState<string>();
  const [kind,setKind]=useState<'note'|'decision'>('note'),[text,setText]=useState('');
  const scope=usePersonalOperation(open,`task-communication:${taskId}`);
  const openConversation=useWorkspaceConversation();
  const read=useResearchRead(signal=>researchApi('taskCommunication',{params:{id:taskId},signal}),`task-communication:${taskId}`,open&&supported);
  const source=useResearchRead(signal=>researchApi('groupSharing',{params:{id:sourceGroup!},signal}),`task-communication-source:${sourceGroup}`,open&&!!sourceGroup);
  const change=async(body:Change,done?:()=>void)=>{
    const operation=scope.capture();
    if(!operation.isCurrent()||busy)return;
    setBusy(true);setError('');
    try{
      await researchApi('changeTaskCommunication',{params:{id:taskId},body});
      if(operation.isCurrent()){done?.();await read.refresh();}
    }catch(cause){if(operation.isCurrent())setError(cause instanceof Error?cause.message:'操作失败，请重新核对权限。');}
    finally{if(operation.isCurrent())setBusy(false);}
  };
  if(!supported)return null;
  const groups=read.data?.data.groups??[], chosen=groups.find(group=>group.id===groupId);
  const entry=source.data?.data.entries.find(value=>value.id===entryId);
  const sources=groups.filter(group=>group.linked);
  return <details open={open} onToggle={event=>{setOpen(event.currentTarget.open);if(!event.currentTarget.open){setBusy(false);setError('');}}} className="my-3 rounded border border-[var(--gap-text)] p-3">
    <summary className="cursor-pointer font-medium">任务沟通</summary>
    {open&&<div className="mt-3 space-y-3">
      {(error||read.error)&&<Alert type="error" message={error||read.error} action={<Button onClick={()=>void read.refresh()}>刷新</Button>}/>}
      {sources.map(group=><div key={group.id} className="flex flex-wrap items-center gap-2">
        <span>{group.title}</span><Button size="small" onClick={async()=>{
          const operation=scope.capture();
          try{await openConversation(group.id,operation.isCurrent);}catch(cause){if(operation.isCurrent())setError(cause instanceof Error?cause.message:'打开群聊失败。');}
        }}>打开群聊</Button>
        {group.canLink&&<Button size="small" disabled={busy} onClick={()=>void change({action:'unlink',groupId:group.id,expectedVersion:group.version},()=>{
          if(sourceGroup===group.id){setSourceGroup(undefined);setEntryId(undefined);}
        })}>解除关联</Button>}
      </div>)}
      {groups.some(group=>group.canLink&&!group.linked)&&<div className="flex gap-2">
        <Select className="flex-1" aria-label="选择已有群聊" placeholder="选择已有群聊" value={groupId}
          options={groups.filter(group=>group.canLink&&!group.linked).map(group=>({value:group.id,label:group.title}))} onChange={setGroupId}/>
        <Button disabled={busy||!chosen} onClick={()=>chosen&&void change({action:'link',groupId:chosen.id,expectedVersion:chosen.version},()=>setGroupId(undefined))}>关联群聊</Button>
      </div>}
      <div className="space-y-2">
        <Select aria-label="任务沟通类型" value={kind} onChange={setKind} options={[{value:'note',label:'备注'},{value:'decision',label:'关键决定'}]}/>
        <Input.TextArea aria-label="任务备注或决定" value={text} maxLength={1200} onChange={e=>setText(e.target.value)}/>
        <Button size="small" disabled={busy||!text.trim()} onClick={()=>void change({action:'add_note',kind,text},()=>setText(''))}>添加{kind==='note'?'备注':'决定'}</Button>
      </div>
      {!!sources.length&&<div className="space-y-2">
        <Select className="w-full" aria-label="引用自关联群" placeholder="选择引用来源群聊" value={sourceGroup}
          onChange={value=>{setSourceGroup(value);setEntryId(undefined);}} options={sources.map(group=>({value:group.id,label:group.title}))}/>
        {sourceGroup&&<Select className="w-full" aria-label="引用群共享条目" placeholder="选择群共享条目" value={entryId} onChange={setEntryId}
          options={source.data?.data.entries.filter(item=>item.kind!=='task_draft').map(item=>({value:item.id,label:`版本 ${item.version} · ${item.text.slice(0,70)}`}))}/>}
        {source.error&&<Alert type="error" message={source.error}/>}
        <Button size="small" disabled={busy||!entry} onClick={()=>entry&&void change({action:'cite',entry:{id:entry.id,version:entry.version}},()=>setEntryId(undefined))}>确认引用</Button>
      </div>}
      {read.data?.data.notes.map(note=><article key={note.id} className="border-t border-[var(--gap-text)] pt-2">
        <Tag>{note.kind==='decision'?'关键决定':note.kind==='note'?'备注':'群共享引用'}</Tag>
        {note.entry&&note.currentVersion!==note.entry.version&&<Tag color="gold">已有版本 {note.currentVersion}</Tag>}
        <p className="whitespace-pre-wrap break-words">{note.text??'引用已不可读取。'}</p>
      </article>)}
    </div>}
  </details>;
}
