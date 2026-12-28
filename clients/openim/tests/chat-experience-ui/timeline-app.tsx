import React, { useState } from "react";
import { MemoryRouter, Routes, Route, useNavigate } from "react-router-dom";
import ChatContent from "@/pages/chat/queryChat/ChatContent";
import ChatFooter from "@/pages/chat/queryChat/ChatFooter";
import ChatDetailsDrawer from "@/pages/chat/queryChat/ChatHeader/ChatDetailsDrawer";
import HistorySearch from "@/pages/chat/queryChat/ChatHeader/HistorySearch";
import { ChatMessageActions } from "@/research/ChatMessageActions";
import { GroupChatRoster } from "@/research/GroupChatRoster";
import { useChatTimeline, locateMessage } from "@/research/chat-timeline";
import type { ChatHistoryBridge, ChatHistoryPage } from "@/types/chatHistory";
import emitter from "@/utils/events";
import { useConversationStore } from "./mock-state";
import { nativeMessages, sdkCalls, sdkBehavior, seedTimeline } from "./timeline-data";
import { messages } from "./mock-api";

function installFixtureHistory() {
  const pages = new Map<string, Map<string, ChatHistoryPage>>();
  const records = new Map<string, unknown>();
  const key = (conversation: string, kind: string, id: string) =>
    JSON.stringify([conversation, kind, id]);
  const chatHistory: Partial<ChatHistoryBridge> = {
    open: async () => ({ lease: "synthetic_history", memberId: "me" }),
    page: async (_lease, conversation, before = "") =>
      structuredClone(pages.get(conversation)?.get(before) ||
        { messages: [], hasMore: false, reachedStart: false, incomplete: true }),
    savePage: async (_lease, conversation, messages, { before = "", reachedStart = false } = {}) => {
      const history = pages.get(conversation) || new Map<string, ChatHistoryPage>();
      history.set(before, {
        messages: structuredClone(messages), hasMore: !reachedStart, reachedStart, incomplete: !reachedStart,
      });
      pages.set(conversation, history);
    },
    readRecord: async (_lease, conversation, kind, id) => records.get(key(conversation, kind, id)),
    saveRecord: async (_lease, conversation, kind, id, value) => {
      records.set(key(conversation, kind, id), value);
      return value;
    },
    remove: async (_lease, ids) => {
      for (const history of pages.values()) for (const page of history.values())
        page.messages = page.messages.filter(message => !ids.includes(message.clientMsgID));
    },
  };
  Object.assign(window, { electronAPI: { ...window.electronAPI, chatHistory } });
}

function initialize() {
  installFixtureHistory();
  seedTimeline();
  const fact = (id: string, sequence: number, origin: string, text: string) => ({
    id,
    conversationId: "group",
    sequence,
    origin,
    text,
    senderContactId: origin === "human" ? "human_me" : "agent_peer",
    mentions: [],
    resources: [],
    actionIds: [],
    turnId: null,
    createdAt: new Date().toISOString(),
  });
  messages.push(
    fact("input", 1, "human", "请比较两种实验方法"),
    fact(
      "answer",
      2,
      "model",
      '## 方法比较\n| 方法 | 条件 |\n| --- | --- |\n| A | 固定样本 |\n| B | 分组对照 |\n\n```python\nprint("synthetic")\n```\n建议补充独立重复实验。',
    ),
  );
  for (const [index, m] of messages.entries())
    nativeMessages.push({
      clientMsgID: "canonical_" + m.id,
      sendID: index ? "im_agent_peer" : "im_me",
      senderNickname: index ? "文献助手" : "测试老师",
      groupID: "test_group",
      contentType: 110,
      status: 2,
      sendTime: Date.now() + index,
      seq: 66 + index,
      customElem: {
        data: JSON.stringify({
          type: "research_message",
          bridgeVersion: "1.0.0",
          conversationId: "group",
          messageId: m.id,
          sequence: m.sequence,
        }),
      },
    });
  if (location.search.includes("menus")) {
    nativeMessages.push({
      clientMsgID: "fixture_file",
      sendID: "im_peer",
      senderNickname: "测试同事",
      groupID: "test_group",
      contentType: 105,
      status: 2,
      sendTime: Date.now(),
      seq: 68,
      fileElem: {
        fileName: "实验记录.txt",
        fileSize: 31,
        sourceUrl: "http://127.0.0.1:4389/menu-attachment.txt",
      },
    });
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 100;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#e5eff8";
    ctx.fillRect(0, 0, 240, 100);
    ctx.fillStyle = "#334155";
    ctx.font = "18px sans-serif";
    ctx.fillText("合成图片 · 菜单测试", 24, 55);
    const picture = { url: canvas.toDataURL(), width: 240, height: 100, size: 0 };
    nativeMessages.push({
      clientMsgID: "fixture_picture",
      sendID: "im_peer",
      senderNickname: "测试同事",
      groupID: "test_group",
      contentType: 102,
      status: 2,
      sendTime: Date.now(),
      seq: 69,
      pictureElem: {
        sourcePicture: picture,
        snapshotPicture: picture,
        bigPicture: picture,
      },
    });
  }
  Object.assign(window.fixture, {
    nativeMessages,
    sdkCalls,
    sdkBehavior,
    useChatTimeline,
    locateMessage,
    emitter,
  });
}
function Screen() {
  const [search, setSearch] = useState(false);
  const [details, setDetails] = useState(false);
  const nav = useNavigate();
  const current = useConversationStore((s) => s.currentConversation);
  return (
    <GroupChatRoster imID={current.conversationID}>
      <div className="fixture-banner">
        合成测试环境 · 生产消息区、搜索、转发、撤回组件 · 不连接真实账号
      </div>
      <main
        className="personal-agent-desktop"
        style={{
          height: location.search.includes("menus") ? "calc(100vh - 70px)" : 790,
          display: "flex",
          flexDirection: "column",
        }}
      >
        <header>
          <strong>{current.showName}</strong>
          <button onClick={() => setSearch(true)}>搜索聊天</button>
          <button onClick={() => setDetails(true)}>聊天详情</button>
          <button
            onClick={() => {
              const next = useConversationStore
                .getState()
                .conversationList.find(
                  (c) => c.conversationID !== current.conversationID,
                )!;
              useConversationStore.setState({ currentConversation: next });
              nav("/chat/" + next.conversationID);
            }}
          >
            切换会话
          </button>
        </header>
        <ChatMessageActions />
        <div id="chat-container" className="desktop-chat-stage">
          <div className="desktop-chat-history">
            <ChatContent key={current.conversationID} />
          </div>
        </div>
        <div style={{ height: 210, flexShrink: 0 }}>
          <ChatFooter />
        </div>
        <ChatDetailsDrawer
          open={details}
          onClose={() => setDetails(false)}
          onSearch={() => {
            setDetails(false);
            setSearch(true);
          }}
          onManage={() => {
            sdkCalls.push({ name: "manage" });
            setDetails(false);
          }}
          onAboutMe={() => {}}
        />
        <HistorySearch open={search} onClose={() => setSearch(false)} />
      </main>
    </GroupChatRoster>
  );
}
export default function TimelineApp() {
  useState(() => initialize());
  return (
    <MemoryRouter initialEntries={["/chat/fixture_group"]}>
      <Routes>
        <Route path="/chat/:conversationID" element={<Screen />} />
      </Routes>
    </MemoryRouter>
  );
}
