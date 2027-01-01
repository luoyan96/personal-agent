import { app, BrowserWindow, dialog, ipcMain, net, shell, type IpcMainInvokeEvent } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { LearningSource } from "@research-agent-platform/contracts";
import type { LearningLocalSource } from "../../src/types/libraryLearning";
import { writingRevisionKey, type WritingOriginal, type WritingRevision } from "../utils/assistantWritingMaterials";
import {
  authorizeLearningFolder, extractLearningFile, readLearningOriginal, resolveLearningSourceFile, scanLearningFolder, verifyLearningFiles,
  LearningFolderUnavailableError, LearningScanLimitError,
  learningExtractionVersion,
  type LearningExcerpt, type LearningFolder,
} from "../utils/libraryLearningFiles";
import { planLearningChanges, type LearningFileCheckpoint } from "../utils/libraryLearningSync";
import { desktopSessionCookie } from "../utils/desktopServer";
import { runLearningOcr } from "../utils/windowsOcr";
import { desktopAccountIdentity, desktopCredentials, type DesktopCredentials } from "./desktopAccount";
import { authority, parseIsolatedLocalDocument } from "./localFolderManage";

const intervalMs = 5000;
const scanIntervalMs = 30000;
const sourceLimit = 8;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const prefix = "/api/v1/library-learning/sources/";

type SavedSource = LearningFolder & {
  id: string;
  files: Record<string, LearningFileCheckpoint>;
  lastScan?: string;
  revoking?: boolean;
};

class ServiceError extends Error {
  constructor(readonly status: number) {
    super(status === 401 || status === 403
      ? "资料学习登录已失效，请重新登录后刷新。"
      : status === 409 ? "学习来源版本已变化，稍后将重新核对。"
      : "资料学习服务暂时不可用，请检查连接后刷新。");
  }
}

function jsonRequest<T>(
  credentials: DesktopCredentials,
  endpoint: string,
  signal: AbortSignal,
  write?: { body: object; csrf: string },
  observeVersion?: (value: string) => void,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const request = net.request({
      url: credentials.service + endpoint,
      method: write ? "POST" : "GET",
      session: credentials.session,
      useSessionCookies: false,
      redirect: "error",
    });
    request.setHeader("Cookie", "rap_session=" + credentials.token);
    request.setHeader("Origin", credentials.service);
    const body = write && JSON.stringify(write.body);
    if (write && body) {
      request.setHeader("Content-Type", "application/json");
      request.setHeader("X-CSRF-Token", write.csrf);
      request.setHeader("Idempotency-Key", createHash("sha256").update(endpoint).update(body).digest("hex"));
    }
    const clear = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    };
    const fail = (error: Error) => {
      clear();
      request.abort();
      reject(error);
    };
    const cancel = () => fail(new Error("学习已暂停，登录状态发生变化。"));
    const timer = setTimeout(() => fail(new ServiceError(504)), 12000);
    signal.addEventListener("abort", cancel, { once: true });
    request.on("error", () => fail(new ServiceError(503)));
    request.on("response", (response) => {
      const advertised = response.headers?.["x-contract-version"];
      const version = Array.isArray(advertised) ? advertised[0] : advertised;
      if (typeof version === "string") observeVersion?.(version);
      if (response.statusCode !== 200) {
        fail(new ServiceError(response.statusCode));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("error", () => fail(new ServiceError(503)));
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) fail(new ServiceError(502));
        else chunks.push(Buffer.from(chunk));
      });
      response.on("end", () => {
        clear();
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!value || typeof value !== "object" || !value.data) throw new Error();
          resolve(value.data);
        } catch {
          reject(new ServiceError(502));
        }
      });
    });
    request.end(body ?? "");
  });
}

const safeFilesystemError = (error: unknown, fallback: string) => {
  const message = error instanceof Error ? error.message : "";
  // Filesystem and third-party parser errors may contain native paths.
  if (/\b(?:ENOENT|ENOTDIR|EACCES|EPERM|EBUSY)\b/.test(message)) return fallback;
  if (message.includes("LOCAL_FOLDER_NO_TEXT")) return "文件未提取到可学习的文字。";
  if (message.includes("LOCAL_FOLDER_ENCRYPTED")) return "文件已加密，请在本机解密后刷新。";
  if (message.includes("LOCAL_FOLDER_TOO_LARGE")) return "文档超过可提取的大小或页数上限。";
  if (message.includes("LOCAL_FOLDER_TIMEOUT")) return "文档提取超时。";
  if (/^(?:Windows|系统没有|识别|扫描 PDF|图片|资料|文件|文档|文本|所选|每个学习来源|请选择|请将)/.test(message))
    return message;
  return fallback;
};

