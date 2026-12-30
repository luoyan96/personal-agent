import { researchApi, researchMode } from './api';
import { useResearchStore } from './store';
import { useResearchRead } from './useResearchRead';
import { useWorkspaceAvailability } from './useWorkspaceAvailability';

export function useGroupHistoryScope(imConversationId:string|undefined,isGroup:boolean) {
  const groupId=useResearchStore(state=>state.mappings.find(value=>value.imConversationID===imConversationId&&value.kind==='group')?.researchConversationId);
  const group=researchMode&&(isGroup||!!groupId||!!imConversationId?.startsWith('sg_g_'));
  const availability=useWorkspaceAvailability(group);
  const supported=availability.supports(79);
  const read=useResearchRead(signal=>researchApi('groupHistoryBoundary',{params:{id:groupId!},signal}),`history-boundary:${groupId}`,supported&&!!groupId);
  return { enabled:group&&(!availability.version||supported),boundary:read.data?.data,error:read.error||availability.error };
}
