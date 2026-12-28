import i18next from "i18next";
import type { MessageItem } from "@openim/wasm-client-sdk";
import { createRoot } from "react-dom/client";
import { initReactI18next } from "react-i18next";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import zh from "@/i18n/resources/zh.json";
import ChatContent from "@/pages/chat/queryChat/ChatContent";
import {
  AgentReplyProgress,
  acknowledgeAgentReply,
  registerAgentProgress,
  useAgentReplyProgress,
} from "@/research/agent-progress";
import { saveChatRecord } from "@/research/chat-record-cache";
import { useChatOutbox, type ChatSubmission } from "@/research/chat-outbox";
import emitter from "@/utils/events";
import { useConversationStore, useResearchStore } from "./mock-state";
import "./style.css";
import "@/layout/desktop-layout.scss";

// Isolate the production read/render path for an already persisted personal
// reply. Only the account and conversation directory are synthetic; Playwright
// supplies actual HTTP responses to the production research API client.
const imID = "fixture_agent";
const conversationId = "personal";
const turnId = "synthetic_turn";
const persistedTurn = {
  id: turnId,
  conversationId,
  agentContactId: "agent_mine",
  inputMessageId: "synthetic_input",
  version: 1,
  outputMessageId: null,
};
const history = { messageIds: new Set([persistedTurn.inputMessageId]) };
const timeline = new URLSearchParams(location.search).has("timeline");
const state = useResearchStore.getState();
const coordinator = {
  kind: "personal" as const, imConversationID: imID,
  researchConversationId: conversationId, peerUserID: "im_agent_mine",
};
useResearchStore.setState({
  mappings: [coordinator],
  contacts: state.contacts.map(entry => entry.contact.id === "agent_mine" ? {
    ...entry,
    contact: { ...entry.contact, displayName: "个人助理", profile: { ...entry.contact.profile, role: "coordinator" } },
  } : entry),
});
useConversationStore.setState({ currentConversation: useConversationStore.getState().conversationList[2] });
if (timeline) {
  void i18next.use(initReactI18next).init({
    lng: "zh-CN", resources: { "zh-CN": { translation: zh } }, initImmediate: false,
  });
  useResearchStore.setState(state => ({
    ...state,
    session: { status: "available", user: { userID: "im_me" }, coordinator },
  }));
} else registerAgentProgress(state.generation, imID, persistedTurn);

// A transcript synchronization notification exercises the real detail refresh
// even when the service advertises support for transcript synchronization.
window.fixture = {
  notifyTurnChanged: () => saveChatRecord(conversationId, "turn", turnId, { data: persistedTurn }),
  acknowledge: (id: string) => acknowledgeAgentReply(state.generation, imID, turnId, id),
  acknowledgeInput: (receipt: NonNullable<ChatSubmission["receipt"]>) => {
    useChatOutbox.setState({
      items: [{
        id: "synthetic_send", generation: state.generation, conversationID: imID,
        recvID: coordinator.peerUserID, groupID: "", state: "acknowledged",
        html: "", text: receipt.message.text, receipt,
      }],
    });
    emitter.emit("CHAT_LIST_SCROLL_TO_BOTTOM", {
      actorGeneration: state.generation, selfUserID: "im_me", conversationID: imID,
    });
  },
  pushMessage: (message: MessageItem) => emitter.emit("PUSH_NEW_MSG", message),
  updateMessage: (message: MessageItem) => emitter.emit("UPDATE_ONE_MSG", message),
};

function Timeline() {
  return <MemoryRouter initialEntries={["/chat/" + imID]}>
    <main className="personal-agent-desktop" style={{ height: "calc(100vh - 24px)", display: "flex", flexDirection: "column" }}>
      <header><strong>个人助理 · 合成测试</strong></header>
      <div id="chat-container" className="desktop-chat-stage">
        <div className="desktop-chat-history">
          <Routes><Route path="/chat/:conversationID" element={<ChatContent />} /></Routes>
        </div>
      </div>
    </main>
  </MemoryRouter>;
}

function App() {
  const { visible, receipts } = useAgentReplyProgress(history, imID);
  return <MemoryRouter>
    <div className="fixture-banner">合成测试环境 · 个人助理回复</div>
    <main className="personal-agent-desktop">
      <header><strong>个人助理</strong></header>
      <p className="fixture-message">请核对本周计划。</p>
      <AgentReplyProgress visible={visible} receipts={receipts} />
    </main>
  </MemoryRouter>;
}

createRoot(document.getElementById("root")!).render(timeline ? <Timeline /> : <App />);