const sameLogin = (a: DesktopCredentials, b: DesktopCredentials | null) =>
  Boolean(b && a.token === b.token && a.session === b.session && a.owner === b.owner && a.service === b.service);

type SourceRuntime = {
  nextAt: number;
  force?: boolean;
  message?: string;
  status: LearningLocalSource["status"];
  work?: AbortController;
};
type Account = {
  credentials: DesktopCredentials;
  controller: AbortController;
  csrf: string;
  identity: string;
  sources: SavedSource[];
  runtime: Map<string, SourceRuntime>;
  documentIndex?: boolean;
  saveTail: Promise<void>;
  path: string;
  valid: (event?: IpcMainInvokeEvent) => Promise<void>;
  close: () => void;
};

async function loadSources(file: string): Promise<SavedSource[]> {
  let value: unknown;
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024)
      throw new Error("Invalid settings");
    value = JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("无法读取本机的资料学习授权。");
  }
  if (!Array.isArray(value) || value.length > sourceLimit ||
      value.some(source => !uuid.test(source?.id) || typeof source.root !== "string" ||
        !path.isAbsolute(source.root) || typeof source.identity !== "string" ||
        typeof source.name !== "string" || !source.files || typeof source.files !== "object"))
    throw new Error("本机的资料学习授权无效。");
  return value;
}

/** The caller supplies only revisions returned by the active task's learned-guidance
 * endpoint. This is intentionally a main-process function, with no renderer IPC. */
export async function readWorkbenchLearningOriginals(
  account: { identity: string; valid: () => Promise<void> },
  revisions: readonly WritingRevision[],
  signal: AbortSignal,
  validatedExtracts: Map<string, LearningExcerpt>,
) {
  const originals = new Map<string, WritingOriginal>();
  if (!revisions.length) return originals;
  if (!/^[a-f0-9]{64}$/u.test(account.identity)) throw new Error("工作台资料账号无效。");
  const load = () => loadSources(path.join(app.getPath("userData"), `learning-sources-${account.identity}.json`));
  const find = (sources: SavedSource[], { relativePath, revision, sourceId }: WritingRevision) => {
    const id = createHash("sha256").update(relativePath).digest("hex");
    const matches = sources.flatMap(source => {
      const file = source.files[id];
      return (!sourceId || source.id === sourceId) && !source.revoking && file?.relativePath === relativePath && file.revision === revision &&
        typeof file.stamp === "string" && (file.status === "synced" || file.status === "excerpt")
        ? [{ source, file: { relativePath, revision, stamp: file.stamp } }] : [];
    });
    return matches.length === 1 ? matches[0] : undefined;
  };
  await account.valid();
  const enrolled = await load();
  const verified = [];
  // Work through selected originals in small batches to bound utility processes.
  for (let start = 0; start < revisions.length; start += 2) {
    const batch = await Promise.all(revisions.slice(start, start + 2).map(async ref => {
      signal.throwIfAborted();
      const selected = find(enrolled, ref);
      if (!selected) return;
      try {
        const { text, truncated, sha256, bytes } = await readLearningOriginal(
          selected.source, selected.file, parseIsolatedLocalDocument, runLearningOcr, signal, validatedExtracts,
        );
        const docx = /\.docx$/iu.test(ref.relativePath) && bytes.subarray(0, 4).toString("hex") === "504b0304"
          ? bytes : undefined;
        return { ref, selected, original: { text, truncated, sha256, docx } };
      } catch {
        signal.throwIfAborted();
        return undefined;
      }
    }));
    verified.push(...batch.filter(item => item !== undefined));
  }
  await account.valid();
  signal.throwIfAborted();
  const latest = await load();
  for (const { ref, selected, original } of verified) {
    const current = find(latest, ref);
    if (current?.source.id === selected.source.id && current.source.root === selected.source.root &&
        current.source.identity === selected.source.identity && current.file.stamp === selected.file.stamp)
      originals.set(writingRevisionKey(ref), original);
  }
  return originals;
}

