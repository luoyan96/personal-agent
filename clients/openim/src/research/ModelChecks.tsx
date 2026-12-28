import { Alert, Button } from "antd";
import type { RequestFor, ResponseFor } from "@research-agent-platform/contracts";

export type ModelProbeCheck = RequestFor<"probePersonalModel">["body"]["check"];
export type ModelProbeResult = ResponseFor<"probePersonalModel">["data"];
type CheckStatus = ModelProbeResult["connection"];
type SavedCapabilities =
  ResponseFor<"personalModels">["data"]["configurations"][number]["capabilities"];

const reasons: Record<NonNullable<CheckStatus["reason"]>, string> = {
  not_checked: "未检测",
  model_required: "需要模型 ID",
  in_progress: "检测进行中",
  unsafe_endpoint: "地址不符合 HTTPS 连接要求",
  authentication: "服务拒绝了凭据",
  rate_limited: "服务限流或额度不足",
  provider_unavailable: "模型服务暂不可用",
  timeout: "服务响应超时",
  network_error: "无法连接模型服务",
  invalid_response: "服务返回的内容无法验证",
  endpoint_unsupported: "服务未提供此接口",
  feature_rejected: "服务拒绝了此能力请求",
};
const capabilityLabels = {
  streaming: "流式输出",
  structuredOutput: "结构化输出",
  tools: "工具调用",
} as const;

function CheckResult({
  value,
  success = "已验证",
}: {
  value?: CheckStatus;
  success?: string;
}) {
  const status = value?.status ?? "unknown";
  const label =
    status === "supported"
      ? success
      : value?.reason
      ? reasons[value.reason]
      : status === "unsupported"
      ? "不支持"
      : value
      ? "未能确认"
      : "未检测";
  return (
    <span className="model-check-status" data-status={status}>
      {label}
    </span>
  );
}

export function ModelChecks({
  result,
  savedCapabilities,
  checking,
  disabled,
  error,
  fixedModels,
  onCheck,
}: {
  result: Partial<ModelProbeResult>;
  savedCapabilities: SavedCapabilities;
  checking?: ModelProbeCheck;
  disabled: boolean;
  error: string;
  fixedModels: boolean;
  onCheck: (check: ModelProbeCheck) => void;
}) {
  const capabilities = result.capabilities ?? savedCapabilities;
  const modelCount = result.modelIds?.length ?? 0;
  return (
    <section className="model-checks" aria-label="模型检测">
      <div className="model-check-heading">
        <h3>模型检测</h3>
        <p>检测使用测试内容，可能消耗模型额度。</p>
      </div>
      <div className="model-check-row">
        <Button
          disabled={disabled}
          loading={checking === "connection"}
          onClick={() => onCheck("connection")}
        >
          测试连接
        </Button>
        <div role="status">
          <CheckResult value={result.connection} success="连接已验证" />
        </div>
      </div>
      <div className="model-check-row">
        <Button
          disabled={disabled}
          loading={checking === "models"}
          onClick={() => onCheck("models")}
        >
          获取模型列表
        </Button>
        <div role="status">
          <CheckResult
            value={result.models}
            success={modelCount ? `已获取 ${modelCount} 个模型` : "列表为空"}
          />
          {result.models && !fixedModels && (
            <p>
              {modelCount
                ? "在模型输入框中选择，也可手动填写。"
                : "可在模型输入框中手动填写 ID。"}
            </p>
          )}
        </div>
      </div>
      <div className="model-check-row model-check-capabilities">
        <Button
          disabled={disabled}
          loading={checking === "capabilities"}
          onClick={() => onCheck("capabilities")}
        >
          检测模型能力
        </Button>
        <div role="status">
          <dl>
            {Object.entries(capabilityLabels).map(([name, label]) => (
              <div key={name}>
                <dt>{label}</dt>
                <dd>
                  <CheckResult
                    value={capabilities?.[name as keyof typeof capabilityLabels]}
                  />
                </dd>
              </div>
            ))}
          </dl>
          {result.capabilities && !result.persisted ? (
            <p>此次结果用于当前填写内容。保存配置后可重新检测并记录。</p>
          ) : (
            capabilities && <p>已记录此版本的能力检测结果。</p>
          )}
        </div>
      </div>
      {error && <Alert type="error" showIcon message={error} />}
    </section>
  );
}
