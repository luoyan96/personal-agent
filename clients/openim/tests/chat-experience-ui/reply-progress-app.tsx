import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import {
  AgentReplyProgress,
  acknowledgeAgentReply,
  registerAgentProgress,
  useAgentReplyProgress,
} from "@/research/agent-progress";
import { saveChatRecord } from "@/research/chat-record-cache";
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
const state = useResearchStore.getState();
useResearchStore.setState({
  mappings: [{ imConversationID: imID, researchConversationId: conversationId, kind: "personal" }],
  contacts: state.contacts.map(entry => entry.contact.id === "agent_mine" ? {
    ...entry,
    contact: { ...entry.contact, displayName: "个人助理", profile: { ...entry.contact.profile, role: "coordinator" } },
  } : entry),
});
useConversationStore.setState({ currentConversation: useConversationStore.getState().conversationList[2] });
registerAgentProgress(state.generation, imID, persistedTurn);

// A transcript synchronization notification exercises the real detail refresh
// even when the service advertises support for transcript synchronization.
window.fixture = {
  notifyTurnChanged: () => saveChatRecord(conversationId, "turn", turnId, { data: persistedTurn }),
  acknowledge: (id: string) => acknowledgeAgentReply(state.generation, imID, turnId, id),
};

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

createRoot(document.getElementById("root")!).render(<App />);
