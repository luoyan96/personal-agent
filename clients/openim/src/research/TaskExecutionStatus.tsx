import { Alert } from 'antd';
import { ResearchApiError, researchApi } from './api';
import { useResearchRead } from './useResearchRead';
import { deviceExecutionLabels, teamWorkLabel } from './workspace-labels';
import type { TaskTarget } from '../../../../integrations/deepseek-harness/desktop/task-workspace';

export function TaskExecutionStatus({target}: {target:TaskTarget}){
  const read=useResearchRead(
    signal=>researchApi('workExecution',{params:{kind:target.kind,id:target.taskId},signal}),
    `execution:${target.kind}:${target.taskId}`, true,
    {keepDataOnError: failure => !(failure instanceof ResearchApiError) || failure.status >= 500},
  );
  const e=read.data?.data.execution,team=read.data?.data.team;
  if(read.error)return <Alert type="warning" message="暂时无法核对共享执行状态" description={<>
    <p>{read.error}</p>
    {e && <p>设备上次回执 <time dateTime={e.heartbeatAt}>{new Date(e.heartbeatAt).toLocaleString()}</time></p>}
  </>}/>;
  if(!team&&!e)return null;
  return <Alert type={e?.phase==='uncertain'||e?.phase==='failed'?'warning':'info'}
    message={team?`${team.agentName} · ${team.ownerName}的助手 · ${teamWorkLabel(team.status)}`:e ? deviceExecutionLabels[e.phase] : teamWorkLabel('ready')} description={<>
    {e && <p>
      第 {e.rounds} 轮 · 设备领取 <time dateTime={e.startedAt}>{new Date(e.startedAt).toLocaleString()}</time>
      {" · "}上次回执 <time dateTime={e.heartbeatAt}>{new Date(e.heartbeatAt).toLocaleString()}</time>
    </p>}
    {e?.phase==='uncertain'&&<p>请在原设备打开本任务，核对工作台会话、文件及原请求。</p>}
    {e?.phase==='failed'&&<p>请到工作台查看失败位置和已生成的文件。</p>}
  </>}/>;
}
