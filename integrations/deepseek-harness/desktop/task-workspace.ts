import { localDeviceId } from './device-identity';
import { isNativeDeepSeekModel } from './account-profile';
import { packAssistantWorkbenchContext, packWorkContext, validateHandoff, type WorkInputs, type ContextReceipt, type Handoff, type HandoffInput } from './work-memory';
import { createHash, randomUUID } from "node:crypto";
import { assistantWordReviewMaxAuditBytes, assistantWordReviewMaxRequests, type AssistantWordReviewRecord } from './assistant-word-review';
import { assistantWordReviewRunStop, type AssistantWordReviewRun } from './assistant-word-revision';
import { setTimeout as wait } from "node:timers/promises";
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  realpath,
  lstat,
  open,
  readdir,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { archiveTaskFiles, type ArchiveReceipt, type ArchiveSelection } from './material-archive';
import { hashLocalFile, copyLocalMaterial } from './local-material-files';
import { WorkspaceSetupChatOriginal } from '../../../packages/contracts/src/workbench-setup';
import type { ExecutionScope, TaskExecutionConfig } from "../../../packages/contracts/src/team-work";
import { synchronizeWorkingFiles,type WorkingFileAnchor,type WorkingFileTransport } from "./task-file-sync";
import {
  assistantDailyMarkdown,
  assistantDailyRecordName,
  assistantDayDirectory,
  assistantDayKey,
  assistantManualNotes,
  assistantTaskFolder,
  type AssistantDailyEntry,
  type AssistantDelegation,
} from "./assistant-day-workspace";

export type TaskTarget = { kind: "research" | "personal"; taskId: string };
export type TaskContext = TaskTarget & {
  title: string;
  goal: string;
  version: number;
  agentId?: string;
  modelSelection?: {provider: string; model: string};
  executionMode?: TaskExecutionConfig["mode"];
  executionContinuation?: boolean;
  assistantDelegation?: AssistantDelegation;
};
export type TaskExecutionPreview = {
  version: number;
  goal: string;
  device: string;
  directory: string;
  inputs: { title: string; version: string | number }[];
  fingerprint: string;
  materials?: Array<ExecutionScope["materials"][number] & { title: string; required?: true }>;
  tools?: string[];
  original?: { requestId: string; materials: ExecutionScope["materials"]; expiresAt?: string; config?: TaskExecutionConfig };
  config?: TaskExecutionConfig;
  configurationOptions?: {
    models: {value:string;label:string}[];
    agents: {value:string;label:string}[];
    plugins: {value:string;label:string}[];
    multiAgentAvailable:boolean;
    unavailable?: string;
  };
};
export type TaskExecutionApproval = Pick<TaskExecutionPreview,"version"|"fingerprint"> & {
  materials?: ExecutionScope["materials"];
  expiresAt?: string;
  config?: TaskExecutionConfig;
};
export type TaskDiscussionRef = { conversationId: string; messageId: string };
export type TaskChatContext = { messages: (TaskDiscussionRef & { turnId?: string; text: string })[] };
export type TaskPaperOrigin = { repository: string; revision: string; path: string };
export type TaskPaperReceipt = { filename: string; existing: boolean };
export type TaskSource = {
  kind: Exclude<ExecutionScope["materials"][number]["kind"], "local"> | "chat";
  id: string;
  version: number;
  sha256: string;
  filename: string;
  localName: string;
};
export type AssistantComposerDraft = { text: string; changedAt: number };
type AssistantWordDraft = { requestId: string; name: string; filename: string; sha256: string; draft: string; layout: string; version?: number; partDigests?: string[] };
export type TaskBinding = TaskTarget & {
  submissionOnly?: boolean;
  sessionId: string;
  assistantManaged?: boolean;
  assistantDelegation?: AssistantDelegation & { title: string; request?: string };
  namedAssistantSessionId?: string;
  assistantOutput?: { requestId: string; name: string; sha256: string; reviewedDraft?: string;
    checks?: { checked: string[]; unchecked: string[] } };
  assistantWordDraft?: AssistantWordDraft;
  assistantWordDraftVersions?: AssistantWordDraft[];
  assistantWordReviewRun?: AssistantWordReviewRun;
  assistantWordReview?: { requestId: string; entries: AssistantWordReviewRecord[] };
  sessionTitle?: string;
  sessionHistory?: {sessionId:string;title:string;at:string}[];
  assistantComposerDraft?: AssistantComposerDraft;
  contextFingerprint?: string;
  contextReceipt?: ContextReceipt;
  contextAttachment?: ContextReceipt & { path: string };
  discussionRefs?: TaskDiscussionRef[];
  teamMaterialReceipts?: {repository:string;revision:string;entries:{id:string;name:string;sha256:string}[];createdAt:string}[];
  handoffs?: Handoff[];
  preferences?: {personalMemory:boolean;skills:string[]};
  deviceId: string;
  directory: string;
  executionWorkspace?: { requestId: string; directory: string; inputs: string[] };
  executionDeliverySources?: Record<string,string>;
  synchronizedFiles?: WorkingFileAnchor[];
  freeWorkspaceCopies?: FreeWorkspaceCopy[];
  externalRevisionCopies?: ExternalRevisionCopy[];
  agentId?: string;
  sources: TaskSource[];
  localMaterials?: { filename: string; localName: string; sha256: string; size: number; paper?: TaskPaperOrigin }[];
  archive?: ArchiveReceipt;
  note: string;
  updatedAt: string;
  pending?: { requestId: string; text: string; userText?: string; approval?: { version: number; fingerprint: string } };
  lastRequestId?: string;
  delivery?: {
    id: string;
    summary: string;
    names: string[];
    status: "pending" | "submitted";
    versionConflict?: boolean;
    replaces?: { id: string; version: number };
  };
};
export type DshTaskEvent = {
  seq: number;
  type: string;
  time: number;
  data: any;
};
type AssistantDelivery = { messageId: string; requestId: string; sessionId?: string; locator: string; localName: string };
type TaskHistoryPage = { events: DshTaskEvent[]; hasMore: boolean };

function userInput(event: DshTaskEvent) {
  return event.type === "user/message" && ["user", "user-rpc"].includes(event.data.source?.kind);
}

function requestInput(event: DshTaskEvent, requestId: string) {
  return userInput(event) && event.data.source?.rpcId === requestId;
}

function admissionFailure(events: DshTaskEvent[], requestId: string, baseline: number) {
  // RC1 can abort before logging user/message. It takes the queued item, restores
  // that exact item, and closes the same turn. Admission alone proves no outcome.
  const timeline = events.filter(event => event.seq > baseline && (event.type === "turn/start" || event.type === "turn/end" ||
    (event.type === "agent/inbox/spliced" && event.data.target === "next-turn")));
  for (let i = 0; i + 4 < timeline.length; i++) {
    const [admission, started, taken, restored, ended] = timeline.slice(i, i + 5);
    const item = admission.data.inserted?.[0];
    if (admission.type === "agent/inbox/spliced" && admission.data.start === 0 && admission.data.inserted?.length === 1 &&
        item?.role === "user" && item.source?.rpcId === requestId && typeof item.id === "string" &&
        started.type === "turn/start" && taken.type === "agent/inbox/spliced" && taken.data.start === 0 &&
        taken.data.removedCount === 1 && taken.data.inserted?.length === 0 &&
        restored.type === "agent/inbox/spliced" && restored.data.start === 0 && restored.data.inserted?.length === 1 &&
        restored.data.inserted[0].id === item.id && restored.data.inserted[0].source?.rpcId === requestId &&
        ended.type === "turn/end" && ended.data.turn === started.data.turn &&
        ["error", "aborted", "interrupted"].includes(ended.data.reason?.kind)) return ended;
  }
}
export type DshTaskState = {
  binding: TaskBinding;
  assistantDocumentComposer?: true;
  phase: "ready" | "running" | "finished" | "interrupted" | "failed";
  failureReason?: "output_limit";
  events: DshTaskEvent[];
  hasMore: boolean;
  needsApproval: boolean;
  requestEvidence?: { received: boolean; queued: boolean; inputSeq?:number; end?: DshTaskEvent };
  files: { name: string; size: number }[];
};
export type TaskDocument = { text: string; digest: string; editable: boolean; syncPending?: boolean; syncConflict?:boolean };
export type FreeWorkspaceSelection = { token: string; files: { filename: string; version: string; size: number }[] };
export type FreeWorkspaceTransferChoice = (
  { kind: "existing"; target: TaskTarget; version: number } |
  { kind: "personal"; title: string; goal: string }
) & { fileIndexes: number[]; sync: boolean; text: string };
export type FreeWorkspaceCopy = {
  name: string;
  sourceName: string;
  sha256: string;
  copiedAt: string;
  origin?: "file" | "excerpt";
};
export type FreeWorkspaceTransferReceipt = {
  target: TaskTarget;
  copies: FreeWorkspaceCopy[];
  visibility: "device" | "task";
};
export type ExternalRevisionCandidate = {
  name: string;
  filename: string;
  sha256: string;
  origin: "working" | "source" | "revision" | "delivery" | "shared";
  match: "bytes" | "content" | "partial" | "similar" | "name" | "manual";
  difference?: { before: string; after: string; partial: boolean };
};
export type ExternalRevisionPreview = {
  token: string;
  filename: string;
  candidates: ExternalRevisionCandidate[];
  suggested?: string;
  comparisonLimited?: boolean;
};
type ExternalRevisionCopy = {
  name: string;
  sourceName: string;
  sha256: string;
  baseline?: { key: string; sha256: string };
  copiedAt: string;
};
const documentLimit = 512 * 1024;
const textDocument = /\.(md|markdown|txt|csv|tsv|json|html?)$/i;
const stagedDocument = /^delivery-[a-f0-9]{64}[\\/]/;
export type TaskRpc = (
  method: string,
  request: Record<string, unknown>
) => Promise<any>;

