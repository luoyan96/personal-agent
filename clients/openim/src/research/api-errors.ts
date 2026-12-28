type ValidationIssue = { path: readonly PropertyKey[]; code?: string };

/** Show field guidance, never the Zod issue JSON or a submitted value. */
export function validationMessage(issues: readonly ValidationIssue[]): string {
  const field = issues[0]?.path.at(-1);
  if (field === "username")
    return "DeepChat 号需为 1–100 个字符，只能包含字母、数字、下划线和连字符。";
  if (field === "password") return "密码至少 8 个字符。";
  if (field === "inviteCode")
    return "请粘贴一条完整的已有课题组邀请码，或请负责人通过 DeepChat 号直接邀请。";
  if (field === "displayName") return "请填写昵称，最多 200 个字符。";
  if (field === "filename") return "文件名需为 1–200 个字符，不能包含路径。";
  if (field === "mediaType") return "请使用含文字的 PDF、Word（.docx）、TXT、Markdown、CSV 或 HTML。";
  if (field === "contentBase64")
    return "文件内容或大小不符合读取要求，请选择不超过 10 MiB 的原文件。";
  if (field === "endpoint")
    return "请填写完整的 HTTPS chat/completions 接口地址；不支持 URL 中的账号、参数或非 443 端口。";
  if (field === "baseUrl")
    return "请填写公开的 HTTPS 接口地址；地址中不能包含账号、参数或片段。";
  if (field === "apiKey") return "API Key 至少 8 个字符，不会回显。";
  return "请检查必填内容、格式和长度后再试。";
}

const messages: Record<string, string> = {
  GROUP_AGENT_NOT_ALLOWED: "群内固定一个群助理，不能再加入或调用个人智能体。旧客户端请升级。",
  GROUP_LAB_REQUIRED: "请选择本群关联的课题组。",
  GROUP_OWNER_TRANSFER_REQUIRED: "退出前请先指定一位已加入的真人成员接任群主。",
  GROUP_NOTICE_LIMIT: "本群今天已达到你的 20 条转达上限，请稍后再试。",
  GROUP_ASSIGN_NOT_AVAILABLE: "群助理暂不支持指派任务，请在任务页面明确邀请对方。",
  LAB_MEMBER_HAS_ACTIVE_TASKS:
    "该成员仍担任未完成任务的发起人或审阅人，请先完成或取消相关任务，再退出或移除。",
  LAB_ALREADY_MANAGED: "你已有负责的课题组，请在当前组邀请和管理成员。",
  LAB_MANAGER_CANNOT_LEAVE:
    "负责人暂不能直接退出或被移除，请联系维护者处理课题组交接。",
  LAB_ACCOUNT_NOT_FOUND:
    "未找到这个 DeepChat 号，请核对账号。尚未注册的成员需先注册，再提供 DeepChat 号。",
  LAB_ALREADY_JOINED: "这个账号已经是课题组成员。",
  FEISHU_SHARED_SOURCE_UNAVAILABLE:
    "共享资料库暂不可读，请联系资料库所属用户检查飞书连接、原表权限或字段设置；无需重新连接你自己的飞书。",
  FEISHU_LIBRARY_SCHEMA:
    "资料库字段不再匹配。请在飞书提供题目、年份、CCF等级等字段，再把链接发给资料 Agent 重新绑定。",
  FEISHU_LIBRARY_LIMIT:
    "这次资料表或字段超出可读取范围，请提供具体数据表链接或缩小资料范围。",
  FEISHU_LIBRARY_NAME_CONFLICT:
    "已经有一个同名资料集合，请给这个库换一个名字后再发链接。",
  FEISHU_LINK_INVALID:
    "请提供飞书新版文档、其中为新版文档的知识库链接，或在资料 Agent 中发送 /base/ 多维表格链接。",
  FEISHU_REAUTHORIZE: "飞书授权已失效或过期，请重新连接飞书后再试。",
  FEISHU_ACCESS_DENIED:
    "飞书拒绝读取，请核对当前飞书账号、文档阅读权限和应用的只读权限。",
  FEISHU_UNAVAILABLE: "飞书读取暂未完成，请稍后重试；尚未保存资料。",
  AGENT_LIMIT_REACHED: "个人 Agent 数量已达上限，请先整理已有 Agent。",
  EXTERNAL_CONSENT_REQUIRED: "请先明确授权将本条文字发送到外部服务。",
  EXTERNAL_FILES_UNSUPPORTED:
    "此 Agent 接入外部文字服务，只接收当前授权文字，不读取附件。",
  EXTERNAL_SCOPE_UNSUPPORTED:
    "外部 Agent 仅支持当前文字聊天，不支持历史、记忆或协作任务。",
  EXTERNAL_ENDPOINT_UNSAFE: "外部接口地址不符合安全连接要求，请核对 HTTPS 地址。",
  EXTERNAL_AUTH_FAILED: "外部服务拒绝了凭据，请让 Agent 所属用户核对该服务的 API Key。",
  EXTERNAL_SERVICE_FAILED: "外部服务暂不可用，不会自动改用其他模型。",
  EXTERNAL_RESPONSE_INVALID: "外部服务返回内容无法读取，请让 Agent 所属用户核对文字接口与模型。",
  EXTERNAL_TIMEOUT: "外部服务响应超时；请核对服务记录后再决定是否重新发送。",
  EXTERNAL_OUTCOME_UNCERTAIN:
    "外部请求结果尚未确认，不会自动重复请求，请核对服务记录。",
  UNAUTHENTICATED: "登录已失效，请重新登录。",
  FORBIDDEN: "你没有执行此操作的权限，请核对账号和当前授权。",
  NOT_FOUND: "内容不存在，或你已失去访问权限。",
  VALIDATION_ERROR: "请检查填写内容、格式和长度后再试。",
  VERSION_CONFLICT: "版本已变化，请重新读取并核对后再提交；填写已保留。",
  IDEMPOTENCY_CONFLICT: "这次请求与此前提交不一致，请核对内容后重新操作。",
  ALREADY_CLAIMED: "任务已被其他成员承接，请刷新后查看。",
  DEPENDENCY_BLOCKED: "前置任务尚未满足要求，请查看任务依赖。",
  CAPABILITY_UNAVAILABLE: "当前能力不可用，请重新选择获准的能力。",
  MODEL_UNAVAILABLE: "模型暂不可用，请在模型设置中检查你的配置。",
  CURSOR_EXPIRED: "列表已变化，请刷新后重新查看。",
  SERVICE_UNAVAILABLE: "服务暂不可用，请稍后重试。",
  NOT_IMPLEMENTED: "此功能暂未开放。",
  PAYLOAD_TOO_LARGE: "提交内容过大，请减少内容或附件大小。",
  RATE_LIMITED: "操作较频繁，请稍后再试。",
  INVALID_STATE: "当前状态不能执行此操作，请刷新后核对。",
  INTERNAL_ERROR: "服务处理失败，请稍后重试。",
  INVITE_UNAVAILABLE:
    "邀请无法使用，请刷新并核对当前的邀请状态。",
  USERNAME_TAKEN:
    "这个 DeepChat 号已被使用，请换一个；如果是你刚注册的账号，可以直接登录。",
};

