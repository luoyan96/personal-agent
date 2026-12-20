import type { Contact } from "@research-agent-platform/contracts";
import { roleCategories } from "@research-agent-platform/research-skills/roles";
export const researchCategories = ["全部", ...roleCategories] as const;
export type ResearchCategory = typeof researchCategories[number];
export function capabilityCategory(contact: Pick<Contact, "displayName" | "profile">, tags: readonly string[] = []): ResearchCategory {
  const classify = (text: string): ResearchCategory | undefined => {
    if (/专利|软著|著作权/.test(text)) return "知识产权";
    if (/申请|申报|基金/.test(text)) return "项目申报";
    if (/PPT|幻灯|演示/i.test(text)) return "汇报演示";
    if (/图表|可视化|绘图|图注/.test(text)) return "图表与可视化";
    if (/论文修改|写作|表达|润色|翻译/.test(text)) return "写作与表达";
    if (/文献|阅读|检索|摘要/.test(text)) return "文献与阅读";
    if (/研究方案|研究设计|实验设计|研究问题|选题/.test(text)) return "研究设计";
    if (/数据|代码|统计|编程|脚本|复现/.test(text)) return "数据与代码";
  };
  const named = classify(`${contact.displayName} ${tags.join(" ")}`);
  if (named) return named;
  const described = classify(`${contact.profile.introduction} ${contact.profile.capabilityDescription}`);
  if (described) return described;
  return "课题协作";
}
export function capabilityInput(contact: Pick<Contact, "profile">) {
  return /(?:适用输入|输入)[：:]\s*([^\n]+?)(?=输出[：:]|$)/m.exec(contact.profile.capabilityDescription)?.[1]?.trim() || "维护者尚未说明适用输入，请先查看配置。";
}
export function capabilityStatus(contact: Pick<Contact, "identity" | "availability" | "agentRuntime" | "allowedActions" | "relationship">) {
  if (contact.identity.kind === "human") return "本人能力名片";
  if (contact.availability.status !== "available") {
    const reasons: Record<string, string> = { missing_credentials: "模型未配置", owner_authorization_required: "需要所属用户授权", not_connected: "尚未连接", platform_disabled: "平台已停用", lab_disabled: "课题组已停用", capability_unavailable: "当前能力不可用" };
    return reasons[contact.availability.reason || ""] || "当前不可用";
  }
  if (contact.agentRuntime) return contact.agentRuntime.callerAllowed ? "外部文字服务 · 每次授权" : "外部服务 · 未获准调用";
  return contact.allowedActions.includes("chat") ? "站内文字对话可用" : "先申请添加";
}


/** Group authorized capabilities by the service's owner identity before applying filters. */
export function groupLabCapabilities(
  contacts: Contact[],
  category: ResearchCategory,
  query: string,
) {
  const groups = new Map<string, {
    ownerId: string;
    owner?: Contact;
    capabilities: Contact[];
  }>();
  for (const contact of contacts) {
    const ownerId = contact.identity.kind === "human"
      ? contact.identity.memberId
      : contact.identity.ownerMemberId;
    const group = groups.get(ownerId) || { ownerId, capabilities: [] };
    if (contact.identity.kind === "human") group.owner = contact;
    else if (contact.profile.role !== "coordinator") group.capabilities.push(contact);
    groups.set(ownerId, group);
  }
  const search = query.toLocaleLowerCase();
  const matchesText = (contact: Contact) => [
    contact.displayName, contact.username, contact.profile.introduction,
    contact.profile.capabilityDescription,
  ].join(" ").toLocaleLowerCase().includes(search);
  return [...groups.values()].flatMap((group) => {
    const matchesOwner = !!group.owner && matchesText(group.owner);
    const capabilities = group.capabilities.filter((contact) =>
      (category === "全部" || capabilityCategory(contact) === category) &&
      (matchesOwner || matchesText(contact)),
    );
    const showOwner = matchesOwner && group.owner &&
      (category === "全部" || capabilityCategory(group.owner) === category);
    return showOwner || capabilities.length ? [{ ...group, capabilities }] : [];
  }).sort((a, b) => (a.owner?.displayName || "").localeCompare(b.owner?.displayName || "", "zh-CN"));
}