function save(account: Account, isCurrent: () => boolean) {
  const snapshot = JSON.stringify(account.sources);
  const run = account.saveTail.catch(() => undefined).then(async () => {
    if (!isCurrent()) return;
    const temporary = account.path + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(temporary, snapshot, { flag: "wx", mode: 0o600 });
      if (isCurrent()) await fs.rename(temporary, account.path);
    } finally {
      await fs.unlink(temporary).catch(() => undefined);
    }
  });
  account.saveTail = run;
  return run;
}

async function openAccount(credentials: DesktopCredentials): Promise<Account> {
  const controller = new AbortController();
  const auth = authority();
  const origin = new URL(auth.contents.getURL()).origin;
  const name = origin === credentials.service ? "rap_session" : desktopSessionCookie(credentials.service);
  const cookies = credentials.session.cookies;
  const changed = (_event: Electron.Event, cookie: Electron.Cookie) => {
    if (cookie.name === name) close();
  };
  const navigating = (_event: Electron.Event, _url: string, _inPlace: boolean, isMainFrame: boolean) => {
    if (isMainFrame) close();
  };
  const close = () => {
    controller.abort();
    cookies.removeListener("changed", changed);
    auth.contents.removeListener("did-start-navigation", navigating);
    auth.contents.removeListener("destroyed", close);
    auth.contents.removeListener("render-process-gone", close);
  };
  const valid = async (event?: IpcMainInvokeEvent) => {
    controller.signal.throwIfAborted();
    if (!sameLogin(credentials, await desktopCredentials(event))) {
      close();
      throw new Error("登录已变化，请重新打开资料学习。");
    }
    controller.signal.throwIfAborted();
  };
  cookies.on("changed", changed);
  auth.contents.on("did-start-navigation", navigating);
  auth.contents.once("destroyed", close);
  auth.contents.once("render-process-gone", close);
  try {
    await valid();
    const session = await jsonRequest<{ member: { id: string }; csrfToken: string }>(
      credentials, "/api/v1/auth/session", controller.signal,
    );
    if (typeof session.member?.id !== "string" || !session.member.id || !/^[a-f0-9]{64}$/.test(session.csrfToken))
      throw new Error("无法核对资料学习账号。");
    const identity = desktopAccountIdentity(credentials.service, session.member.id);
    const file = path.join(app.getPath("userData"), `learning-sources-${identity}.json`);
    const sources = await loadSources(file);
    await valid();
    return {
      credentials, controller, csrf: session.csrfToken, identity, sources, path: file, valid, close,
      runtime: new Map(sources.map(source => [source.id, { nextAt: 0, status: source.revoking ? "revoking" : "waiting" }])),
      saveTail: Promise.resolve(),
    };
  } catch (error) {
    close();
    throw error;
  }
}

async function currentVersion(account: Account, id: string) {
  try {
    return await jsonRequest<LearningSource>(account.credentials, prefix + id, account.controller.signal, undefined, version => {
      const match = /^0\.(\d+)\.\d+$/u.exec(version);
      account.documentIndex = !!match && Number(match[1]) >= 87;
    });
  } catch (error) {
    if (error instanceof ServiceError && error.status === 404) return undefined;
    throw error;
  }
}

async function syncSource(account: Account, source: SavedSource, state: SourceRuntime, controller: AbortController) {
  const signal = controller.signal;
  const valid = async () => {
    await account.valid();
    signal.throwIfAborted();
  };
  await valid();
  const remote = await currentVersion(account, source.id);
  if (remote?.status === "revoked") return false;
  if (!remote)
    await jsonRequest(account.credentials, prefix.slice(0, -1) + "?limit=1", account.controller.signal);
  const { files, skipped } = await scanLearningFolder(source, signal);
  const documentIndex = account.documentIndex === true;
  const changes = await planLearningChanges(
    files, remote ? source.files : {},
    file => extractLearningFile(source, file, parseIsolatedLocalDocument, runLearningOcr, signal, documentIndex),
    error => safeFilesystemError(error, "文件无法读取，可能已变化、损坏或使用了不支持的格式。"),
    signal, Boolean(state.force), Date.now, documentIndex ? learningExtractionVersion : 6,
  );
  const { upserts, removeIds, next, waiting, unreadable } = changes;
  const changedIds = new Set(upserts.map(file => file.id));
  await verifyLearningFiles(source, files.filter(file => changedIds.has(file.id)), signal);
  await valid();
  if (!remote || upserts.length || removeIds.length) {
    // Complete or abort local extraction before sending. Once a write starts,
    // a local revoke waits for its response, then fetches the current version.
    await jsonRequest<LearningSource>(
      account.credentials, prefix + source.id + "/sync", account.controller.signal,
      { csrf: account.csrf, body: { expectedVersion: remote?.version ?? 0, name: source.name, upserts, removeIds } },
    );
  }
  await valid();
  const previous = source.files;
  source.files = next;
  source.lastScan = new Date().toISOString();
  try {
    await save(account, () => !account.controller.signal.aborted);
  } catch (error) {
    source.files = previous;
    throw error;
  }
  state.force = false;
  state.nextAt = Date.now() + (waiting ? intervalMs : scanIntervalMs);
  state.status = waiting ? "waiting" : unreadable ? "failed" : "ready";
  state.message = [
    waiting ? "仍有文件等待读取，下次扫描会继续。" : "",
    unreadable ? `${unreadable} 份资料未提取到文字，可查看文件状态。` : "",
    skipped ? `已跳过 ${skipped} 个不支持的项目、链接或临时文件。` : "",
  ].filter(Boolean).join(" ") || undefined;
  return true;
}