export function serviceErrorMessage(
  code: string,
  status: number,
  route?: string,
): string {
  if (route === "previewTeamTaskTree" && ["VALIDATION_ERROR", "INVALID_STATE"].includes(code))
    return "请说明拟新增的方向、项目或任务，以及要挂在哪个已有层级下，再重新整理。本入口仅生成新增草稿方案。";
  if (route === "confirmTeamTaskTree" && code === "VERSION_CONFLICT")
    return "任务树或预览已发生变化，请重新整理并核对新的预览后确认。";
  if (
    (status === 502 || status === 504) &&
    ["SERVICE_UNAVAILABLE", "HTTP_ERROR"].includes(code)
  )
    return "连接中断，请检查网络或系统代理后重试。";
  if (
    status === 404 &&
    ["NOT_FOUND", "HTTP_ERROR", "NOT_IMPLEMENTED"].includes(code) &&
    (route === "workbench" || route === "capabilityPublications" || route === "previewTeamTaskTree")
  )
    return "服务器尚未启用此功能，请联系管理员完成服务更新。";
  if (code === "UNAUTHENTICATED" && route === "login")
    return "DeepChat 号或密码不正确，或账号已停用，请核对后重试。";
  if (code === "INVITE_UNAVAILABLE") {
    if (route === "previewLabCode" || route === "joinLab")
      return "此邀请码无法使用。请核对已有邀请码的有效期和剩余名额，或请负责人通过你的 DeepChat 号直接邀请。";
    if (route === "register")
      return "此邀请码无法使用。可以清空邀请码完成注册，再请负责人通过你的 DeepChat 号直接邀请。已有账号可直接登录，在「我的 → 课题组」查看邀请。";
  }
  return (
    messages[code] ??
    (status >= 500
      ? "服务暂不可用，请稍后重试。"
      : "操作未完成，请核对填写内容后重试。")
  );
}

export function normalizeAuthBody(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const normalized = { ...body } as Record<string, unknown>;
  for (const field of ["username", "inviteCode"]) {
    const value = normalized[field];
    if (typeof value === "string") normalized[field] = value.trim();
  }
  return normalized;
}
