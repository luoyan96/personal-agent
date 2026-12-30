import { Alert, Select } from "antd";
import type { TaskExecutionConfig } from "@research-agent-platform/contracts";
import type { TaskExecutionPreview } from "../../../../integrations/deepseek-harness/desktop/task-workspace";

export function TaskExecutionConfiguration({options, value, onChange, disabled}: {
  options: TaskExecutionPreview["configurationOptions"];
  value: TaskExecutionConfig;
  onChange: (value: TaskExecutionConfig) => void;
  disabled?: boolean;
}) {
  if (!options) return null;
  return <details>
    <summary>高级执行设置</summary>
    {options.unavailable && <Alert type="warning" message={options.unavailable} />}
    <div className="personal-record-expansion">
      <label>模型 <Select aria-label="执行模型" placeholder="按任务自动选择" allowClear disabled={disabled || !options.models.length}
        options={options.models} value={value.modelId} onChange={modelId => onChange({...value, modelId})} /></label>
      <label>专员 <Select aria-label="执行专员" placeholder="按能力自动选择" allowClear disabled={disabled || !options.agents.length}
        options={options.agents} value={value.agentId} onChange={agentId => onChange({...value, agentId})} /></label>
      <label>方法插件 <Select aria-label="方法插件" placeholder="选择适用的任务方法" allowClear mode="multiple"
        disabled={disabled || !options.plugins.length} options={options.plugins.map(plugin=>({...plugin,
          disabled:(value.pluginIds?.length??0)>=2&&!value.pluginIds?.includes(plugin.value)}))} value={value.pluginIds}
        onChange={pluginIds => onChange({...value, pluginIds})} /></label>
      <label>AI 执行方式 <Select aria-label="AI 执行方式" disabled={disabled} value={value.mode ?? "autonomous"} onChange={mode => onChange({...value, mode})}
        options={[{value:"autonomous",label:"AI 自主规划并执行"},{value:"assisted",label:"人机协作 · 先核对步骤"},
          {value:"multi_agent",label:options.multiAgentAvailable?"多智能体分工 · 同一授权范围":"多智能体分工 · 当前工作台未启用",disabled:!options.multiAgentAvailable}]} /></label>
    </div>
  </details>;
}
