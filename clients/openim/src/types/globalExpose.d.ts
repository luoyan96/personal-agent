import { Platform } from "@openim/wasm-client-sdk";
import type { SkillBundleFile, SkillBundleManifest, SkillBundleLocator } from "@research-agent-platform/research-skills/import";
import type { DesktopUpdateSnapshot, DesktopUpdateAction } from "./desktopUpdates";
import type { DesktopReportArtifact, DesktopReportScope } from "./desktopWork";
import type {
  LocalFolderManifest,
  LocalFolderReadRequest,
  LocalFolderSelection,
} from "./localFolder";

export type DataPath = "public" | "emojiData" | "sdkResources" | "logsPath";

export interface IElectronAPI {
  getFilePath: (file: File) => string;
  localDsh: import("./localDsh").LocalDshBridge;
  localLibrary: import("./localLibrary").LocalLibraryBridge;
  libraryLearning?: import("./libraryLearning").LibraryLearningBridge;
  chatHistory: import("./chatHistory").ChatHistoryBridge;
  teamLibrary: import('./teamLibrary').TeamLibraryBridge;
  setMessageUnreadCount: (count: number) => Promise<void>;
  peerLibrary: import('./peerLibrary').PeerLibraryBridge;
  openFeishuLibrary: (url: string) => Promise<void>;
  openFeishuAuthorization: (url: string) => Promise<void>;
  connectLocalZotero: () => Promise<import("./zotero").ZoteroGrant | null>;
  readLocalZotero: (grantId: string, request: import("./zotero").ZoteroReadRequest) => Promise<import("./zotero").ZoteroPage<import("./zotero").ZoteroCollection | import("./zotero").ZoteroItem>>;
  releaseLocalZotero: (grantId: string) => Promise<void>;
  saveImageBytesToDisk: (filename: string, bytes: Uint8Array) => Promise<string>;
  readChatClipboardImages: () => Promise<import("./imageClipboard").ClipboardImages>;
  editChatScreenshot: () => Promise<string | null>;
  cancelChatScreenshot: () => Promise<void>;
  captureChatScreens: () => Promise<import("./chatScreenshot").ChatScreenCapture[]>;
  saveChatFile: (filename: string, bytes: Uint8Array) => Promise<{ token: string } | null>;
  revealChatFile: (token: string) => Promise<void>;
  readChatImageOriginal: (url: string, size: number) => Promise<
    { bytes: Uint8Array<ArrayBuffer> } | { error: string }
  >;
  copyChatImage: (bytes: Uint8Array) => Promise<void>;
  saveChatImage: (filename: string, bytes: Uint8Array) => Promise<boolean>;
  recognizeChatImage: (id: string, bytes: Uint8Array) => Promise<import("./imageClipboard").ImageOcrResult>;
  cancelChatImageOcr: (id: string) => Promise<void>;
  saveChatImageText: (text: string, original: boolean) => Promise<boolean>;
  inspectSkillGithub: (address:string) => Promise<{id:string;label:string;revision:string}[]>;
  importPrivateSkill: (kind:"folder"|"zip"|"github", selection?:string) => Promise<(import("@research-agent-platform/contracts").RequestFor<"installSkill">["body"] & {localBundle:{token:string;manifest:SkillBundleManifest}})|null>;
  commitSkillBundle: (token:string, locator:SkillBundleLocator) => Promise<SkillBundleManifest>;
  discardSkillBundle: (token:string) => Promise<void>;
  skillBundleManifest: (locator:SkillBundleLocator) => Promise<SkillBundleManifest|null>;
  readSkillBundleAsset: (locator:SkillBundleLocator, path:string) => Promise<(SkillBundleFile|{path:string;mediaType:string;size:number;sha256:string}) & {base64:string}>;
  saveSkillBundleAsset: (locator:SkillBundleLocator, path:string) => Promise<{saved:boolean}>;
  getDesktopUpdateState: () => Promise<DesktopUpdateSnapshot>;
  onDesktopUpdateState: (callback: (state: DesktopUpdateSnapshot) => void) => () => void;
  desktopUpdateAction: (action: DesktopUpdateAction, version?: string) => Promise<DesktopUpdateSnapshot>;
  createDesktopReport: (scope: DesktopReportScope, title: string, markdown: string, sources: string[]) => Promise<DesktopReportArtifact>;
  listDesktopReports: (scope: DesktopReportScope) => Promise<DesktopReportArtifact[]>;
  openDesktopReport: (scope: DesktopReportScope, id: string) => Promise<void>;
  revealDesktopReport: (scope: DesktopReportScope, id: string) => Promise<void>;
  getResearchServiceStatus: () => Promise<{ connected: boolean; address: string; error: string }>;
  configureResearchService: (address: string) => Promise<void>;
  pickLocalFolder: () => Promise<LocalFolderManifest | null>;
  readLocalFolderSelection: (
    selection: LocalFolderReadRequest,
  ) => Promise<LocalFolderSelection>;
  releaseLocalFolder: (grantId: string) => Promise<void>;
  getDataPath: (key: DataPath) => string;
  getVersion: () => string;
  getPlatform: () => Platform;
  getSystemVersion: () => string;
  subscribe: (channel: string, callback: (...args: unknown[]) => void) => () => void;
  subscribeOnce: (channel: string, callback: (...args: unknown[]) => void) => void;
  unsubscribeAll: (channel: string) => void;
  ipcInvoke: <T = unknown>(channel: string, ...args: unknown[]) => Promise<T>;
  ipcSendSync: <T = unknown>(channel: string, ...args: unknown[]) => T;
  saveFileToDisk: (params: { file: File; sync?: boolean }) => Promise<string>;
  getFileByPath: (filePath: string) => Promise<File | null>;
}

declare global {
  interface Window {
    electronAPI?: IElectronAPI;
    userClick: (userID?: string, groupID?: string) => void;
    editRevoke: (clientMsgID: string) => void;
    screenshotPreview: (results: string) => void;
  }
}

declare module "i18next" {
  interface TFunction {
    (key: string, options?: object): string;
  }
}
