import type { TaskDocument, TaskExecutionPreview, TaskTarget } from "../../../../integrations/deepseek-harness/desktop/task-workspace";
import type { WorkbenchPanelSnapshot } from "../../../../integrations/deepseek-harness/desktop/workbench-panel";
import type { AssistantWordDraftRecovery } from "../../../../integrations/deepseek-harness/desktop/assistant-word-revision";

export type LocalDshSnapshot = {
  phase: "stopped" | "starting" | "running" | "stopping" | "error";
  directory: string;
  home: string;
  version?: string;
  error?: string;
  pageReady: boolean;
  accountId?: string;
  model?: string;
  bundled?: boolean;
  workbenchPanel?: WorkbenchPanelSnapshot;
};
export type DshBounds = { x: number; y: number; width: number; height: number };
export type LocalDshBridge = {
  onWorkbenchPanel?: (listener: (panel: WorkbenchPanelSnapshot) => void) => () => void;
  runPendingAssistantWorkbenchJobs?: (memberId: string) => Promise<void>;
  taskOpenDeliverySession?: (target: TaskTarget, messageId: string) => Promise<void>;
  taskReadDocument?: (target: TaskTarget, name: string) => Promise<TaskDocument>;
  taskSaveDocument: (target: TaskTarget, name: string, text: string, digest: string) => Promise<TaskDocument>;
  taskOpenDocument: (target: TaskTarget, name: string) => Promise<void>;
  taskRestoreRevision: (target: TaskTarget, locator: string) => Promise<string>;
  taskCopyWorkingDocument: (target: TaskTarget) => Promise<string | undefined>;
  taskAttachContext: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget, chat?: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskChatContext) => Promise<import('../../../../integrations/deepseek-harness/desktop/task-workspace').DshTaskState | undefined>;
  taskAddLocal: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget) => Promise<boolean>;
  /** Copies files from the registered team originals folder into the task's work folder. */
  taskImportLibrary: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget, rels: string[]) => Promise<boolean>;
  taskImportPersonalLibrary: (target: TaskTarget, rels: string[]) => Promise<boolean>;
  taskImportTeamLibrary: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget, selection: import('./teamLibrary').TeamLibrarySelection) => Promise<{count:number;revision:string}>;
  taskImportTeamPapers?: (target: TaskTarget, selections: (import('./teamLibrary').TeamLibraryPathSelection & { repository: string })[], memberId: string) => Promise<import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskPaperReceipt[]>;
  taskReveal: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget, name?: string) => Promise<void>;
  taskFailedWordDraft?: (target: TaskTarget, requestId: string, messageId: string,
    kind: 'receipt' | 'workbench_failure', action: 'describe' | 'reveal' | 'recover', version?: number) => Promise<AssistantWordDraftRecovery | undefined>;
  taskArchive: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget,
    selection: import('../../../../integrations/deepseek-harness/desktop/material-archive').ArchiveSelection,
    rebase?: boolean) => Promise<import('../../../../integrations/deepseek-harness/desktop/material-archive').ArchiveReceipt>;
  status: () => Promise<LocalDshSnapshot>;
  connect: () => Promise<LocalDshSnapshot>;
  disconnect: () => Promise<void>;
  start: () => Promise<LocalDshSnapshot>;
  stop: () => Promise<LocalDshSnapshot>;
  show: (bounds: DshBounds | null) => Promise<void>;
  taskOpen: (
    target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget,
    pick?: boolean,
  ) => Promise<
    | import("../../../../integrations/deepseek-harness/desktop/task-workspace").DshTaskState
    | undefined
  >;
  taskStatus: (
    target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget,
  ) => Promise<
    | import("../../../../integrations/deepseek-harness/desktop/task-workspace").DshTaskState
    | undefined
  >;
  taskHomeApprovals?: (targets: (TaskTarget & {requestId: string})[]) => Promise<TaskTarget[]>;
  taskAbandonPending: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget)=>Promise<void>;
  taskKnowledge: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget) => Promise<{policy: import('@research-agent-platform/contracts').WorkContext; skills:{name:string;description:string;version:string}[]}>;
  taskPreferences: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget, value:{personalMemory:boolean;skills:string[]})=>Promise<void>;
  taskCheckpoint: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget, value:import('../../../../integrations/deepseek-harness/desktop/work-memory').HandoffInput, expectedVersion:number)=>Promise<unknown>;
  taskNewSession: (target: import('../../../../integrations/deepseek-harness/desktop/task-workspace').TaskTarget)=>Promise<void>;
  taskPrompt: (
    target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget,
    text: string,
    requestId: string,
  ) => Promise<void>;
  taskExecutionPreview?: (target: TaskTarget, config?:import("@research-agent-platform/contracts").TaskExecutionConfig) => Promise<TaskExecutionPreview>;
  taskConfirmLegacyAssistantJob?: (taskId:string,version:number,requestId:string) => Promise<void>;
  taskExecute?: (
    target: TaskTarget,
    text: string,
    requestId: string,
    approval: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskExecutionApproval,
  ) => Promise<import("@research-agent-platform/contracts").WorkExecution>;
  taskExecutionControl?: (
    target: TaskTarget,
    input: import("@research-agent-platform/contracts").RequestFor<"controlWorkExecution">["body"],
  ) => Promise<import("@research-agent-platform/contracts").WorkExecution>;
  taskSyncWorkingFiles?: (target:TaskTarget,selected?:string)=>Promise<import("../../../../integrations/deepseek-harness/desktop/task-file-sync").WorkingFileSyncResult>;
  taskPickFreeFiles?: (pick?:boolean)=>Promise<import("../../../../integrations/deepseek-harness/desktop/task-workspace").FreeWorkspaceSelection|undefined>;
  taskTransferFreeFiles?: (
    token: string,
    choice: import("../../../../integrations/deepseek-harness/desktop/task-workspace").FreeWorkspaceTransferChoice,
  ) => Promise<import("../../../../integrations/deepseek-harness/desktop/task-workspace").FreeWorkspaceTransferReceipt>;
  taskPreviewExternalRevision?: (target: TaskTarget) => Promise<import("../../../../integrations/deepseek-harness/desktop/task-workspace").ExternalRevisionPreview | undefined>;
  taskAcceptExternalRevision?: (target: TaskTarget, token: string, baseline: string | null) => Promise<string>;
  taskNote: (
    target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget,
    note: string,
  ) => Promise<void>;
  taskCancel: (
    target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget,
  ) => Promise<void>;
  taskRebase: (
    target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget,
  ) => Promise<void>;
  taskStageDelivery: (target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget, paths?: string[]) => Promise<string[]>;
  taskStageOutput?: (target: TaskTarget, name: string) => Promise<string[]>;
  taskDownloadDelivery: (target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget, locator: string) => Promise<boolean>;
  taskSubmit: (
    target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget,
    summary: string,
    names: string[],
    expectedDigest?: string,
    replacement?: { id: string; version: number; taskVersion: number },
  ) => Promise<unknown>;
  taskImport: (
    target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget,
    source: Pick<
      import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskSource,
      "kind" | "id" | "version"
    >,
  ) => Promise<unknown>;
  taskOutput: (
    target: import("../../../../integrations/deepseek-harness/desktop/task-workspace").TaskTarget,
    name: string,
  ) => Promise<{
    filename: string;
    contentBase64: string;
    mediaType: string;
    preview: string;
  }>;
};
