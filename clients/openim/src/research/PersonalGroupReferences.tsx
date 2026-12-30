import { Alert, Button, Input, Modal, Spin, Tag } from 'antd';
import { useState } from 'react';
import { researchApi } from './api';
import { usePersonalOperation } from './usePersonalOperation';
import { useResearchRead } from './useResearchRead';
import { useWorkspaceAvailability } from './useWorkspaceAvailability';
import { useWorkspaceConversation } from './workspace-api';

export function PersonalGroupReferences() {
  const supported=useWorkspaceAvailability(true).supports(79);
  const read=useResearchRead(signal=>researchApi('personalGroupReferences',{signal}),'personal-group-references',supported);
  const [open,setOpen]=useState(false);
  const [back,setBack]=useState<{groupId:string;groupTitle:string;entry:{id:string;version:number};text:string}>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const operation=usePersonalOperation(open,'personal-group-references');
  const openConversation=useWorkspaceConversation();
  const changes=read.data?.data.filter(item=>item.currentVersion!==null&&item.currentVersion!==item.selectedVersion).length??0;
  const canPublish=!!back&&!!read.data?.data.some(item=>item.id===back.entry.id&&item.currentVersion===back.entry.version&&item.selectedVersion===back.entry.version&&item.groupId===back.groupId);
  if(!supported)return null;
  const close=()=>{setOpen(false);setBack(undefined);setBusy(false);setError('');};
  return <>
    <Button className="my-2" onClick={()=>setOpen(true)}>群摘录{changes>0?` · ${changes} 条有新版`:''}</Button>
    <Modal open={open} title="引用到个人助理的群摘录" onCancel={close} footer={null}>
      {(error||read.error)&&<Alert type="error" message={error||read.error} action={<Button onClick={()=>void read.refresh()}>刷新</Button>}/>}
      {read.loading&&!read.data&&<Spin size="small"/>}
      {read.data&&!read.data.data.length&&<p>可在群共享记录中选择条目，确认后引用到个人助理。</p>}
      {read.data?.data.map(item=><section key={item.id} className="mt-3 space-y-2 rounded border border-[var(--gap-text)] p-3">
        {item.currentVersion===null?<p>来源已不可读取。</p>:<>
          <p>{item.groupTitle} · 引用版本 {item.selectedVersion}</p>
          {item.currentVersion!==item.selectedVersion&&<Tag color="gold">已有版本 {item.currentVersion}</Tag>}
          {item.text&&<p className="whitespace-pre-wrap break-words">{item.text}</p>}
          <div className="flex flex-wrap gap-2">
            {item.groupId&&<Button size="small" onClick={async()=>{
              const scope=operation.capture();
              try{await openConversation(item.groupId!,scope.isCurrent);}catch(cause){if(scope.isCurrent())setError(cause instanceof Error?cause.message:'打开群聊失败。');}
            }}>核对来源</Button>}
            {item.groupId&&item.groupTitle&&item.text&&item.currentVersion===item.selectedVersion&&<Button size="small" onClick={()=>{
              setError('');setBack({groupId:item.groupId!,groupTitle:item.groupTitle!,entry:{id:item.id,version:item.selectedVersion},text:item.text!});
            }}>准备回群</Button>}
          </div>
        </>}
      </section>)}
    </Modal>
    <Modal open={!!back} title={back?`回传到「${back.groupTitle}」`:''} okText="确认发到群里" confirmLoading={busy}
      okButtonProps={{disabled:!canPublish||!back?.text.trim()}} onCancel={()=>setBack(undefined)} onOk={async()=>{
        const scope=operation.capture();
        if(!back||!canPublish||!scope.isCurrent()||busy)return;
        setError('');setBusy(true);
        try{
          await researchApi('changeGroupSharing',{params:{id:back.groupId},body:{action:'publish_back',entry:back.entry,text:back.text}});
          if(scope.isCurrent())setBack(undefined);
        }catch(cause){if(scope.isCurrent())setError(cause instanceof Error?cause.message:'回传失败。');}
        finally{if(scope.isCurrent())setBusy(false);}
      }}>
      <Input.TextArea aria-label="将发到群里的文字" value={back?.text} maxLength={1200} onChange={e=>setBack(value=>value?{...value,text:e.target.value}:value)}/>
      {!canPublish&&<Alert className="mt-2" type="warning" message="引用权限或版本已变化，请返回核对来源。"/>}
      {error&&<Alert className="mt-2" type="error" message={error}/>}
    </Modal>
  </>;
}
