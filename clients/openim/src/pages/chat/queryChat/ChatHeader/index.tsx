import { TeamWorkPanel } from '@/research/TeamWorkPanel';
import { SessionType } from "@openim/wasm-client-sdk";
import { Button, Drawer, Layout, Tooltip } from "antd";
import clsx from "clsx";
import i18n, { t } from "i18next";
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";

import group_member from "@/assets/images/chatHeader/group_member.png";
import launch_group from "@/assets/images/chatHeader/launch_group.png";
import settings from "@/assets/images/chatHeader/settings.png";
import OIMAvatar from "@/research/ResearchAvatar";
import { OverlayVisibleHandle } from "@/hooks/useOverlayVisible";
import { useConversationStore, useUserStore } from "@/store";
import { emit } from "@/utils/events";

import GroupSetting from "../GroupSetting";
import SingleSetting from "../SingleSetting";
import { researchMode } from "@/research/api";
import { useResearchStore } from "@/research/store";
import { PersonalAssistantPanel } from "@/research/PersonalAssistantPanel";
import {
  EllipsisOutlined,
  TeamOutlined,
  UserOutlined,
  SearchOutlined,
} from "@ant-design/icons";
import ChatDetailsDrawer from "./ChatDetailsDrawer";
import HistorySearch from "./HistorySearch";
import { WorkbenchTaskInbox } from "@/research/WorkbenchTaskInbox";
import { useGroupChatRoster } from "@/research/GroupChatRoster";
import { AssistantMemoryControls } from "@/research/AssistantMemoryControls";
import { subscribeServiceVersion, supportsPlatformKnowledge } from "@/research/service-version";
import { GroupOrganizationBadge } from "@/research/GroupOrganization";

const menuList = [
  {
    title: t("placeholder.createGroup"),
    icon: launch_group,
    idx: 0,
  },
  {
    title: t("placeholder.invitation"),
    icon: launch_group,
    idx: 1,
  },
  {
    title: t("placeholder.setting"),
    icon: settings,
    idx: 2,
  },
];

i18n.on("languageChanged", () => {
  menuList[0].title = t("placeholder.createGroup");
  menuList[1].title = t("placeholder.invitation");
  menuList[2].title = t("placeholder.setting");
});