const safeId = /^[A-Za-z0-9_-]{1,128}$/;
export function executionRequestForPath(name:string) {
  return /^execution-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})[\\/]/i.exec(name)?.[1];
}
export function taskKey(target: TaskTarget) {
  if (
    !target ||
    !["research", "personal"].includes(target.kind) ||
    !safeId.test(target.taskId)
  )
    throw Error("任务标识无效。");
  return `${target.kind}-${target.taskId}`;
}
/** A readable default folder: the DSH sidebar lists folders by name, so never show a bare task id. */
export function defaultFolder(context: TaskContext) {
  const title = context.title
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40)
    .replace(/[-.]+$/, "");
  return `${context.kind}-${title ? title + "-" : ""}${context.taskId.slice(0, 8)}`;
}
/** Task bindings are local receipts, never a second source of task/review authority. */
export class DshTaskWorkspace {
  private queues = new Map<string, Promise<unknown>>();
  constructor(
    readonly root: string,
    private rpc: TaskRpc,
    private valid: () => Promise<void>
  ) {}
  async executionCatalog() {
    const [models,plugins]=await Promise.allSettled([this.rpc("models/catalog",{}),this.rpc("pluginInventory/list",{})]);
    await this.valid();
    return {models:models.status==='fulfilled'?models.value:undefined,plugins:plugins.status==='fulfilled'?plugins.value:undefined};
  }
  private async save(binding: TaskBinding, beforeCommit?: () => Promise<void>) {
    await this.valid();
    const file = path.join(this.root, taskKey(binding) + ".json");
    await mkdir(this.root, { recursive: true });
    const temp = file + "." + randomUUID() + ".tmp";
    binding.updatedAt = new Date().toISOString();
    try {
      await writeFile(temp, JSON.stringify(binding), { mode: 0o600 });
      const delays = [25, 75, 150];
      for (let attempt = 0; ; attempt++) {
        if (attempt > 0) await this.valid();
        if (beforeCommit) await beforeCommit();
        try {
          await rename(temp, file);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== "win32" || attempt >= delays.length || !["EPERM", "EBUSY"].includes(code ?? "")) throw error;
          await wait(delays[attempt]);
        }
      }
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  }
  async importTeamPapers(
    target: TaskTarget,
    papers: { origin: TaskPaperOrigin; bytes: Buffer }[],
    reauthorize: () => Promise<void>,
  ): Promise<TaskPaperReceipt[]> {
    return this.exclusive(target, async () => {
      const state = await this.status(target);
      if (!state) throw Error("请先打开任务工作区。");
      if (state.phase === "running" || state.binding.pending)
        throw Error("请先结束或核对正在进行的工作，再加入论文。");
      const binding = state.binding;
      const materials = binding.localMaterials ??= [];
      const results: TaskPaperReceipt[] = [];
      const created: string[] = [];
      let changed = false;
      try {
        await reauthorize();
        for (const { origin, bytes } of papers) {
          const filename = path.posix.basename(origin.path);
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          const prior = await this.sameMaterial(binding, sha256);
          const localName = prior || `paper-${sha256}.pdf`;
          const index = materials.findIndex(item => item.localName === localName && item.sha256 === sha256);
          results.push({ filename, existing: Boolean(prior) });
          if (index >= 0 && materials[index].paper) continue;
          if (index < 0 && materials.length >= 100) throw Error("本任务已记录 100 个补充素材。");
          const destination = await this.filePath(binding, localName, true);
          if (!prior) {
            try {
              await this.valid();
              await writeFile(destination, bytes, { flag: "wx" });
              created.push(destination);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST" ||
                  (await hashLocalFile(destination)).sha256 !== sha256) throw error;
            }
          }
          const record = { filename, localName, sha256, size: bytes.length, paper: origin };
          if (index >= 0) materials[index] = record;
          else materials.push(record);
          changed = true;
        }
        if (changed) await this.save(binding, reauthorize);
        return results;
      } catch (error) {
        await Promise.allSettled(created.map(file => unlink(file)));
        throw error;
      }
    });
  }
  async load(target: TaskTarget): Promise<TaskBinding | undefined> {
    await this.valid();
    let b: TaskBinding;
    try {
      b = JSON.parse(
        await readFile(path.join(this.root, taskKey(target) + ".json"), "utf8")
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (
      taskKey(b) !== taskKey(target) ||
      typeof b.sessionId !== "string" ||
      !safeId.test(b.sessionId) ||
      !path.isAbsolute(b.directory) ||
      !Array.isArray(b.sources) ||
      (b.executionWorkspace && (!safeId.test(b.executionWorkspace.requestId) ||
        path.relative(path.join(b.directory,"execution-"+b.executionWorkspace.requestId),b.executionWorkspace.directory))) ||
      (b.assistantDelegation && (b.kind !== "personal" || !assistantDayKey.test(b.assistantDelegation.date) ||
        typeof b.assistantDelegation.title !== "string"))
    )
      throw Error("任务工作记录损坏，请保留目录并联系维护者。");
    if (b.assistantDelegation) await this.verifyDailyTaskDirectory(b);
    return b;
  }
  private async assistantDayPath(date: string) {
    const root = await realpath(this.root);
    const directory = assistantDayDirectory(root, date);
    const canonical = await realpath(directory);
    if (path.relative(directory, canonical) || !(await lstat(directory)).isDirectory())
      throw Error("个人助理的日期目录已变化，请核对工作区。");
    return canonical;
  }
  async verifyDailyTaskDirectory(binding: TaskBinding) {
    if (!binding.assistantDelegation || binding.kind !== "personal") throw Error("个人助理的工作区绑定无效。");
    const day = await this.assistantDayPath(binding.assistantDelegation.date);
    const expected = path.join(day, assistantTaskFolder(binding.taskId));
    const canonical = await realpath(binding.directory);
    if (path.relative(expected, canonical) || !(await lstat(expected)).isDirectory())
      throw Error("个人助理的任务目录已变化，请核对工作区。");
    return canonical;
  }
  async assistantDailyRecord(date: string, mayRead: (target: TaskTarget) => Promise<boolean> = async () => true) {
    const directory = await this.assistantDayPath(date);
    const records = await readdir(this.root);
    const accounts = await readdir(directory, { withFileTypes: true });
    const entries: AssistantDailyEntry[] = [];
    for (const account of accounts) {
      if (!account.isDirectory() || !account.name.startsWith("task-")) continue;
      const taskId = account.name.slice(5);
      if (!safeId.test(taskId)) continue;
      const binding = await this.load({ kind: "personal", taskId }).catch(() => undefined);
      if (binding?.assistantDelegation?.date !== date || !await mayRead(binding)) continue;
      const prefix = taskKey(binding) + ".delivery.";
      const deliveries: AssistantDailyEntry["deliveries"] = [];
      for (const name of records) {
        if (!name.startsWith(prefix) || !/^[a-f0-9-]{36}\.json$/.test(name.slice(prefix.length))) continue;
        const receipt = await readFile(path.join(this.root, name), "utf8").then(JSON.parse).catch(() => undefined);
        if (receipt?.done !== true || receipt.id !== name.slice(prefix.length, -5) || !Array.isArray(receipt.names)) continue;
        const messageId = receipt.result?.result?.messageId;
        const summary = receipt.result?.result?.summary ?? receipt.summary;
        deliveries.push({
          ...(typeof messageId === "string" && safeId.test(messageId) ? { messageId } : {}),
          ...(typeof summary === "string" ? { summary: summary.slice(0, 8000) } : {}),
          ...(typeof receipt.sessionReply === "string" ? { sessionReply: receipt.sessionReply.slice(0, 2000) } : {}),
          ...(typeof receipt.submittedAt === "string" && !Number.isNaN(Date.parse(receipt.submittedAt))
            ? { submittedAt: new Date(receipt.submittedAt).toISOString() } : {}),
          filenames: receipt.names.filter((value: unknown) => typeof value === "string").map((name: string) => path.basename(name)),
        });
      }
      if (!binding.namedAssistantSessionId && !deliveries.length) continue;
      const { title, request, conversationId, messageId } = binding.assistantDelegation;
      entries.push({
        taskId, title, ...(conversationId && messageId && safeId.test(conversationId) && safeId.test(messageId)
          ? { conversationId, messageId } : {}),
        ...(typeof request === "string" && request.trim() ? { request } : {}),
        sessions: [
          ...(binding.sessionHistory ?? []).map(({ sessionId, title }) => ({ sessionId, title })),
          ...(binding.namedAssistantSessionId === binding.sessionId
            ? [{ sessionId: binding.sessionId, title: binding.sessionTitle || title }] : []),
        ],
        deliveries: deliveries.sort((a, b) => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? "")),
      });
    }
    await this.valid();
    return entries;
  }
  async assistantDailyNotes(date: string) {
    await this.refreshAssistantDailyRecord(date);
    const directory = await this.assistantDayPath(date);
    const text = await this.readDailyMarkdown(path.join(directory, assistantDailyRecordName));
    await this.valid();
    return assistantManualNotes(date, text);
  }
  private async readDailyMarkdown(file: string) {
    const previous = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!previous) return "";
    if (!previous.isFile() || previous.nlink !== 1) throw Error("当日记录文件已变化。");
    if (previous.size > 8 * 1024 * 1024) throw Error("当日记录超过可读取的大小。");
    return readFile(file, "utf8");
  }
  private async updateAssistantDailyRecord(binding: TaskBinding) {
    await this.refreshAssistantDailyRecord(binding.assistantDelegation?.date);
  }
  private async refreshAssistantDailyRecord(date?: string) {
    if (!date) return;
    // Date-level serialization covers simultaneous completions from distinct tasks.
    await this.exclusive({ kind: "research", taskId: "assistant-daily-record-" + date }, async () => {
      const directory = await this.assistantDayPath(date);
      const file = path.join(directory, assistantDailyRecordName);
      const entries = await this.assistantDailyRecord(date);
      const previous = await this.readDailyMarkdown(file);
      const markdown = assistantDailyMarkdown(date, entries, previous);
      if (previous === markdown) return;
      const temp = file + "." + randomUUID() + ".tmp";
      try {
        await writeFile(temp, markdown, { mode: 0o600, flag: "wx" });
        await this.valid();
        if (await this.readDailyMarkdown(file) !== previous) throw Error("当日记录正在编辑。");
        await rename(temp, file);
      } finally {
        await unlink(temp).catch(() => {});
      }
    }).catch(() => { /* The persisted task and delivery receipts remain available in the workbench. */ });
  }
  async assistantFileTarget(sessionId: string) {
    if (!sessionId.startsWith("acceptcat-job-") || !safeId.test(sessionId)) return;
    const entries = await readdir(this.root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const match = /^personal-([A-Za-z0-9_-]{1,128})\.json$/.exec(entry);
      if (!match) continue;
      const target = { kind: "personal" as const, taskId: match[1] };
      const binding = await this.load(target).catch(() => undefined);
      if (binding?.assistantManaged &&
          (binding.sessionId === sessionId || binding.sessionHistory?.some((item) => item.sessionId === sessionId)))
        return target;
    }
  }
  async assistantDeliveries(binding: TaskBinding, extension: RegExp, messageId?: string): Promise<AssistantDelivery[]> {
    const prefix = taskKey(binding) + ".delivery.";
    const deliveries: AssistantDelivery[] = [];
    for (const entry of await readdir(this.root)) {
      if (!entry.startsWith(prefix) || !/^[a-f0-9-]{36}\.json$/.test(entry.slice(prefix.length))) continue;
      const receipt = await readFile(path.join(this.root, entry), "utf8").then(JSON.parse).catch((error: NodeJS.ErrnoException) => {
        if (error instanceof SyntaxError || error.code === "ENOENT") return undefined;
        throw error;
      });
      if (receipt?.id !== entry.slice(prefix.length, -5) || receipt.done !== true ||
          typeof receipt.workbenchRequestId !== "string" || !safeId.test(receipt.workbenchRequestId) ||
          (receipt.sessionId !== undefined && (typeof receipt.sessionId !== "string" || !safeId.test(receipt.sessionId))) ||
          typeof receipt.result?.result?.messageId !== "string" || !safeId.test(receipt.result.result.messageId) ||
          (messageId && receipt.result.result.messageId !== messageId)) continue;
      const sources = receipt.result.result.sources;
      if (!Array.isArray(sources) || sources.length !== 1) continue;
      const [source] = sources;
      if (typeof source?.label !== "string" || !/^[^/\\:\u0000]+$/.test(source.label) || !extension.test(source.label) ||
          typeof source.locator !== "string" || !/^research-library:[A-Za-z0-9_-]+:v[1-9][0-9]*:[a-f0-9]{64}$/.test(source.locator))
        continue;
      // Older receipts can use the basename. Newer ones preserve the exact selected path.
      const localName = receipt.names === undefined ? source.label : Array.isArray(receipt.names) && receipt.names.length === 1
        ? receipt.names[0] : undefined;
      if (typeof localName !== "string" || !extension.test(localName)) continue;
      deliveries.push({
        messageId: receipt.result.result.messageId, requestId: receipt.workbenchRequestId,
        sessionId: receipt.sessionId, locator: source.locator, localName,
      });
    }
    await this.valid();
    return deliveries;
  }
  async assistantCompletedTurns(sessionId: string, throughSeq?: number) {
    if (!sessionId.startsWith("acceptcat-job-") || !safeId.test(sessionId)) return new Map<string, number>();
    const projection = await this.rpc("session/projections", { sessionId });
    const turns = new Map<string, number>();
    if (projection?.kind !== "sequenced" || (throughSeq !== undefined && throughSeq > projection.asOfSeq)) return turns;
    const through = throughSeq ?? projection.asOfSeq;
    let before: number | undefined;
    const pages: DshTaskEvent[][] = [];
    for (let i = 0; i < 10; i++) {
      const { events, hasMore } = await this.historyPage(sessionId, through, 100, before);
      pages.unshift(events);
      if (!hasMore || !events.length ||
          (throughSeq !== undefined && events.slice(0, -1).some((event) => event.type === "turn/end"))) break;
      before = events[0].seq;
    }
    const inputs: Array<string | undefined> = [];
    let started = false;
    for (const event of pages.flat()) {
      if (userInput(event))
        inputs.push(event.data.source?.rpcId);
      else if (event.type === "turn/start") started = true;
      else if (event.type === "turn/end") {
        if (started && inputs.length === 1 && inputs[0] && event.data.reason?.kind === "completed")
          turns.set(inputs[0], event.seq);
        started = false;
        inputs.length = 0;
      }
    }
    await this.valid();
    return turns;
  }
  async matchesAssistantInput(sessionId: string, inputSeq: number, requestId: string) {
    const { events } = await this.historyPage(sessionId, inputSeq, 1);
    await this.valid();
    return events.some(event => event.seq === inputSeq && requestInput(event, requestId));
  }

  private async historyPage(sessionId: string, throughSeq: number, maxMessages: number, beforeSeq?: number): Promise<TaskHistoryPage> {
    const page = await this.rpc("session/events", {
      address: { kind: "session", sessionId }, throughSeq, maxMessages,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
    });
    return { events: page.records.map((record: { event: DshTaskEvent }) => record.event), hasMore: page.hasMore };
  }

  private async requestHistory(sessionId: string, cursor: number, requestId: string, baseline: number, page: TaskHistoryPage) {
    let events = page.events;
    let input = events.find(event => event.seq > baseline && requestInput(event, requestId));
    for (let i = 1; !input && page.hasMore && events.length && events[0].seq > baseline && i < 10; i++) {
      page = await this.historyPage(sessionId, cursor, 100, events[0].seq);
      if (!page.events.length || page.events.at(-1)!.seq >= events[0].seq) break;
      events = [...page.events, ...events];
      input = page.events.find(event => event.seq > baseline && requestInput(event, requestId));
    }
    const inputSeq = input?.seq;
    const end = inputSeq === undefined
      ? admissionFailure(events, requestId, baseline)
      : events.find(event => event.seq > inputSeq && event.type === "turn/end");
    return { events, input, end };
  }

  async assistantFinishedTurn(target: TaskTarget, requestId: string) {
    const binding = await this.load(target);
    if (!binding?.assistantManaged || (binding.lastRequestId !== requestId && binding.pending?.requestId !== requestId)) return;
    const state = await this.rpc("session/state", { sessionId: binding.sessionId });
    if (state.running || state.queue?.length) return { phase: "waiting" as const };
    const page = await this.historyPage(binding.sessionId, state.cursor, 100);
    const { input, end, events } = await this.requestHistory(binding.sessionId, state.cursor, requestId, -1, page);
    if (!input || end?.data.reason?.kind !== "completed" ||
        events.some(event => event.seq > input.seq && userInput(event)) ||
        events.some(event => event.seq > end.seq && (event.type === "turn/start" || event.type === "turn/end"))) return;
    await this.valid();
    return { phase: "finished" as const, binding, events: events.filter(event => event.seq > input.seq && event.seq < end.seq) };
  }
  async configureAssistantWordMode(binding: TaskBinding, defaultModel: string) {
    if (!binding.assistantManaged || !binding.sessionId.startsWith('acceptcat-job-') ||
        binding.sessionId.startsWith('acceptcat-job-html-')) throw Error('当前工作台会话没有受管 Word 授权。');
    const projection = await this.rpc('session/projections', { sessionId: binding.sessionId });
    if (projection?.kind !== 'sequenced') throw Error('工作台无法核对本轮模型。');
    const selection = projection.values.modelSelection;
    const route = selection?.next ?? selection?.lastUsed ?? { provider: 'deepseek-official', model: defaultModel };
    if (route.provider !== 'deepseek-official' || !isNativeDeepSeekModel(route.model) || route.reasoningEffort === 'off') return;
    const { selected } = await this.rpc('session/selectModel', {
      sessionId: binding.sessionId, provider: route.provider, model: route.model, reasoningEffort: 'off',
    });
    if (selected?.provider !== route.provider || selected?.model !== route.model || selected.reasoningEffort !== 'off')
      throw Error('工作台未能应用本轮分段写作模式。');
    await this.valid();
  }
  async exclusive<T>(
    target: TaskTarget,
    operation: () => Promise<T>
  ): Promise<T> {
    const key = taskKey(target),
      previous = this.queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    this.queues.set(key, next);
    try {
      return await next;
    } finally {
      if (this.queues.get(key) === next) this.queues.delete(key);
    }
  }
  async open(context: TaskContext, selectedDirectory?: string, assistantManaged: boolean | 'html' = false) {
    return this.exclusive(context, async () => {
      const b = await this.load(context) ?? await this.reserveBinding(context, { selectedDirectory, assistantManaged });
      await this.ensureSession(b, context);
      await this.updateAssistantDailyRecord(b);
      await this.valid();
      return b;
    });
  }
  plannedDirectory(context: TaskContext, selectedDirectory?: string) {
    const delegation = context.kind === "personal" ? context.assistantDelegation : undefined;
    return delegation
      ? path.join(assistantDayDirectory(this.root, delegation.date), assistantTaskFolder(context.taskId))
      : selectedDirectory || path.join(this.root, "files", defaultFolder(context));
  }
  async previewDirectory(context: TaskContext, binding?: Pick<TaskBinding, "directory">) {
    if (binding) return realpath(binding.directory);
    // The task directory may not exist yet. Preserve its planned suffix under
    // the real parent so junctions and Windows short names resolve as at open.
    const pending: string[] = [];
    let directory = this.plannedDirectory(context);
    for (;;) {
      try {
        return path.join(await realpath(directory), ...pending.reverse());
      } catch (error) {
        const parent = path.dirname(directory);
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === directory) throw error;
        pending.push(path.basename(directory));
        directory = parent;
      }
    }
  }
  private async reserveBinding(context: TaskContext, options: {
    selectedDirectory?: string;
    assistantManaged?: boolean | 'html';
    submissionOnly?: true;
  }) {
    const { selectedDirectory, assistantManaged, submissionOnly } = options;
    const delegation = context.kind === "personal" ? context.assistantDelegation : undefined;
    const directory = this.plannedDirectory(context, selectedDirectory);
    if (delegation) {
      await mkdir(assistantDayDirectory(this.root, delegation.date), { recursive: true });
      await this.assistantDayPath(delegation.date);
    }
    await mkdir(directory, { recursive: true });
    const prefix = assistantManaged === 'html' ? 'acceptcat-job-html-' : assistantManaged ? 'acceptcat-job-' : 'acceptcat-';
    const title = context.title.slice(0, 150);
    const binding: TaskBinding = {
      kind: context.kind, taskId: context.taskId, agentId: context.agentId,
      ...(submissionOnly ? { submissionOnly } : {}),
      ...(assistantManaged ? { assistantManaged: true } : {}),
      ...(delegation ? { assistantDelegation: { ...delegation, title: context.title, request: context.goal.slice(0, 8000) } } : {}),
      sessionId: prefix + randomUUID(),
      ...(!submissionOnly || delegation
        ? { sessionTitle: delegation ? title : `${title} · ${context.taskId.slice(0, 8)}` } : {}),
      deviceId: await localDeviceId(this.root),
      directory: await realpath(directory),
      sources: [],
      note: "",
      updatedAt: new Date().toISOString(),
    };
    if (delegation) await this.verifyDailyTaskDirectory(binding);
    // Reserve the identity before calling the host; a lost create response must not mint another session.
    await this.save(binding);
    return binding;
  }
  private async ensureSession(b:TaskBinding, context:TaskContext) {
      if (b.assistantDelegation) await this.verifyDailyTaskDirectory(b);
      const projection = await this.rpc("session/projections", {
        sessionId: b.sessionId,
      });
      if (!projection) {
        if (b.assistantDelegation)
          await this.rpc("workspace/create", { path: await this.assistantDayPath(b.assistantDelegation.date) });
        const workspace = await this.rpc("workspace/create", {
          path: b.executionWorkspace?.directory ?? b.directory,
        });
        if (b.assistantDelegation && workspace.workspace.title === path.basename(b.directory)) {
          const title = b.assistantDelegation.title.slice(0, 120);
          const renameWorkspace = (title: string) => this.rpc("workspace/rename", { workspaceId: workspace.workspace.workspaceId, title });
          await renameWorkspace(title).catch((error: { code?: string }) => {
            if (error.code !== "workspace/name-conflict") throw error;
            const suffix = createHash("sha256").update(b.taskId).digest("hex").slice(0, 10);
            return renameWorkspace(`${title} · ${suffix}`);
          });
        }
        const result = await this.rpc("session/create", {
          sessionId: b.sessionId,
          workspaceId: workspace.workspace.workspaceId,
        });
        if (result.sessionId !== b.sessionId)
          throw Error("DSH 返回了另一会话，未绑定到任务，请核对历史。");
      }
      if (!projection || b.assistantDelegation && b.namedAssistantSessionId !== b.sessionId) {
        await this.rpc("session/rename", {
          sessionId: b.sessionId,
          title: b.sessionTitle || context.title,
        });
        if (b.assistantDelegation) {
          b.namedAssistantSessionId = b.sessionId;
          await this.save(b);
        }
      }
      if (b.submissionOnly) { delete b.submissionOnly; await this.save(b); }
  }
  private async rotate(b:TaskBinding, context:TaskContext) {
    const state=await this.status(context);
    if(b.pending || state?.phase==='running')throw Error('请先结束本轮并核对未确认请求，再切换会话。');
    if((b.sessionHistory?.length||0)>=50)throw Error('本任务已保留 50 个历史会话，请归档任务后继续。');
    b.sessionHistory=[...(b.sessionHistory||[]),{sessionId:b.sessionId,title:b.sessionTitle||context.title,at:new Date().toISOString()}];
    b.sessionId=(b.sessionId.startsWith('acceptcat-job-html-')?'acceptcat-job-html-':b.assistantManaged?'acceptcat-job-':'acceptcat-')+randomUUID();
    const suffix = b.assistantDelegation ? "" : ` · ${context.taskId.slice(0,8)}`;
    b.sessionTitle=`${context.title.slice(0,120)}${suffix} · ${b.sessionHistory.length+1}`;
    delete b.lastRequestId;
    delete b.assistantComposerDraft;
    await this.save(b);
    await this.ensureSession(b,context);
    await this.updateAssistantDailyRecord(b);
  }
  async newSession(context:TaskContext) {
    return this.exclusive(context,async()=>{
      const b=await this.load(context);if(!b)throw Error('请先打开任务。');
      // Resume a lost create response before reserving yet another identity.
      const projection=await this.rpc('session/projections',{sessionId:b.sessionId});
      if(!projection || b.assistantDelegation && b.namedAssistantSessionId !== b.sessionId){
        await this.ensureSession(b,context);await this.updateAssistantDailyRecord(b);return;
      }
      await this.rotate(b,context);
    });
  }
  async abandonPending(context:TaskContext, expectedRequestId?:string) {
    return this.exclusive(context,async()=>{
      const state=await this.status(context),b=state?.binding;
      if(!b?.pending || expectedRequestId && b.pending.requestId!==expectedRequestId)return;
      if(state?.phase==='running')throw Error('请先停止并核对原运行。');
      b.lastRequestId=b.pending.requestId;delete b.pending;await this.save(b);
      await this.rotate(b,context);
    });
  }
  async preferences(target:TaskTarget,value:{personalMemory:boolean;skills:string[]}) {
    if(!value||typeof value.personalMemory!=='boolean'||!Array.isArray(value.skills)||value.skills.length>2||value.skills.some(s=>typeof s!=='string'||!safeId.test(s)))throw Error('每轮最多选择两个 Skill。');
    return this.exclusive(target,async()=>{const b=await this.load(target);if(!b)throw Error('请先打开任务。');if(b.pending)throw Error('请先核对原请求。');b.preferences={personalMemory:value.personalMemory,skills:[...new Set(value.skills)]};await this.save(b);});
  }
  async checkpoint(target:TaskTarget,value:HandoffInput,expectedVersion:number,fingerprint:string) {
    const fields=validateHandoff(value);
    return this.exclusive(target,async()=>{
      const state=await this.status(target),b=state?.binding;if(!state||!b)throw Error('请先打开任务。');
      if(b.pending||state.phase==='running')throw Error('请先结束并核对本轮，再保存交接。');
      const version=b.handoffs?.at(-1)?.version||0;
      if(version!==expectedVersion)throw Error('交接摘要已更新，请刷新核对。');
      if(version>=100)throw Error('本任务已保留 100 版交接摘要。');
      const outputs=[] as Handoff['outputs'];
      for(const file of state.files.slice(0,20)){try{const bytes=await this.readOutput(target,file.name);outputs.push({name:file.name,sha256:createHash('sha256').update(bytes).digest('hex')});}catch{/* unsupported or oversized files are not claimed as verified evidence */}}
      const h:Handoff={...fields,version:version+1,sessionId:b.sessionId,throughSeq:state.events.at(-1)?.seq||0,createdAt:new Date().toISOString(),fingerprint,sourceRefs:b.sources.map(({id,version,sha256})=>({id,version,sha256})),outputs};
      b.handoffs=[...(b.handoffs||[]),h];await this.save(b);return h;
    });
  }
  async status(target: TaskTarget, proof?: { requestId: string; baseline: number }): Promise<DshTaskState | undefined> {
    const b = await this.load(target);
    if (!b) return;
    if (b.submissionOnly) return { binding: b, phase: "ready" as const, events: [], hasMore: false, needsApproval: false, files: await this.files(b) };
    const state = await this.rpc("session/state", { sessionId: b.sessionId }).catch(error => {
      if (error?.code === "session/not-found" || error?.code === "session/migration-required")
        throw Error("DSH 会话需要恢复或迁移，请重新打开任务工作台。");
      throw error;
    });
    const page = await this.historyPage(b.sessionId, state.cursor, 100);
    const { events } = page;
    // The execution journal may match user-rpc events without making their
    // prompt text visible to the renderer.
    const evidence = proof && await this.requestHistory(b.sessionId, state.cursor, proof.requestId, proof.baseline, page);
    const running = state.running;
    const last = [...events]
      .reverse()
      .find((e) => e.type === "turn/end" || e.type === "turn/start");
    const reason = last?.data.reason?.kind;
    const phase = running
      ? "running"
      : !last
      ? "ready"
      : last.type === "turn/start"
      ? "interrupted"
      : reason === "completed"
      ? "finished"
      : reason === "aborted" || reason === "interrupted"
      ? "interrupted"
      : "failed";
    await this.valid();
    // Keep model system context, request headers and hidden reasoning in the DSH host.
    const visible = events
      .filter((e) =>
        [
          "user/message",
          "assistant/message",
          "assistant/attempt",
          "tool/call",
          "tool/result",
          "turn/start",
          "turn/end",
        ].includes(e.type)
      )
      .filter(
        (e) => e.type !== "user/message" || (!b.assistantManaged && e.data.source?.kind === "user")
      )
      .map((e) =>
        e.type === "assistant/message"
          ? {
              ...e,
              data: {
                message: {
                  content: (e.data.message?.content || []).filter(
                    (c: any) => c.type === "text"
                  ),
                },
              },
            }
          : e
      );
    return {
      binding: b,
      phase,
      ...(phase === "failed" && reason === "max-tokens" ? { failureReason: "output_limit" as const } : {}),
      events: visible,
      hasMore: page.hasMore,
      needsApproval: running && state.pendingInput.includes("approval"),
      ...(evidence && { requestEvidence: { received: Boolean(evidence.input),
        queued: state.queue?.some((item: { rpcId?: string }) => item.rpcId === proof?.requestId) === true,
        ...(evidence.input ? { inputSeq: evidence.input.seq } : {}), end: evidence.end } }),
      files: await this.files(b),
    };
  }
  async cancel(target: TaskTarget) {
    const b = await this.load(target);
    if (!b) throw Error("请先打开任务。");
    await this.rpc("session/cancel", { sessionId: b.sessionId });
  }
  async saveAssistantComposerDraft(target: TaskTarget, sessionId: string, draft: AssistantComposerDraft, verify: () => Promise<void>) {
    return this.exclusive(target, async () => {
      const binding = await this.load(target);
      if (!binding || binding.sessionId !== sessionId) throw Error("任务会话已变化。");
      const previous = binding.assistantComposerDraft;
      if (previous && (previous.text === draft.text || previous.changedAt > draft.changedAt)) return;
      binding.assistantComposerDraft = draft;
      await this.save(binding, verify);
    });
  }
  async verifyAssistantPermissions(binding: TaskBinding) {
    const projection = await this.rpc("session/projections", { sessionId: binding.sessionId });
    if (!binding.assistantManaged || !binding.sessionId.startsWith('acceptcat-job-') ||
        projection?.kind !== "sequenced" || projection.values?.permissions?.currentValue !== "workspace-write")
      throw Error("助理任务要求 DSH 使用工作目录写入权限，请检查此任务的权限模式。");
    const current = projection.values?.workingDirectory;
    const expected = binding.assistantDelegation ? await this.verifyDailyTaskDirectory(binding) : await realpath(binding.directory);
    if (typeof current !== "string" || path.relative(expected, await realpath(current)))
      throw Error("助理会话的执行目录与本项委托不一致。");
  }
  async verifyTaskExecutionPermissions(binding: TaskBinding) {
    const projection = await this.rpc("session/projections", { sessionId: binding.sessionId });
    if (projection?.kind !== "sequenced" || projection.values?.permissions?.currentValue !== "workspace-write")
      throw Error("任务委托要求工作目录写入权限，请在工作台核对权限模式。");
    const current = projection.values?.workingDirectory;
    const expected = binding.executionWorkspace?.directory ?? binding.directory;
    if (typeof current !== "string" || path.relative(await realpath(expected), await realpath(current)))
      throw Error("任务执行目录已变化，请在工作台核对。");
  }
  async prepareExecutionWorkspace(context:TaskContext, requestId:string, materials:ExecutionScope["materials"]) {
    return this.exclusive(context,async()=>{
      const b=await this.load(context);
      if(!b||!safeId.test(requestId))throw Error("请先打开任务工作区。");
      const relative="execution-"+requestId, directory=await this.filePath(b,relative,true);
      if(b.executionWorkspace?.requestId===requestId){
        if(b.executionWorkspace.directory!==directory)throw Error("原执行目录已变化。");
        if(b.executionWorkspace.inputs.length!==materials.length)throw Error("原执行材料范围已变化。");
        for(const [index,material] of materials.entries()){
          const expected=material.kind==="local"?material.version:b.sources.find(
            value=>value.kind===material.kind&&value.id===material.id&&value.version===material.version)?.sha256;
          const selected=await this.filePath(b,path.join(relative,b.executionWorkspace.inputs[index]));
          if(!expected||!(await lstat(selected)).isFile()||(await hashLocalFile(selected)).sha256!==expected)
            throw Error("本轮执行材料已变化，请核对原版本。");
        }
        await this.ensureSession(b,context);
        return b;
      }
      const state=await this.status(context);
      if (b.pending || state?.phase==="running") throw Error("请先核对原工作区运行。");
      if ((b.sessionHistory?.length??0)>=50) throw Error("本任务的历史会话已达到本机上限。");
      await mkdir(directory).catch((error:NodeJS.ErrnoException)=>{if(error.code!=="EEXIST")throw error;});
      const paths:string[]=[];
      for(const [index,material] of materials.entries()){
        const item=material.kind==="local"
          ? b.localMaterials?.find(value=>value.sha256===material.version && value.sha256===material.id)
          : b.sources.find(value=>value.kind===material.kind&&value.id===material.id&&value.version===material.version);
        if(!item)throw Error("选择的材料尚未保存到此设备。");
        const from=await this.filePath(b,item.localName);
        if(!(await lstat(from)).isFile()||(await hashLocalFile(from)).sha256!==item.sha256)
          throw Error("选择的材料本机副本已变化。");
        const name="input-"+(index+1)+"-"+path.basename(item.filename);
        const destination=await this.filePath(b,path.join(relative,name),true);
        let copied: {sha256:string};
        try{copied=await copyLocalMaterial(from,destination);}
        catch(error){
          if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;
          copied=await hashLocalFile(destination);
        }
        if(copied.sha256!==item.sha256)throw Error("执行目录的输入版本已变化。");
        paths.push(name);
      }
      const all=await readdir(directory);
      if(all.some(name=>!paths.includes(name)))throw Error("执行目录已有未授权的文件。");
      b.sessionHistory=[...(b.sessionHistory??[]),{sessionId:b.sessionId,title:b.sessionTitle??context.title,at:new Date().toISOString()}];
      b.sessionId="acceptcat-run-"+randomUUID();
      b.sessionTitle=context.title.slice(0,120)+" · AI 执行";
      b.executionWorkspace={requestId,directory,inputs:paths};
      delete b.lastRequestId;
      delete b.contextFingerprint;
      await this.save(b);
      await this.ensureSession(b,context);
      return b;
    });
  }
  async portableExecutionCheckpoint(binding:TaskBinding) {
    const workspace=binding.executionWorkspace;
    if(!workspace)return false;
    const expected=await this.filePath(binding,"execution-"+workspace.requestId);
    if(path.relative(expected,await realpath(workspace.directory)))return false;
    return (await readdir(expected)).every(name=>workspace.inputs.includes(name));
  }
  async assistantWordDraftPath(binding: TaskBinding, requestId: string, draft?: string, sha256?: string) {
    const receipt = binding.assistantWordDraft;
    if (!receipt ||
        draft !== undefined && receipt.draft !== draft || sha256 !== undefined && receipt.sha256 !== sha256) return;
    return this.assistantWordDraftReceiptPath(binding, requestId, receipt);
  }
  async assistantWordDraftReceiptPath(binding: TaskBinding, requestId: string, receipt: AssistantWordDraft) {
    if (!safeId.test(requestId) || receipt.requestId !== requestId) return;
    const [folder, revision, filename, ...extra] = receipt.name.split(path.sep);
    if (folder !== `drafts-${requestId}` || !/^[a-f0-9-]{36}$/u.test(revision ?? '') || extra.length ||
        filename !== receipt.filename || !filename?.match(/\.docx$/iu) || !/^[a-f0-9]{64}$/u.test(receipt.sha256))
      throw Error('工作稿保存记录损坏。');
    const file = await this.filePath(binding, receipt.name);
    return { file, receipt };
  }
  async recordAssistantWordDraft(target: TaskTarget, sessionId: string, requestId: string, filename: string, bytes: Buffer,
    draft: string, layout: string, reauthorize: (binding: TaskBinding) => Promise<void>, partDigests?: string[]) {
    return this.exclusive(target, async () => {
      const binding = await this.load(target);
      if (!binding || binding.sessionId !== sessionId || !binding.assistantManaged || !safeId.test(requestId) ||
          (binding.lastRequestId !== requestId && binding.pending?.requestId !== requestId) ||
          binding.assistantOutput?.requestId === requestId) throw Error('工作台执行会话已变化。');
      if (!/^(?![. ])[^<>:"/\\|?*\x00-\x1f\x7f]+\.docx$/iu.test(filename) || !bytes.length || bytes.length > 32 * 1024 * 1024)
        throw Error('Word 草稿的文件名或大小无效。');
      const versions = binding.assistantWordDraftVersions?.filter(receipt => receipt.requestId === requestId) ?? [];
      if (!versions.length && binding.assistantWordDraft?.requestId === requestId) versions.push(binding.assistantWordDraft);
      if (versions.length >= assistantWordReviewMaxRequests) throw Error('Word 草稿已达到版本保存上限。');
      await reauthorize(binding);
      const folder = `drafts-${requestId}`;
      await mkdir(await this.filePath(binding, folder, true)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
      const revision = path.join(folder, randomUUID());
      await mkdir(await this.filePath(binding, revision, true));
      const name = path.join(revision, filename);
      const destination = await this.filePath(binding, name, true);
      const receipt = { requestId, name, filename, sha256: createHash('sha256').update(bytes).digest('hex'), draft, layout, version: versions.length + 1, partDigests };
      await this.valid();
      await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
      try {
        binding.assistantWordDraft = receipt;
        binding.assistantWordDraftVersions = [...versions, receipt];
        await this.save(binding, () => reauthorize(binding));
        return { file: destination, receipt };
      } catch (error) {
        await unlink(destination).catch(() => {});
        throw error;
      }
    });
  }
  async updateAssistantWordReviewRun(target: TaskTarget, sessionId: string, requestId: string,
    change: { costUnits?: number; stop?: AssistantWordReviewRun['stop']; message?: string },
    reauthorize: () => Promise<void>) {
    return this.exclusive(target, async () => {
      const binding = await this.load(target);
      if (!binding?.assistantManaged || binding.sessionId !== sessionId || !safeId.test(requestId) ||
          (binding.pending?.requestId ?? binding.lastRequestId) !== requestId || binding.assistantOutput?.requestId === requestId)
        throw Error('工作台执行会话已变化。');
      const now = Date.now();
      const stored = binding.assistantWordReviewRun?.requestId === requestId ? binding.assistantWordReviewRun : undefined;
      const prior = stored ?? { requestId, startedAt: now, costUnits: 0 };
      const costUnits = change.costUnits ?? 0;
      const stop = assistantWordReviewRunStop(prior, now, costUnits) ?? change.stop;
      if (stored && (prior.stop || (!stop && !costUnits))) return prior;
      binding.assistantWordReviewRun = { ...prior,
        ...(stop ? { stop, ...(change.stop === stop && change.message ? { message: change.message } : {}) }
          : { costUnits: prior.costUnits + costUnits }) };
      await this.save(binding, reauthorize);
      return binding.assistantWordReviewRun;
    });
  }
  async recordAssistantWordReview(target: TaskTarget, sessionId: string, requestId: string, entry: AssistantWordReviewRecord,
    reauthorize: (binding: TaskBinding) => Promise<void>) {
    await this.exclusive(target, async () => {
      const binding = await this.load(target);
      if (!binding || binding.sessionId !== sessionId || !binding.assistantManaged ||
          (binding.lastRequestId !== requestId && binding.pending?.requestId !== requestId)) throw Error('工作台执行会话已变化。');
      if (!entry.renderedSha256 || (entry.draftVersion !== undefined && entry.draftVersion !== binding.assistantWordDraft?.version) ||
          !await this.assistantWordDraftPath(binding, requestId, entry.draft, entry.renderedSha256))
        throw Error('审稿对应的 Word 草稿版本已变化。');
      await reauthorize(binding);
      const previous = binding.assistantWordReview?.requestId === requestId
        ? binding.assistantWordReview.entries.filter(item => item.renderedSha256) : [];
      const review = { requestId, entries: [...previous, entry] };
      if (review.entries.length > assistantWordReviewMaxRequests || Buffer.byteLength(JSON.stringify(review)) > assistantWordReviewMaxAuditBytes)
        throw Error('全文审稿记录超过本轮保存上限。');
      binding.assistantWordReview = review;
      await this.save(binding, () => reauthorize(binding));
    });
  }
  async recordAssistantOutput(target: TaskTarget, sessionId: string, requestId: string, name: string, bytes: Buffer,
    reauthorize: (binding: TaskBinding) => Promise<void>, separateDirectory = false, reviewedDraft?: string,
    verifySaved?: (file: string, sha256: string) => Promise<{ checked: string[]; unchecked: string[] }>) {
    return this.exclusive(target, async () => {
      const b = await this.load(target);
      if (!b || b.sessionId !== sessionId || !b.assistantManaged ||
        (b.lastRequestId !== requestId && b.pending?.requestId !== requestId)) throw Error('工作台执行会话已变化。');
      await reauthorize(b);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (reviewedDraft || b.assistantWordDraft?.requestId === requestId) {
        const review = b.assistantWordReview?.entries.at(-1);
        if (b.assistantWordReview?.requestId !== requestId || review?.result !== 'pass' || review.draft !== reviewedDraft ||
            review.renderedSha256 !== sha256)
          throw Error('最终文档需使用通过全文审稿的 Word 文件。');
        const draft = await this.assistantWordDraftPath(b, requestId, reviewedDraft, sha256);
        const changed = '通过审稿的 Word 草稿已变化或无法读取。';
        if (!draft) throw Error(changed);
        const handle = await open(draft.file, 'r').catch(() => { throw Error(changed); });
        try {
          const before = await handle.stat();
          if (!before.isFile() || before.nlink !== 1 || before.size !== bytes.length) throw Error(changed);
          const hash = createHash('sha256');
          for await (const chunk of handle.createReadStream({ start: 0, end: bytes.length, autoClose: false })) hash.update(chunk);
          if (hash.digest('hex') !== sha256) throw Error(changed);
        } finally { await handle.close(); }
      }
      const localName = separateDirectory ? path.join(`output-${requestId}`, name) : name;
      if (b.assistantOutput?.requestId === requestId) {
        if (b.assistantOutput.name === localName && b.assistantOutput.sha256 === sha256) return;
        throw Error('本轮成果已保存。');
      }
      if (separateDirectory) {
        const directory = await this.filePath(b, path.dirname(localName), true);
        await mkdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
      }
      const destination = await this.filePath(b, localName, true);
      await this.valid();
      await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
      try {
        const checks = await verifySaved?.(destination, sha256);
        b.assistantOutput = { requestId, name: localName, sha256, ...(reviewedDraft ? { reviewedDraft } : {}), ...(checks ? { checks } : {}) };
        await this.save(b, () => reauthorize(b));
      } catch (error) {
        await unlink(destination).catch(() => {});
        throw error;
      }
    });
  }
  async prompt(context: TaskContext, text: string, requestId: string, inputs?: WorkInputs,
    beforeDispatch?: (binding: TaskBinding) => Promise<void>,
    confirmation?: { fingerprint: string; verify: (binding: TaskBinding) => Promise<void>; scoped?: boolean }) {
    if (
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 16000 ||
      !safeId.test(requestId)
    )
      throw Error("请输入不超过 16000 字的任务要求。");
    return this.exclusive(context, async () => {
      const b = await this.load(context);
      if (!b) throw Error("请先打开任务工作区。");
      if(b.executionWorkspace&&!confirmation?.scoped)throw Error("请在任务中确认新的执行授权。");
      if (b.pending && b.pending.requestId !== requestId)
        throw Error("上一条请求结果尚待核对，请先重试原请求。");
      if (b.lastRequestId === requestId) return;
      if (b.pending?.approval && b.pending.userText !== text)
        throw Error("原请求内容已变化，请按原内容核对。");
      if (b.pending?.approval && (context.version !== b.pending.approval.version ||
          confirmation?.fingerprint !== b.pending.approval.fingerprint))
        throw Error("原请求的授权版本已变化，请先核对原运行。");
      if (b.pending && inputs && b.contextFingerprint!==inputs.fingerprint)throw Error('原请求的规则或记忆已变化，请核对原会话结果并结束待确认请求后继续。');
      if(inputs && !b.pending){
        if(b.contextFingerprint && b.contextFingerprint!==inputs.fingerprint){
          b.contextFingerprint=inputs.fingerprint;
          await this.rotate(b,context);
        }
        b.contextFingerprint=inputs.fingerprint;
      }
      await this.ensureSession(b,context);
      const materialGuide = '本机工作文件夹是主要材料来源。先列出目录并按需读取用户指定文件；资料清单和记忆不是文件正文。共享资料是选定版本的本地副本，保留出处；生成成果留在本机，由用户选择提交或归档，不自行上传或声明已验收。';
      const workspaceSources = beforeDispatch || confirmation?.scoped ? [] : [
        ...b.sources.map(s=>({id:s.id,version:s.version,kind:'source' as const,title:s.filename,content:JSON.stringify(s)})),
        ...(b.localMaterials||[]).map(s=>({id:s.sha256,version:1,kind:'source' as const,title:s.filename,content:JSON.stringify({...s,origin:'local',note:'仅本机素材，sha256为选入时校验；读取当前内容后再作结论。'})})),
      ];
      const scopedGuide=confirmation?.scoped
        ? ["本轮目标和验收要求：",context.goal,"授权输入："+JSON.stringify(b.executionWorkspace?.inputs??[]),
          "只读取本轮执行工作目录和上面列出的输入，只在本轮执行目录保存工作稿。成果由责任人确认提交。",
          "按目标自主拆解、核对输入和验证成果。用本机执行步骤记录进展；涉及真人承接、共享材料或调整权限时请求负责人决定。",
          ...(context.executionMode==='assisted'&&!context.executionContinuation?["先拟定可核对的步骤，按下方协议请负责人确认后再执行。"]:[]),
          ...(context.executionMode==='multi_agent'?["使用已启用的工作台团队工具，把独立步骤分配给本轮子智能体并核对回执，汇总结果时保留每步依据。"]:[]),
          "遇到影响下一步且必须由人决定的问题时，先保存已完成步骤和现有文件。用一条最终回复结束当前步骤，回复必须为 <acceptcat-question>{\"question\":\"请用户回答的问题\",\"progress\":\"已完成的步骤、已有文件和待续步骤\"}</acceptcat-question>。收到回答后从该进度继续，不重复已经完成的步骤。",
          "本轮操作："+text].join("\n")
        : text;
      const packed=inputs&&(beforeDispatch || confirmation?.scoped ? packAssistantWorkbenchContext(scopedGuide,inputs)
        : packWorkContext(text,inputs,{id:context.taskId,version:context.version,kind:'task',title:context.title,content:context.goal+'\n'+materialGuide},
          b.handoffs?.at(-1), workspaceSources));
      const legacyMessage = `任务：${context.title}\n任务 ID：${
        context.taskId
      }（版本 ${context.version}）\n目标：${
        context.goal
      }\n${materialGuide}\n本机素材：${JSON.stringify(b.localMaterials||[])}\n本任务资料清单：${JSON.stringify(b.sources)}\n\n本次要求：\n${text}`;
      const message=packed?.content??(beforeDispatch ? text : legacyMessage);
      if(packed&&!b.pending)b.contextReceipt=packed.receipt;
      if (!b.pending) {
        b.agentId = context.agentId;
        b.pending = { requestId, text: message, userText:text,
          ...(confirmation && { approval: { version: context.version, fingerprint: confirmation.fingerprint } }) };
        await this.save(b);
      }
      await this.valid();
      if (confirmation&&!confirmation.scoped) await confirmation.verify(b);
      if (beforeDispatch) await beforeDispatch(b);
      if (context.modelSelection) {
        const {selected}=await this.rpc("session/selectModel",{sessionId:b.sessionId,...context.modelSelection});
        if(selected?.provider!==context.modelSelection.provider||selected?.model!==context.modelSelection.model)
          throw Error("工作台未应用确认的模型，请检查可用配置。");
      }
      if (context.executionMode==='multi_agent'&&!context.executionContinuation) {
        await this.rpc("agentTeams/setEnabled",{agentId:b.sessionId,enabled:true});
      }
      if (confirmation?.scoped) await confirmation.verify(b);
      await this.rpc("session/prompt", {
        sessionId: b.sessionId,
        requestId,
        mode: "queue",
        content: [{ type: "text", text: b.pending.text }],
      });
      b.lastRequestId = requestId;
      delete b.pending;
      await this.save(b);
    });
  }
  async note(target: TaskTarget, note: string) {
    if (typeof note !== "string" || note.length > 4000)
      throw Error("进度备注最多 4000 字。");
    return this.exclusive(target, async () => {
      const b = await this.load(target);
      if (!b) throw Error("请先打开任务。");
      b.note = note;
      await this.save(b);
    });
  }
  /** Ephemeral native context. Only a receipt and exact source refs persist;
   * private text is never written to the user's working directory. */
  async nativeContext(context: TaskContext, inputs: WorkInputs) {
      const b = await this.load(context);
      if (!b) throw Error('请先打开任务工作区。');
      return packWorkContext('', inputs, { id:context.taskId, version:context.version, kind:'task', title:context.title,
        content:context.goal+'\n资料路径只是参考；当前工作文件与修订由科研插件的已选文件状态决定，不能用资料清单覆盖该选择。成果由本人核对后提交，任务完成以实际验收记录为准。' }, b.handoffs?.at(-1), [
        ...b.sources.map(s=>({id:s.id,version:s.version,kind:'source' as const,title:s.filename,content:JSON.stringify({...s,path:path.join(b.directory,s.localName)})})),
        ...(b.localMaterials||[]).map(s=>({id:s.sha256,version:1,kind:'source' as const,title:s.filename,content:JSON.stringify({...s,path:path.join(b.directory,s.localName),origin:'local',note:'校验值对应选入版本，读取当前文件后再作结论。'})})),
      ]);
  }
  async attachContext(context: TaskContext, inputs: WorkInputs, discussionRefs: TaskDiscussionRef[]) {
    return this.exclusive(context, async () => {
      const b = await this.load(context);
      if (!b) throw Error('请先打开任务工作区。');
      const packed = await this.nativeContext(context,inputs);
      b.contextAttachment = {...packed.receipt,path:'session:'+b.sessionId};
      b.discussionRefs=discussionRefs;
      await this.save(b);
      return this.status(context);
    });
  }
  async invalidateContext(target: TaskTarget) {
    return this.exclusive(target, async()=>{
      const b=await this.load(target);if(!b?.contextAttachment)return;
      delete b.contextAttachment;await this.save(b);
    });
  }
  async verifyNativeFeedback(target:TaskTarget,value:{sessionId:string;seq:number;messageId:string;text:string}) {
    const b=await this.load(target);
    if(!b||b.sessionId!==value.sessionId||!Number.isSafeInteger(value.seq)||value.seq<0||typeof value.messageId!=='string'||!safeId.test(value.messageId)||typeof value.text!=='string')throw Error('习惯反馈来源无效。');
    const { events } = await this.historyPage(b.sessionId, value.seq, 10);
    const event = events.find(event => event.seq === value.seq);
    const text=(event?.data?.content||[]).filter((p:any)=>p.type==='text').map((p:any)=>p.text).join('\n');
    if(event?.type!=='user/message'||!['user','user-rpc'].includes(event.data.source?.kind)||event.data.id!==value.messageId||text!==value.text)throw Error('习惯反馈与原始会话不一致。');
  }
  async recordTeamMaterials(target:TaskTarget,receipt:NonNullable<TaskBinding['teamMaterialReceipts']>[number]){
    return this.exclusive(target,async()=>{
      const b=await this.load(target);if(!b)throw Error('请先打开任务工作区。');
      const prior=b.teamMaterialReceipts||[];
      b.teamMaterialReceipts=[...prior.filter(r=>r.repository!==receipt.repository||r.revision!==receipt.revision||JSON.stringify(r.entries)!==JSON.stringify(receipt.entries)),receipt].slice(-20);
      await this.save(b);
    });
  }
  async importSource(
    target: TaskTarget,
    source: Omit<TaskSource, "localName">,
    bytes: Buffer
  ) {
    return this.exclusive(target, async () => {
      const b = await this.load(target);
      if (!b) throw Error("请先打开任务。");
      if (
        b.sources.length >= 95 &&
        !b.sources.some(
          (s) =>
            s.kind === source.kind &&
            s.id === source.id &&
            s.version === source.version
        )
      )
        throw Error("每个任务最多选入 95 个资料版本。");
      if (
        bytes.length < 1 ||
        bytes.length > 10485760 ||
        createHash("sha256").update(bytes).digest("hex") !== source.sha256
      )
        throw Error("资料大小或校验不符。");
      if (!safeId.test(source.id)) throw Error("资料标识无效。");
      const imported = b.sources.find(s => s.kind === source.kind && s.id === source.id && s.version === source.version);
      const duplicate = source.kind === 'chat' ? imported?.localName : await this.sameMaterial(b, source.sha256);
      const fallbackName = `source-${source.kind}-${source.id}-v${source.version}${path
        .extname(source.filename)
        .replace(/[^.a-zA-Z0-9]/g, "")
        .slice(0, 12)}`;
      let localName = duplicate || fallbackName;
      if (source.kind === 'chat' && !imported) {
        WorkspaceSetupChatOriginal.parse({ messageId: source.id, filename: source.filename, byteLength: bytes.length, sha256: source.sha256 });
        // Keep the supplied basename when it does not collide with task files.
        // Retried writes may reuse the already-copied content at the same name.
        const entries = await readdir(await realpath(b.directory), { withFileTypes: true });
        const existing = entries.find(entry => entry.name.toLowerCase() === source.filename.toLowerCase());
        if (!existing) localName = source.filename;
        else if (existing.isFile()) {
          const prior = await hashLocalFile(await this.filePath(b, existing.name));
          if (prior.sha256 === source.sha256) localName = existing.name;
        }
      }
      const file = await this.filePath(b, localName, true);
      await this.valid();
      await writeFile(file, bytes, { flag: "wx" }).catch(async (error) => {
        if (
          error.code !== "EEXIST" ||
          createHash("sha256")
            .update(await readFile(file))
            .digest("hex") !== source.sha256
        )
          throw error;
      });
      if (
        !b.sources.some(
          (s) =>
            s.kind === source.kind &&
            s.id === source.id &&
            s.version === source.version
        )
      )
        b.sources.push({ ...source, localName });
      await this.save(b);
      return { ...source, localName };
    });
  }
  /** File paths only arrive here from the native picker, never from renderer input. */
  async importLocal(target: TaskTarget, selectedFiles: string[]) {
    return this.exclusive(target, async () => {
      const b = await this.load(target);
      if (!b) throw Error('请先选择本机工作文件夹。');
      if (!selectedFiles.length || selectedFiles.length > 20) throw Error('每次最多添加 20 个本地文件。');
      if ((b.localMaterials?.length || 0) + selectedFiles.length > 100) throw Error('最多记录 100 个补充素材；更多材料请直接使用工作文件夹。');
      for (const selected of selectedFiles) {
        const info = await lstat(selected);
        if (!info.isFile() || info.isSymbolicLink() || info.size < 1)
          throw Error('补充素材须为非空普通文件，不支持链接。');
        const {sha256,size} = await hashLocalFile(selected);
        if (size !== info.size) throw Error('素材正在变化，请保存后重新选择。');
        const filename = path.basename(selected);
        // The working directory may already contain this exact file; no upload or second copy is needed.
        const relative = path.relative(b.directory, await realpath(selected));
        let localName: string | undefined;
        if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
          await this.filePath(b, relative);
          localName = relative;
        }
        localName ||= await this.sameMaterial(b, sha256);
        localName ||= `local-${sha256.slice(0, 16)}-${filename.replace(/[^\p{L}\p{N}._ -]/gu, '_').slice(-120)}`;
        const destination = await this.filePath(b, localName, true);
        await this.valid();
        try { const copied=await copyLocalMaterial(selected,destination); if(copied.sha256!==sha256)throw Error('素材已变化，请保存后重新选择。'); }
        catch(e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || (await hashLocalFile(destination)).sha256 !== sha256) throw e; }
        b.localMaterials ||= [];
        if (!b.localMaterials.some(s => s.localName === localName && s.sha256 === sha256))
          b.localMaterials.push({ filename, localName, sha256, size });
        await this.save(b);
      }
      return b.localMaterials;
    });
  }
  /** Snapshot explicitly dropped or picked files as outputs, separate from input materials. */
  async prepareDelivery(context: TaskContext) {
    return this.exclusive(context, async () => {
      const binding = await this.load(context) ?? await this.reserveBinding(context, { submissionOnly: true });
      if (binding.submissionOnly && binding.assistantDelegation)
        await this.rpc("workspace/create", { path: await this.assistantDayPath(binding.assistantDelegation.date) });
      return binding;
    });
  }
  async stageDelivery(context: TaskContext, selectedFiles: string[]) {
    if (!Array.isArray(selectedFiles) || !selectedFiles.length || selectedFiles.length > 5)
      throw Error("每次请选择 1 至 5 个文件。");
    return this.exclusive(context, async () => {
      const selected: { file: string; sha256: string }[] = [];
      for (const file of selectedFiles) {
        if (typeof file !== "string" || !path.isAbsolute(file)) throw Error("请选择本机文件。");
        const info = await lstat(file);
        if (!info.isFile() || info.isSymbolicLink() || !info.size || info.size > 512 * 1048576) throw Error("请选择非空普通文件，单份最大 512 MiB。");
        selected.push({ file, ...(await hashLocalFile(file)) });
      }
      let b = await this.load(context);
      if (b?.delivery?.status === "pending") throw Error("请先重试并核对上次提交。");
      if (b?.pending || (b && !b.submissionOnly && (await this.status(context))?.phase === "running")) throw Error("请等本轮结束后再提交文件。");
      b ??= await this.reserveBinding(context, { submissionOnly: true });
      const names: string[] = [];
      for (const item of selected) {
        const folder = "delivery-" + item.sha256;
        await mkdir(await this.filePath(b, folder, true), { recursive: false }).catch(error => { if (error.code !== "EEXIST") throw error; });
        const name = path.join(folder, path.basename(item.file));
        const destination = await this.filePath(b, name, true);
        try {
          const copied = await copyLocalMaterial(item.file, destination);
          if (copied.sha256 !== item.sha256) throw Error("文件正在变化，请保存后重新选择。");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST" || (await hashLocalFile(destination)).sha256 !== item.sha256) throw error;
        }
        const relative=path.relative(await realpath(b.directory),await realpath(item.file));
        const source=executionRequestForPath(relative);
        if(source){
          b.executionDeliverySources??={};
          b.executionDeliverySources[name]=source;
        }
        names.push(name);
      }
      if(b.executionDeliverySources)await this.save(b);
      return [...new Set(names)];
    });
  }
  private async sameMaterial(b: TaskBinding, sha256: string) {
    // Only selected material receipts are deduplicated; unrelated working files are not scanned or uploaded.
    for (const s of [...b.sources, ...(b.localMaterials || [])].filter(s => s.sha256 === sha256)) {
      try {
        const file = await this.filePath(b, s.localName), info = await lstat(file);
        if (info.isFile() && (await hashLocalFile(file)).sha256 === sha256) return s.localName;
      } catch { /* Missing or modified copies are not reused. */ }
    }
  }
  async archive(target: TaskTarget, selection: ArchiveSelection,
    checkCollection: () => Promise<void>, post: (url: string, body: unknown, key: string) => Promise<any>, rebase = false, expectedHashes?: Record<string, string>) {
    return this.exclusive(target, async () => {
      const b = await this.load(target);
      if (!b) throw Error('请先打开任务工作区。');
      return archiveTaskFiles({ root: this.root, taskKey: taskKey(target), taskId: target.taskId,
        selection, current: b.archive, rebase, expectedHashes, read: name => this.readOutput(target, name), valid: this.valid,
        sourcePath:name=>this.filePath(b,name), checkCollection, post, save: async receipt => { b.archive = receipt; await this.save(b); } });
    });
  }
  async importOriginal(target:TaskTarget,source:Omit<TaskSource,'localName'>,temporary:string) {
    return this.exclusive(target,async()=>{
      const b=await this.load(target);if(!b)throw Error('请先打开任务。');
      if(!safeId.test(source.id)||b.sources.length>=95)throw Error('资料标识或数量超出范围。');
      const hash=await hashLocalFile(temporary);
      if(hash.sha256!==source.sha256)throw Error('资料校验不符，未选入。');
      const localName=await this.sameMaterial(b,source.sha256)||`source-${source.kind}-${source.id}-v${source.version}${path.extname(source.filename).replace(/[^.a-zA-Z0-9]/g,'').slice(0,12)}`;
      const destination=await this.filePath(b,localName,true);await this.valid();
      try{await copyLocalMaterial(temporary,destination)}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST'||(await hashLocalFile(destination)).sha256!==source.sha256)throw error}
      if(!b.sources.some(s=>s.kind===source.kind&&s.id===source.id&&s.version===source.version))b.sources.push({...source,localName});
      await this.save(b);return {...source,localName};
    });
  }
  async stageMethod(target:TaskTarget,name:string,version:string,files:{path:string;text:string}[]) {
    if(!safeId.test(name)||!/^[a-f0-9]{64}$/.test(version)||files.length>300||files.reduce((n,f)=>n+Buffer.byteLength(f.text,'utf8'),0)>900000)throw Error('方法资料超出范围。');
    return this.exclusive(target,async()=>{
      const b=await this.load(target);if(!b)throw Error('请先打开任务。');
      const relative=`.acceptcat-methods/${name}-${version.slice(0,16)}`;
      for(const file of files){
        if(!file.path||file.path.includes('\\')||file.path.split('/').some(p=>!p||p==='.'||p==='..'||p.includes(':')))throw Error('方法资料路径无效。');
        const parts=(relative+'/'+file.path).split('/');
        for(let i=1;i<parts.length;i++)await mkdir(await this.filePath(b,parts.slice(0,i).join('/'),true)).catch(e=>{if(e.code!=='EEXIST')throw e;});
        const destination=await this.filePath(b,relative+'/'+file.path,true);
        await this.valid();
        await writeFile(destination,file.text,{flag:'wx'}).catch(async e=>{if(e.code!=='EEXIST'||await readFile(destination,'utf8')!==file.text)throw Error('本地方法副本已改变，请核对后移走该副本再重试。');});
      }
      return relative;
    });
  }
  async filePath(b: TaskBinding, name: string, create = false) {
    if (
      !name ||
      name.includes("\0") ||
      path.isAbsolute(name) ||
      name.split(/[\\/]/).some((p) => p === ".." || p === "" || p.includes(":"))
    )
      throw Error("文件路径无效。");
    const root = await realpath(b.directory),
      candidate = path.resolve(root, name),
      relative = path.relative(root, candidate);
    if (relative.startsWith("..") || path.isAbsolute(relative))
      throw Error("文件不在任务目录中。");
    let current = root;
    for (const part of relative.split(path.sep)) {
      current = path.join(current, part);
      try {
        if ((await lstat(current)).isSymbolicLink())
          throw Error("不读取链接指向的文件。");
      } catch (e) {
        if (
          !create ||
          current !== candidate ||
          (e as NodeJS.ErrnoException).code !== "ENOENT"
        )
          throw e;
      }
    }
    return candidate;
  }
  async readOutput(target: TaskTarget, name: string) {
    const b = await this.load(target);
    if (!b) throw Error("请先打开任务。");
    const file = await this.filePath(b, name),
      info = await lstat(file);
    if (!info.isFile() || info.size < 1 || info.size > 10485760)
      throw Error("成果文件须为 1 字节至 10 MiB。");
    const bytes = await readFile(file);
    await this.valid();
    if (bytes.length > 10485760) throw Error("成果文件超过 10 MiB。");
    return bytes;
  }
  async workbenchDocumentPath(binding: TaskBinding, name: string) {
    if (typeof name !== "string" || name.split(/[\\/]/).some(part => part.startsWith(".")))
      throw Error("请选择任务文件区中可见的文件。");
    const file = await this.filePath(binding, name);
    const stat = await lstat(file);
    if (!stat.isFile()) throw Error("请选择普通任务文件。");
    return { file, stat };
  }
  private async readDocumentBytes(binding: TaskBinding, name: string) {
    if (typeof name !== "string" || !textDocument.test(name)) throw Error("此文件请在本机应用中打开。");
    const { file, stat } = await this.workbenchDocumentPath(binding, name);
    if (stat.size > documentLimit) throw Error("超过 512 KiB，请在本机应用中打开。");
    const bytes = await readFile(file);
    if (bytes.length > documentLimit || bytes.includes(0)) throw Error("此文件无法在工作台编辑。");
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw Error("此文件不是 UTF-8，请在本机应用中打开。");
    }
    const relative = path.relative(binding.directory, file).toLowerCase();
    const editable = !stagedDocument.test(relative) &&
      ![...binding.sources, ...(binding.localMaterials || [])].some(source =>
        path.normalize(source.localName).toLowerCase() === relative,
      );
    await this.valid();
    return { file, stat, bytes, document: {
      text: text.replace(/\r\n?/g, "\n"),
      digest: createHash("sha256").update(bytes).digest("hex"), editable,
    } };
  }
  async readDocument(target: TaskTarget, name: string): Promise<TaskDocument> {
    const binding = await this.load(target);
    if (!binding) throw Error("请先打开任务工作区。");
    return (await this.readDocumentBytes(binding, name)).document;
  }
  async saveDocument(target: TaskTarget, name: string, text: string, digest: string): Promise<TaskDocument> {
    if (typeof text !== "string" || text.includes("\0") || Buffer.byteLength(text) > documentLimit)
      throw Error("工作台可保存 512 KiB 以内的 UTF-8 文本。");
    return this.exclusive(target, async () => {
      const state = await this.status(target);
      if (!state) throw Error("请先打开任务工作区。");
      if (state.phase === "running" || state.binding.pending || state.binding.delivery?.status === "pending")
        throw Error("请等本轮结束或核对待处理回执后再保存。");
      const current = await this.readDocumentBytes(state.binding, name);
      if (!current.document.editable) throw Error("来源和已暂存的交付文件只能查看，请新建工作副本后修改。");
      if (current.document.digest !== digest) throw Error("文件已在别处修改。请保留编辑内容，刷新文件后再合并。");
      if (current.document.text === text) return current.document;
      const original = current.bytes.toString("utf8");
      const eol = /\r\n|\r|\n/.exec(original)?.[0] || "\n";
      const bytes = Buffer.from((original.startsWith("\uFEFF") ? "\uFEFF" : "") + text.replace(/\r\n?|\n/g, eol));
      if (bytes.length > documentLimit) throw Error("工作台可保存 512 KiB 以内的 UTF-8 文本。");
      const temporary = path.join(path.dirname(current.file), `.acceptcat-edit-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, bytes, { mode: current.stat.mode, flag: "wx" });
        if ((await this.readDocumentBytes(state.binding, name)).document.digest !== digest)
          throw Error("文件已在别处修改。请保留编辑内容，刷新文件后再合并。");
        await rename(temporary, current.file);
      } finally {
        await unlink(temporary).catch(() => {});
      }
      return { text: text.replace(/\r\n?/g, "\n"), digest: createHash("sha256").update(bytes).digest("hex"), editable: true };
    });
  }
  async restoreRevision(target: TaskTarget, source: { id: string; version: number; filename: string; sha256: string }, download: () => Promise<string>) {
    return this.exclusive(target, async () => {
      const state = await this.status(target), binding = state?.binding;
      if (!binding) throw Error("请先打开任务工作区。");
      if (state.phase === "running" || binding.pending || binding.delivery?.status === "pending")
        throw Error("请等本轮结束或核对待处理回执后再取回上一版。");
      const folder = `revision-${source.id}-v${source.version}`;
      const name = path.join(folder, path.basename(source.filename));
      await mkdir(await this.filePath(binding, folder, true)).catch(error => {
        if (error.code !== "EEXIST") throw error;
      });
      const destination = await this.filePath(binding, name, true);
      try {
        if ((await lstat(destination)).isFile()) return name;
        throw Error("工作副本路径已被占用。");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const temporary = await download();
      await this.valid();
      const copied = await copyLocalMaterial(temporary, destination, 512 * 1048576);
      if (copied.sha256 !== source.sha256) {
        await unlink(destination).catch(() => {});
        throw Error("上一版文件校验失败，请重试。");
      }
      return name;
    });
  }
  async copyWorkingDocument(target: TaskTarget, selected: string, revision?: {
    token: string;
    sha256: string;
    baseline?: { name: string; sha256: string };
    verify: () => Promise<void>;
  }) {
    return this.exclusive(target, async () => {
      const state = await this.status(target);
      if (!state) throw Error("请先打开任务工作区。");
      if (state.phase === "running" || state.binding.pending || state.binding.delivery?.status === "pending")
        throw Error("请等本轮结束或核对待处理回执后再添加文件。");
      const filename = path.basename(selected);
      const info = await lstat(selected);
      if (!info.isFile() || info.isSymbolicLink() || filename.startsWith(".") || info.size > 512 * 1048576)
        throw Error("请选择普通文件，单份最大 512 MiB。");
      const folder = `work-${revision?.token ?? randomUUID()}`;
      const name = path.join(folder, filename);
      const directory = await this.filePath(state.binding, folder, true);
      if (revision) {
        const copies = state.binding.externalRevisionCopies ??= [];
        const key = revision.baseline && createHash("sha256").update(revision.baseline.name).digest("hex");
        const existing = copies.find(copy => copy.name === name && copy.sha256 === revision.sha256);
        if (existing) {
          if (existing.baseline?.key !== key || existing.baseline?.sha256 !== revision.baseline?.sha256)
            throw Error("这份外部稿已有本机工作副本，请核对已确认的基线。");
          return name;
        }
        await revision.verify();
        await mkdir(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
        const destination = await this.filePath(state.binding, name, true);
        let created = false;
        try {
          const copied = await copyLocalMaterial(selected, destination, 512 * 1048576).then(result => {
            created = true;
            return result;
          }).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
            return hashLocalFile(destination);
          });
          if (copied.sha256 !== revision.sha256) throw Error("外部稿在核对后已变化，请重新选择。");
          copies.push({ name, sourceName: filename, sha256: copied.sha256, copiedAt: new Date().toISOString(),
            baseline: revision.baseline && key ? { key, sha256: revision.baseline.sha256 } : undefined });
          await this.save(state.binding, revision.verify);
          return name;
        } catch (error) {
          if (created) await unlink(destination).catch(() => {});
          throw error;
        }
      }
      await this.valid();
      await mkdir(directory);
      await copyLocalMaterial(selected, await this.filePath(state.binding, name, true), 512 * 1048576);
      return name;
    });
  }
  async copyFromFreeWorkspace(target:TaskTarget,files:({filename:string;sha256:string}&({path:string}|{text:string}))[],transferId:string,verify:()=>Promise<void>){
    return this.exclusive(target,async()=>{
      const state=await this.status(target);
      if(!state||state.phase==="running"||state.binding.pending||state.binding.delivery?.status==="pending")
        throw Error("请在本轮执行和提交结束后复制工作文件。");
      const b=state.binding;
      const copies=b.freeWorkspaceCopies??=[];
      const initialCount = copies.length;
      const createdPaths: string[] = [];
      const batch: FreeWorkspaceCopy[] = [];
      try {
        for (const [index, item] of files.entries()) {
          const relative = `work-${transferId}-${index + 1}`;
          const name = path.join(relative, item.filename);
          const recorded = copies.find(copy => copy.name === name && copy.sha256 === item.sha256);
          if (recorded) { batch.push(recorded); continue; }
          await verify();
          await mkdir(await this.filePath(b, relative, true)).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "EEXIST") throw error;
          });
          const destination = await this.filePath(b, name, true);
          let copied;
          try {
            if ("path" in item) copied = await copyLocalMaterial(item.path, destination, 512 * 1048576);
            else {
              await writeFile(destination, item.text, { flag: "wx", mode: 0o600 });
              copied = { sha256: createHash("sha256").update(item.text).digest("hex") };
            }
            createdPaths.push(destination);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            copied = await hashLocalFile(destination);
          }
          if (copied.sha256 !== item.sha256) throw Error("原文件在预览后已变化，请重新选择。");
          const receipt: FreeWorkspaceCopy = {
            name, sourceName: item.filename, sha256: item.sha256, copiedAt: new Date().toISOString(),
            origin: "path" in item ? "file" : "excerpt",
          };
          copies.push(receipt);
          batch.push(receipt);
        }
        if (copies.length !== initialCount) await this.save(b, verify);
        return batch;
      } catch (error) {
        await Promise.all(createdPaths.map(file => unlink(file).catch(() => {})));
        throw error;
      }
    });
  }
  async syncWorkingFiles(target:TaskTarget,transport:WorkingFileTransport,verify:()=>Promise<void>,selected?:string){
    return this.exclusive(target,async()=>{
      const b=await this.load(target);
      if(!b)throw Error("请先打开任务工作区。");
      if(b.pending||b.delivery?.status==="pending"||(!b.submissionOnly&&(await this.status(target))?.phase==="running"))
        throw Error("请在本轮执行和提交结束后同步工作文件。");
      const normalize=(name:string)=>name.replace(/\\/g,"/").normalize("NFC").toLowerCase();
      const inputs=new Set([...b.sources,...(b.localMaterials??[])].map(source=>normalize(source.localName)));
      if(selected&&inputs.has(normalize(selected)))throw Error("固定来源版本不能作为协作工作稿同步。");
      const visible={
        ...transport,
        list:async()=>{const value=await transport.list();return {...value,files:value.files.filter(file=>!inputs.has(normalize(file.name)))};},
      };
      const anchors=(b.synchronizedFiles??[]).filter(file=>!inputs.has(normalize(file.localName))&&!inputs.has(normalize(file.name)));
      const result=await synchronizeWorkingFiles(visible,{
        resolve:(name,create)=>this.filePath(b,name,create),
        authorize:verify,
      },anchors,selected);
      b.synchronizedFiles=result.files;
      await this.save(b,verify);
      return result;
    });
  }
  /** Persist exact write intents before dispatch. Lost responses reuse the same server dedup keys and bytes. */
  async deliver(
    context: TaskContext,
    summary: string,
    names: string[],
    post: (url: string, body: unknown, key: string) => Promise<any>,
    maySubmit: boolean,
    workbenchRequestId?: string,
    sessionReply?: string,
    htmlReply?: string,
    replaces?: { id: string; version: number },
  ) {
    if (
      typeof summary !== "string" ||
      !summary.trim() ||
      summary.length > 8000 ||
      !Array.isArray(names) ||
      names.length > 5 ||
      new Set(names).size !== names.length
    )
      throw Error("请填写成果摘要，每次最多提交 5 个文件。");
    return this.exclusive(context, async () => {
      const b = await this.load(context);
      if (!b) throw Error("请先打开任务工作区。");
      let receipt: string;
      let delivery: any;
      if (
        b.delivery &&
        b.delivery.summary === summary &&
        JSON.stringify(b.delivery.names) === JSON.stringify(names) &&
        b.delivery.replaces?.id === replaces?.id &&
        b.delivery.replaces?.version === replaces?.version &&
        (b.delivery.status === "pending" || !maySubmit)
      ) {
        receipt = path.join(
          this.root,
          taskKey(context) + ".delivery." + b.delivery.id + ".json"
        );
        delivery = JSON.parse(await readFile(receipt, "utf8"));
        if (delivery.id !== b.delivery.id)
          throw Error("成果记录不一致，请保留记录并核对。");
        if (workbenchRequestId && delivery.workbenchRequestId !== workbenchRequestId)
          throw Error("待提交回执不属于本轮助理任务，请先核对原回执。");
        if (delivery.done) {
          b.delivery.status = "submitted";
          await this.save(b);
          await this.updateAssistantDailyRecord(b);
          return delivery.result;
        }
      } else {
        if (b.delivery?.status === "pending")
          throw Error("有一版成果尚未确认，请先重试该版本，避免重复交付。");
        if (!maySubmit) throw Error("当前任务不能提交成果。");
        if (context.kind === "personal" && names.length && (b.archive?.status !== "archived" || names.some(name => !b.archive!.files.some(file => file.name === name))))
          throw Error("请先完成文件上传，再确认提交。");
        const files = [];
        const archived = b.archive?.status === "archived" && names.every(name => b.archive!.files.some(file => file.name === name)) ? b.archive.files : [];
        for (const name of names) {
          if (archived.some(file => file.name === name)) continue;
          if (!/\.(txt|md|csv|tsv|json|pdf|png)$/i.test(name))
            throw Error("成果支持 TXT/Markdown/CSV/JSON/PDF/PNG。");
          const bytes = await this.readOutput(context, name),
            ext = path.extname(name).toLowerCase();
          files.push({
            filename: path.basename(name),
            contentBase64: bytes.toString("base64"),
            mediaType:
              ext === ".pdf"
                ? "application/pdf"
                : ext === ".png"
                ? "image/png"
                : "text/plain",
          });
        }
        delivery = {
          id: randomUUID(),
          ...(workbenchRequestId ? { workbenchRequestId, sessionId: b.sessionId } : {}),
          ...(typeof sessionReply === "string" && sessionReply ? { sessionReply: sessionReply.slice(0, 2000) } : {}),
          summary,
          ...(htmlReply ? { htmlReply } : {}),
          names,
          files,
          uploaded: [],
          version: context.version,
          ...(replaces ? { replaces } : {}),
          personalSources: archived.filter(file => names.includes(file.name)).map(file => ({ kind: "note", locator: `research-library:${file.id}:v${file.version}:${file.sha256}`, label: path.basename(file.name).slice(0, 200) })),
          sources: [...b.sources.filter(s => s.kind === 'artifact' || s.kind === 'library').map((s) => ({
            kind: s.kind === "artifact" ? "artifact" : "note",
            locator:
              s.kind === "artifact"
                ? s.id
                : `research-library:${s.id}:v${s.version}:${s.sha256}`,
            label: `${s.filename} v${s.version}`.slice(0, 200),
          })), ...archived.filter(file => names.includes(file.name)).map(file => ({
            kind: "note", locator: `research-library:${file.id}:v${file.version}:${file.sha256}`,
            label: path.basename(file.name).slice(0, 200),
          }))],
        };
        receipt = path.join(
          this.root,
          taskKey(context) + ".delivery." + delivery.id + ".json"
        );
        await writeFile(receipt, JSON.stringify(delivery), { mode: 0o600 });
        b.delivery = { id: delivery.id, summary, names, status: "pending", ...(replaces ? { replaces } : {}) };
        await this.save(b);
      }
      const persist = async () => {
        await this.valid();
        const temp = receipt + ".tmp";
        await writeFile(temp, JSON.stringify(delivery), { mode: 0o600 });
        await rename(temp, receipt);
      };
      try {
        for (let i = delivery.uploaded.length; i < delivery.files.length; i++) {
          const artifact = await post(
            "/api/v1/artifacts",
            {
              taskId: context.taskId,
              expectedVersion: delivery.version,
              ...delivery.files[i],
            },
            `${delivery.id}_file_${i}`
          );
          delivery.uploaded.push(artifact.id);
          delivery.version++;
          await persist();
        }
        const result =
          context.kind === "personal"
            ? await post(
                `/api/v1/work/tasks/${context.taskId}/result`,
                { expectedVersion: delivery.version, text: delivery.htmlReply ?? delivery.summary, ...(delivery.names.length ? { sources: (delivery.personalSources || []) } : {}),
                  ...(delivery.workbenchRequestId ? { workbenchRequestId: delivery.workbenchRequestId } : {}) },
                delivery.id
              )
            : await post(
                `/api/v1/tasks/${context.taskId}/deliverables`,
                {
                  expectedVersion: delivery.version,
                  summary: delivery.summary,
                  artifactRefs: [
                    ...new Set([
                      ...delivery.uploaded,
                      ...delivery.sources
                        .filter((s: any) => s.kind === "artifact")
                        .map((s: any) => s.locator),
                    ]),
                  ],
                  sources: delivery.sources,
                  ...(delivery.replaces ? { replaces: delivery.replaces } : {}),
                },
                delivery.id
              );
        delivery.done = true;
        delivery.result = result;
        delivery.submittedAt = new Date().toISOString();
        await persist();
        b.delivery = { id: delivery.id, summary, names, status: "submitted", ...(replaces ? { replaces } : {}) };
        await this.save(b);
        await this.updateAssistantDailyRecord(b);
        return result;
      } catch (error) {
        if (
          (error as Error & { code?: string }).code === "VERSION_CONFLICT" &&
          b.delivery
        ) {
          b.delivery.versionConflict = true;
          await this.save(b);
        }
        throw error;
      }
    });
  }
  /** Only a definite server rejection can replace a write intent; ambiguous writes keep their original keys. */
  async rebaseDelivery(context: TaskContext) {
    return this.exclusive(context, async () => {
      const b = await this.load(context);
      if (!b?.delivery?.versionConflict) throw Error("请先核对原提交结果。");
      const receipt = path.join(
        this.root,
        taskKey(context) + ".delivery." + b.delivery.id + ".json"
      );
      const d = JSON.parse(await readFile(receipt, "utf8"));
      if (d.id !== b.delivery.id || d.done)
        throw Error("提交已变化，请刷新核对。");
      d.version = context.version;
      d.id = randomUUID();
      await this.valid();
      await writeFile(
        path.join(this.root, taskKey(context) + ".delivery." + d.id + ".json"),
        JSON.stringify(d),
        { mode: 0o600 }
      );
      b.delivery = { ...b.delivery, id: d.id, versionConflict: false };
      await this.save(b);
    });
  }
  private async files(b: TaskBinding) {
    const result: { name: string; size: number }[] = [];
    const walk = async (relative: string, depth: number) => {
      if (depth > 3 || result.length >= 100) return;
      for (const entry of await readdir(path.join(b.directory, relative), {
        withFileTypes: true,
      })) {
        if (result.length >= 100) break;
        if (
          entry.name.startsWith(".") ||
          entry.name === "node_modules" ||
          entry.isSymbolicLink()
        )
          continue;
        const name = path.join(relative, entry.name);
        if (entry.isDirectory()) await walk(name, depth + 1);
        else if (entry.isFile())
          result.push({
            name,
            size: (await lstat(await this.filePath(b, name))).size,
          });
      }
    };
    await walk("", 0);
    return result;
  }
}