export function registerLibraryLearningBridge() {
  if (process.platform !== "win32") return;
  let current: Promise<Account> | undefined;
  let currentCredentials: DesktopCredentials | undefined;
  let working = false;
  let selecting = false;
  const getAccount = async (event?: IpcMainInvokeEvent) => {
    const credentials = await desktopCredentials(event);
    if (!credentials) throw new Error("请登录 DeepChat 后使用资料学习。");
    if (!current || !currentCredentials || !sameLogin(currentCredentials, credentials)) {
      void current?.then(account => account.close(), () => undefined);
      currentCredentials = credentials;
      current = openAccount(credentials);
    }
    const pending = current;
    try {
      const account = await pending;
      await account.valid(event);
      return account;
    } catch (error) {
      if (current === pending) current = undefined;
      throw error;
    }
  };

  const pump = async () => {
    if (working || selecting) return;
    working = true;
    try {
      const account = await getAccount();
      const source = account.sources
        .filter(item => (account.runtime.get(item.id)?.nextAt ?? Infinity) <= Date.now())
        .sort((a, b) => Number(Boolean(b.revoking)) - Number(Boolean(a.revoking)) ||
          account.runtime.get(a.id)!.nextAt - account.runtime.get(b.id)!.nextAt)[0];
      if (!source) return;
      const state = account.runtime.get(source.id)!;
      const controller = new AbortController();
      const abort = () => controller.abort();
      account.controller.signal.addEventListener("abort", abort, { once: true });
      state.work = controller;
      try {
        if (source.revoking) {
          const remote = await currentVersion(account, source.id);
          if (remote?.status !== "revoked")
            await jsonRequest(account.credentials, prefix + source.id + "/revoke", account.controller.signal,
              { csrf: account.csrf, body: { expectedVersion: remote?.version ?? 0 } });
        } else {
          state.status = "scanning";
          if (await syncSource(account, source, state, controller)) return;
        }
        await account.valid();
        const remaining = account.sources.filter(item => item !== source);
        const before = account.sources;
        account.sources = remaining;
        try {
          await save(account, () => !account.controller.signal.aborted);
        } catch (error) {
          account.sources = before;
          throw error;
        }
        account.runtime.delete(source.id);
      } catch (error) {
        if (account.controller.signal.aborted) return;
        state.status = source.revoking ? "revoking" :
          error instanceof LearningScanLimitError ? "limited" :
          error instanceof LearningFolderUnavailableError || (error instanceof ServiceError && error.status >= 500) ? "offline" : "failed";
        state.message = source.revoking && controller.signal.aborted ? undefined :
          error instanceof ServiceError ? error.message :
            safeFilesystemError(error, "本机读取或保存未完成，请检查文件夹后刷新。");
        state.nextAt = source.revoking && controller.signal.aborted ? 0 : Date.now() + scanIntervalMs;
        if (error instanceof ServiceError && error.status === 401) account.close();
      } finally {
        state.work = undefined;
        account.controller.signal.removeEventListener("abort", abort);
      }
    } catch {
      // No verified login. Recheck on the next tick after authentication.
    } finally {
      working = false;
    }
  };
  const timer = setInterval(() => void pump(), intervalMs);
  timer.unref();
  app.once("before-quit", () => {
    clearInterval(timer);
    void current?.then(account => account.close(), () => undefined);
  });

  ipcMain.handle("library-learning-local-sources", async (event): Promise<LearningLocalSource[]> => {
    const account = await getAccount(event);
    return account.sources.map(source => {
      const runtime = account.runtime.get(source.id)!;
      return {
        id: source.id, name: source.name, lastScan: source.lastScan,
        status: runtime.status, message: runtime.message,
        files: Object.entries(source.files).map(([id, { relativePath, status, reason, revision }]) => ({ id, relativePath, status, reason, revision })),
      };
    });
  });
  ipcMain.handle("library-learning-pick-source", async (event) => {
    if (selecting) return null;
    selecting = true;
    try {
      const account = await getAccount(event);
      if (account.sources.length >= sourceLimit) throw new Error(`此设备最多登记 ${sourceLimit} 个学习文件夹。`);
      const window = BrowserWindow.fromWebContents(authority(event).contents);
      if (!window) throw new Error("无法打开资料文件夹选择器。");
      const result = await dialog.showOpenDialog(window, {
        title: "选择供本人助理持续学习的资料文件夹",
        properties: ["openDirectory", "dontAddToRecent"],
      });
      await account.valid(event);
      if (result.canceled || result.filePaths.length !== 1) return null;
      const folder = await authorizeLearningFolder(result.filePaths[0], app.getPath("userData"), account.identity, app.getPath("home"))
        .catch(error => { throw new Error(safeFilesystemError(error, "无法授权这个文件夹，请选择可读取的普通目录。")); });
      if (account.sources.some(source => source.identity === folder.identity || !path.relative(source.root, folder.root)))
        throw new Error("这个文件夹已登记，请在已有来源上查看状态或刷新。");
      await account.valid(event);
      const source = { ...folder, id: randomUUID(), files: {} };
      account.sources.push(source);
      account.runtime.set(source.id, { nextAt: 0, status: "waiting" });
      try {
        await save(account, () => !account.controller.signal.aborted);
        await account.valid(event);
      } catch (error) {
        account.sources = account.sources.filter(item => item !== source);
        account.runtime.delete(source.id);
        throw error instanceof ServiceError ? error : new Error("未能保存本机文件夹授权，请重新选择。");
      }
      return source.id;
    } finally {
      selecting = false;
      void pump();
    }
  });
  ipcMain.handle("library-learning-refresh-source", async (event, id: unknown) => {
    const account = await getAccount(event);
    const state = typeof id === "string" && account.runtime.get(id);
    if (!state || state.status === "revoking") throw new Error("此设备没有这个学习来源。");
    state.force = true;
    state.nextAt = 0;
    void pump();
  });
  ipcMain.handle("library-learning-revoke-source", async (event, id: unknown) => {
    const account = await getAccount(event);
    const source = typeof id === "string" && account.sources.find(item => item.id === id);
    if (!source) throw new Error("此设备没有这个学习来源。");
    const state = account.runtime.get(source.id)!;
    source.revoking = true;
    state.status = "revoking";
    state.nextAt = 0;
    state.message = undefined;
    state.work?.abort();
    try {
      await save(account, () => !account.controller.signal.aborted);
      await account.valid(event);
    } catch {
      throw new Error("未能保存撤回状态，请保持登录并重试。");
    }
    void pump();
  });
  ipcMain.handle("library-learning-reveal-source-file", async (event, sourceId: unknown, fileId: unknown, revision?: unknown) => {
    const account = await getAccount(event);
    const source = account.sources.find(item => item.id === sourceId && !item.revoking);
    const file = source && typeof fileId === "string" && /^[0-9a-f]{64}$/.test(fileId) && source.files[fileId];
    if (!source || !file) throw new Error("此设备没有这份已授权的资料。");
    if (revision !== undefined && (typeof revision !== "string" || file.revision !== revision))
      throw new Error("本机文件版本已变化，请刷新资料索引。");
    const absolute = await resolveLearningSourceFile(source, file.relativePath, revision !== undefined ? file.stamp : undefined)
      .catch(() => { throw new Error("这份资料无法定位，请刷新来源后重试。"); });
    await account.valid(event);
    if (source.revoking || !account.sources.includes(source) ||
      (revision !== undefined && source.files[String(fileId)] !== file))
      throw new Error("这份资料的学习授权已经撤回。");
    shell.showItemInFolder(absolute);
  });
}