const ChatHeader = () => {
  const roster = useGroupChatRoster();
  const [aboutMe, setAboutMe] = useState(false);
  const [details, setDetails] = useState(false);
  const [history, setHistory] = useState(false);
  const [workbenchTasks, setWorkbenchTasks] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const actorGeneration = useResearchStore((s) => s.generation);
  const actorId = useResearchStore((s) => s.actor?.member.id);
  const memoryControlsSupported = useSyncExternalStore(subscribeServiceVersion, supportsPlatformKnowledge, supportsPlatformKnowledge);
  const singleSettingRef = useRef<OverlayVisibleHandle>(null);
  const groupSettingRef = useRef<OverlayVisibleHandle>(null);

  const currentConversation = useConversationStore(
    (state) => state.currentConversation,
  );
  const currentGroupInfo = useConversationStore((state) => state.currentGroupInfo);
  const coordinator = useResearchStore((s) => s.session?.coordinator);
  const contact = useResearchStore(
    (s) => s.contacts.find((c) => c.userID === currentConversation?.userID)?.contact,
  );
  const isCoordinator =
    coordinator?.imConversationID === currentConversation?.conversationID;
  const currentUserIsInGroup = useConversationStore((state) =>
    Boolean(state.currentMemberInGroup?.userID),
  );
  const inGroup = useConversationStore((state) =>
    Boolean(state.currentMemberInGroup?.groupID),
  );

  // locale re render
  useUserStore((state) => state.appSettings.locale);

  useEffect(() => {
    setDetails(false);
    setHistory(false);
    setAboutMe(false);
    setWorkbenchTasks(false);
    setMemoryOpen(false);
    if (singleSettingRef.current?.isOverlayOpen) {
      singleSettingRef.current?.closeOverlay();
    }
    if (groupSettingRef.current?.isOverlayOpen) {
      groupSettingRef.current?.closeOverlay();
    }
  }, [currentConversation?.conversationID, actorGeneration]);

  const menuClick = (idx: number) => {
    switch (idx) {
      case 0:
      case 1:
        emit("OPEN_CHOOSE_MODAL", {
          type: isSingleSession ? "CRATE_GROUP" : "INVITE_TO_GROUP",
          extraData: isSingleSession
            ? [{ ...currentConversation }]
            : currentConversation?.groupID,
        });
        break;
      case 2:
        if (window.electronAPI || (researchMode && isGroupSession)) {
          setDetails(true);
          break;
        }
        if (researchMode && !isGroupSession) {
          emit("OPEN_USER_CARD", { userID: currentConversation?.userID });
          break;
        }
        if (isGroupSession) {
          groupSettingRef.current?.openOverlay();
        } else {
          singleSettingRef.current?.openOverlay();
        }
        break;
      default:
        break;
    }
  };

  const isSingleSession = currentConversation?.conversationType === SessionType.Single;
  const isGroupSession = currentConversation?.conversationType === SessionType.Group;
  const memoryAssistantId = researchMode && isSingleSession && memoryControlsSupported &&
    contact?.identity.kind === "personal_agent" && contact.identity.ownerMemberId === actorId && !contact.agentRuntime ? contact.id : undefined;

  return (
    <Layout.Header className="desktop-chat-header relative border-b border-b-[var(--gap-text)] !bg-white !px-3">
      <div className="flex h-full items-center leading-none">
        <div className="flex flex-1 items-center overflow-hidden">
          {
            <OIMAvatar
              userID={currentConversation?.userID}
              src={currentConversation?.faceURL}
              text={currentConversation?.showName}
              isgroup={Boolean(currentConversation?.groupID)}
              size={42}
            />
          }
          <div
            className={clsx(
              "desktop-chat-heading ml-3 flex !h-10.5 flex-1 flex-col justify-between overflow-hidden",
            )}
          >
            <div className="truncate text-base font-semibold">
              {contact?.displayName || currentConversation?.showName}
            </div>
            {isGroupSession && currentUserIsInGroup && (
              <div className="flex items-center text-xs text-[var(--sub-text)]">
                <img width={20} src={group_member} alt="member" />
                <span>
                  {researchMode
                    ? roster.conversation
                      ? `${
                          roster.conversation.members.filter(
                            (m) => m.status === "joined",
                          ).length
                        } 位已加入${
                          roster.conversation.members.some(
                            (m) => m.status === "invited",
                          )
                            ? ` · ${
                                roster.conversation.members.filter(
                                  (m) => m.status === "invited",
                                ).length
                              } 位待接受`
                            : ""
                        }`
                      : "正在读取成员"
                    : currentGroupInfo?.memberCount}
                </span>
                {researchMode&&roster.conversation&&<GroupOrganizationBadge groupId={roster.conversation.id} onOpen={()=>setDetails(true)}/>}
              </div>
            )}
          </div>
        </div>
        <div className="mr-2 flex items-center">
          {researchMode && isGroupSession && roster.conversation?.allowedActions.includes("invite") && (
            <Button type="text" icon={<TeamOutlined />} onClick={() => menuClick(1)}>
              邀请成员
            </Button>
          )}
          {researchMode && isGroupSession && <TeamWorkPanel imID={currentConversation?.conversationID} />}
          {memoryAssistantId && <Button type="text" size="small" onClick={() => setMemoryOpen(true)}>话题与记忆</Button>}
          <button
            type="button"
            className="desktop-chat-header-action"
            aria-label="查找聊天内容"
            title="查找聊天内容"
            onClick={() => setHistory(true)}
          >
            <SearchOutlined />
          </button>
          {researchMode && isCoordinator && !window.electronAPI && (
            <Button type="text" onClick={() => setWorkbenchTasks(true)}>
              工作台任务
            </Button>
          )}
          {researchMode && isCoordinator && !window.electronAPI && (
            <Button
              className="desktop-about-me"
              type="text"
              size="small"
              icon={<UserOutlined />}
              onClick={() => setAboutMe(true)}
            >
              关于我
            </Button>
          )}
          {menuList.map((menu) => {
            if (window.electronAPI && menu.idx !== 2) return null;
            if (menu.idx === 1 && (isSingleSession || (!inGroup && !isSingleSession))) {
              return null;
            }
            if (menu.idx === 0 && !isSingleSession) {
              return null;
            }

            return (
              <Tooltip title={menu.title} key={menu.idx}>
                {window.electronAPI ? (
                  <button
                    type="button"
                    className="desktop-chat-header-action"
                    aria-label={menu.idx === 2 ? "聊天详情" : menu.title}
                    onClick={() => menuClick(menu.idx)}
                  >
                    {menu.idx === 2 ? <EllipsisOutlined /> : <TeamOutlined />}
                  </button>
                ) : (
                  <img
                    className="ml-5 cursor-pointer"
                    width={20}
                    src={menu.icon}
                    alt=""
                    onClick={() => menuClick(menu.idx)}
                  />
                )}
              </Tooltip>
            );
          })}
        </div>
      </div>
      <SingleSetting ref={singleSettingRef} />
      <Drawer
        title="个人助手与工作台"
        open={workbenchTasks && isCoordinator}
        width={560}
        onClose={() => setWorkbenchTasks(false)}
        destroyOnClose
      >
        {workbenchTasks && isCoordinator && <WorkbenchTaskInbox />}
      </Drawer>
      <GroupSetting ref={groupSettingRef} />
      <Drawer title="话题与记忆" width={620} open={memoryOpen && !!memoryAssistantId} onClose={() => setMemoryOpen(false)} destroyOnClose>
        {memoryOpen && memoryAssistantId && <AssistantMemoryControls
          key={`${actorGeneration}:${currentConversation?.conversationID}:${memoryAssistantId}`} assistantId={memoryAssistantId} />}
      </Drawer>
      {(window.electronAPI || researchMode) && (
        <>
          <ChatDetailsDrawer
            key={`details:${currentConversation?.conversationID}`}
            open={details}
            onClose={() => setDetails(false)}
            onSearch={() => {
              setDetails(false);
              setHistory(true);
            }}
            onAboutMe={() => {
              setDetails(false);
              setAboutMe(true);
            }}
            onWorkbenchTasks={researchMode && isCoordinator ? () => {
              setDetails(false);
              setWorkbenchTasks(true);
            } : undefined}
            onManage={() => {
              setDetails(false);
              groupSettingRef.current?.openOverlay();
            }}
          />
          <HistorySearch
            key={`history:${currentConversation?.conversationID}`}
            open={history}
            onClose={() => setHistory(false)}
          />
        </>
      )}
      {researchMode && (
        <PersonalAssistantPanel open={aboutMe} onClose={() => setAboutMe(false)} />
      )}
    </Layout.Header>
  );
};

export default memo(ChatHeader);
