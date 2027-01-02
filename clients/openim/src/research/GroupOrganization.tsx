import { Button } from 'antd';
import { useEffect } from 'react';
import { researchApi } from './api';
import { useResearchRead } from './useResearchRead';
import { useWorkspaceAvailability } from './useWorkspaceAvailability';

const changes = new EventTarget();

export function notifyGroupOrganizationChanged(groupId: string) {
  changes.dispatchEvent(new Event(groupId));
}

export function useGroupOrganization(groupId: string, enabled: boolean) {
  const read = useResearchRead(signal=>researchApi('groupOrganization',{params:{id:groupId},signal}),
    `group-organization:${groupId}`,enabled);
  useEffect(()=>{
    if (!enabled) return;
    const refresh = () => void read.refresh();
    changes.addEventListener(groupId,refresh);
    return ()=>changes.removeEventListener(groupId,refresh);
  },[enabled,groupId,read.refresh]);
  return read;
}

export function GroupOrganizationBadge({groupId,onOpen}:{groupId:string;onOpen:()=>void}) {
  const supported = useWorkspaceAvailability(true).supports(86);
  const {data} = useGroupOrganization(groupId,supported);
  if (!data?.data.session) return null;
  return <Button type="link" size="small" onClick={onOpen}>讨论整理中</Button>;
}
