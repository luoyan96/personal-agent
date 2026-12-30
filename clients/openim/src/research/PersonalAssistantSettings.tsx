import {
  ArrowLeftOutlined,
  BellOutlined,
  BookOutlined,
  GlobalOutlined,
  InfoCircleOutlined,
  RightOutlined,
  SettingOutlined,
  UserOutlined,
} from "@ant-design/icons";
import { Alert, Button } from "antd";
import { useLayoutEffect, useRef } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import type { Contact } from "@research-agent-platform/contracts";

import OIMAvatar from "./ResearchAvatar";
import { AgentConsultation } from "./AgentConsultation";
import { AssistantProgressSettings, useProjectInsights } from "./AssistantProgressSettings";
import { CompanionSettings } from "./CompanionMemoryDialog";
import { PersonalAssistantProfile } from "./PersonalAssistantProfile";
import { PersonalMemoryPanel } from "./PersonalMemoryPanel";
import { PersonalRules } from "./PersonalRules";
import { WorkspaceUnavailable } from "./WorkspaceUnavailable";
import { researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import { useResearchStore } from "./store";
import { useWorkspaceAvailability } from "./useWorkspaceAvailability";
import "./personal-assistant-settings.scss";

const pages = [
  {
    id: "habits",
    label: "习惯与固定要求",
    description: "设置你希望个人助理平时怎么做，以及哪些要求需要遵循。",
    Icon: SettingOutlined,
  },
  {
    id: "memory",
    label: "记忆管理",
    description: "查看个人助理记住了什么，并管理它如何记录新内容。",
    Icon: BookOutlined,
  },
  {
    id: "greeting",
    label: "主动问候",
    description: "决定个人助理是否在私聊中主动与你打招呼。",
    Icon: BellOutlined,
  },
  {
    id: "followup",
    label: "主动跟进",
    description: "设置个人助理跟进任务和项目的时机。",
    Icon: BellOutlined,
  },
  {
    id: "consulting",
    label: "对外咨询",
    description: "决定其他人是否可以直接联系你的个人助理。",
    Icon: GlobalOutlined,
  },
  {
    id: "profile",
    label: "助理资料",
    description: "查看和编辑个人助理在 DeepChat 中的资料。",
    Icon: UserOutlined,
  },
] as const;

function isOwnAssistant(contact: Contact, actorId?: string) {
  return (
    !!actorId &&
    contact.identity.kind === "personal_agent" &&
    contact.identity.ownerMemberId === actorId &&
    contact.profile.role === "coordinator" &&
    !contact.groupConversationId
  );
}

export function PersonalAssistantSettings() {
  const [params] = useSearchParams();
  const { hash } = useLocation();
  const projectInsights = useProjectInsights();
  const visiblePages = pages.filter(page => page.id !== "followup" || projectInsights);
  const tab = visiblePages.find((page) => page.id === params.get("assistantTab")) ?? pages[0];
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!content.current) return;
    content.current.scrollTop = 0;
    if (tab.id === "habits" && hash === "#assistant-fixed-requirements")
      content.current.querySelector(hash)?.scrollIntoView?.({ block: "start" });
  }, [tab.id, hash]);

  const actorId = useResearchStore((state) => state.actor?.member.id);
  const cachedId = useResearchStore(
    (state) =>
      state.contacts.find(({ contact }) => isOwnAssistant(contact, actorId))?.contact
        .id,
  );
  const directory = useResearchRead(
    async (signal) => {
      const { data } = await researchApi("imContacts", { signal });
      return (
        data.contacts.find(({ contact }) => isOwnAssistant(contact, actorId))?.contact
          .id ?? null
      );
    },
    `personal-assistant-directory:${actorId}`,
    !!actorId && !cachedId,
    { poll: false },
  );
  const contactId = cachedId ?? directory.data;
  const profile = useResearchRead(
    async (signal) => {
      const { data } = await researchApi("chatContact", {
        params: { id: contactId! },
        signal,
      });
      if (data.id !== contactId || !isOwnAssistant(data, actorId))
        throw new Error("无法确认当前个人助理的资料。");
      return data;
    },
    `personal-assistant-contact:${actorId}:${contactId}`,
    !!contactId,
  );
  const availability = useWorkspaceAvailability(
    tab.id === "memory" || tab.id === "greeting",
  );
  const companionSupported = availability.supports(54);
  const contact = profile.data;
  const contactError = directory.error || profile.error;
  const contactStatus = contactError ? (
    <Alert
      type="warning"
      message={contactError}
      action={
        <Button onClick={directory.error ? directory.refresh : profile.refresh}>
          重试读取
        </Button>
      }
    />
  ) : (
    <p role="status">
      {contactId === null ? "暂未找到你的个人助理。" : "正在读取个人助理…"}
    </p>
  );

  return (
    <main
      className="social-workspace my-workspace assistant-settings"
      aria-labelledby="assistant-settings-title"
    >
      <header className="assistant-settings-top">
        <Link
          className="assistant-settings-back"
          to="/me"
          aria-label="返回我的"
          title="返回我的"
        >
          <ArrowLeftOutlined aria-hidden="true" />
        </Link>
        <h1 id="assistant-settings-title">个人助理设置</h1>
      </header>
      <div className="assistant-settings-shell">
        <aside className="assistant-settings-sidebar">
          {contact && (
            <div className="assistant-settings-identity">
              <OIMAvatar contact={contact} text={contact.displayName} size={41} />
              <strong>{contact.displayName}</strong>
            </div>
          )}
          <nav aria-label="个人助理设置">
            {visiblePages.map(({ id, label, Icon }) => {
              const next = new URLSearchParams(params);
              if (id === "habits") next.delete("assistantTab");
              else next.set("assistantTab", id);
              return (
                <Link
                  key={id}
                  to={{ search: `?${next}` }}
                  aria-current={id === tab.id ? "page" : undefined}
                >
                  <Icon aria-hidden="true" />
                  <span>{label}</span>
                  {id === tab.id && (
                    <RightOutlined
                      className="assistant-settings-chevron"
                      aria-hidden="true"
                    />
                  )}
                </Link>
              );
            })}
          </nav>
        </aside>
        <div className="assistant-settings-scroll" ref={content}>
          <section
            key={`${actorId}:${tab.id}`}
            className="assistant-settings-content"
            aria-label={tab.label}
          >
            <header className="assistant-settings-page-heading">
              <h2>{tab.label}</h2>
              <p>{tab.description}</p>
            </header>
            {tab.id === "habits" && (
              <>
                <div className="assistant-settings-note">
                  <InfoCircleOutlined aria-hidden="true" />
                  <p>这些偏好和要求用于你自己的助理私聊。团队会话使用各自的设置。</p>
                </div>
                <PersonalMemoryPanel active={!!actorId} settingsSection="habits" />
                <PersonalRules />
              </>
            )}
            {tab.id === "memory" && (
              <>
                {companionSupported && <CompanionSettings section="memory" />}
                <PersonalMemoryPanel active={!!actorId} settingsSection="memory" />
              </>
            )}
            {tab.id === "greeting" &&
              (companionSupported ? (
                <CompanionSettings section="greeting" />
              ) : (
                <WorkspaceUnavailable
                  feature="主动问候"
                  pending={!availability.data && !availability.error}
                  error={availability.error}
                  onRetry={availability.refresh}
                />
              ))}
            {tab.id === "followup" && <AssistantProgressSettings />}
            {tab.id === "consulting" &&
              (contact ? <AgentConsultation contactId={contact.id} /> : contactStatus)}
            {tab.id === "profile" &&
              (contact ? (
                <PersonalAssistantProfile
                  key={contact.id}
                  contact={contact}
                  onChanged={profile.refresh}
                />
              ) : (
                contactStatus
              ))}
          </section>
        </div>
      </div>
    </main>
  );
}
