import {
  BrowserWindow,
  dialog,
  ipcMain,
  utilityProcess,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import path from "node:path";
import { getWebContents, getResearchServiceStatus } from "./windowManage";
import { LocalFolderStore, localFolderFail } from "../utils/localFolder";
import { workbenchPdfTextLimit, type IsolatedDocumentKind, type IsolatedDocumentResult } from "../utils/localFolderParser";
import type {
  LocalFolderErrorCode,
  LocalFolderReadRequest,
} from "../../src/types/localFolder";

export function parseIsolatedLocalDocument(bytes: Uint8Array, kind: IsolatedDocumentKind, signal: AbortSignal, pdfPages?: number[]) {
  return new Promise<IsolatedDocumentResult>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("LOCAL_FOLDER_REVOKED: 文件夹授权已失效，请重新选择。"));
        return;
      }
      const env = Object.fromEntries(
        ["PATH", "SystemRoot", "TEMP", "TMP"].flatMap((key) =>
          process.env[key] ? [[key, process.env[key]!]] : [],
        ),
      );
      const child = utilityProcess.fork(
        path.join(__dirname, "../utils/localFolderParser.js"),
        [],
        {
          env,
          execArgv: ["--max-old-space-size=128", "--max-semi-space-size=8"],
          stdio: "ignore",
          serviceName: "research-local-document",
        },
      );
      let done = false;
      const finish = (
        code?: LocalFolderErrorCode,
        value?: IsolatedDocumentResult,
      ) => {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        child.kill();
        if (code) {
          try {
            localFolderFail(code);
          } catch (error) {
            reject(error);
          }
        } else resolve(value!);
      };
      const abort = () => finish("LOCAL_FOLDER_REVOKED"),
        timeout = setTimeout(() => finish("LOCAL_FOLDER_TIMEOUT"), 8000);
      signal.addEventListener("abort", abort, { once: true });
      child.once("exit", () => finish("LOCAL_FOLDER_PARSE_FAILED"));
      child.once("message", (value) => {
        if (
          value?.ok === true &&
          typeof value.text === "string" &&
          value.text.length <= 200000 &&
          Buffer.byteLength(JSON.stringify(value.text), "utf8") <= 512000 &&
          (value.pageCount === undefined ||
            (Number.isInteger(value.pageCount) &&
              value.pageCount >= 1 &&
              value.pageCount <= 200)) &&
          (value.ocrPages === undefined ||
            (kind === "learning-pdf" && Array.isArray(value.ocrPages) &&
              value.ocrPages.length <= 200 && value.ocrPages.every((page: unknown) =>
                typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= value.pageCount))) &&
          (value.pages === undefined ||
            ((kind === "learning-pdf" || kind === "workbench-pdf") && Array.isArray(value.pages) && value.pages.length <= 200 &&
              value.pages.every((item: unknown) => {
                const entry = item as { page?: number; text?: string } | null;
                return entry && Number.isInteger(entry.page) && entry.page! >= 1 && entry.page! <= value.pageCount &&
                  typeof entry.text === "string";
              }) && (kind === "workbench-pdf"
                ? value.pages.reduce((length: number, page: { text: string }) => length + page.text.length, 0) <= workbenchPdfTextLimit
                : JSON.stringify(value.pages).length <= 52_000)))
        )
          finish(undefined, {
            text: value.text,
            ...(value.pageCount ? { pageCount: value.pageCount } : {}),
            ...(value.truncated === true ? { truncated: true } : {}),
            ...(value.ocrPages ? { ocrPages: value.ocrPages } : {}),
            ...(value.pages ? { pages: value.pages } : {}),
          });
        else {
          const allowed: LocalFolderErrorCode[] = [
            "LOCAL_FOLDER_TOO_LARGE",
            "LOCAL_FOLDER_PARSE_FAILED",
            "LOCAL_FOLDER_NO_TEXT",
            "LOCAL_FOLDER_ENCRYPTED",
          ];
          finish(
            allowed.includes(value?.code) ? value.code : "LOCAL_FOLDER_PARSE_FAILED",
          );
        }
      });
      child.postMessage({ bytes, kind, ...(pdfPages ? { pdfPages } : {}) });
    });
}

const store = new LocalFolderStore(parseIsolatedLocalDocument);
const observed = new WeakSet<WebContents>(),
  epochs = new WeakMap<WebContents, number>();
function observe(contents: WebContents) {
  if (observed.has(contents)) return;
  observed.add(contents);
  epochs.set(contents, 0);
  const revoke = () => {
    store.releaseAll();
    epochs.set(contents, (epochs.get(contents) ?? 0) + 1);
  };
  contents.on("did-start-navigation", (_event, _url, _inPlace, isMainFrame) => {
    if (isMainFrame) revoke();
  });
  contents.on("destroyed", revoke);
  contents.on("render-process-gone", revoke);
}
export function authority(event?: IpcMainInvokeEvent) {
  const contents = getWebContents(),
    status = getResearchServiceStatus();
  if (
    !status.connected ||
    status.error ||
    contents.isDestroyed() ||
    (event && (event.sender !== contents || event.senderFrame !== contents.mainFrame))
  )
    localFolderFail("LOCAL_FOLDER_FORBIDDEN");
  const frame = contents.mainFrame;
  observe(contents);
  let origin: string;
  try {
    origin = status.rendererOrigin || new URL(status.address).origin;
    if (
      origin === "null" ||
      new URL(frame.url).origin !== origin ||
      new URL(contents.getURL()).origin !== origin
    )
      localFolderFail("LOCAL_FOLDER_FORBIDDEN");
  } catch {
    localFolderFail("LOCAL_FOLDER_FORBIDDEN");
  }
  return {
    contents,
    owner: `${contents.id}:${frame.processId}:${
      frame.routingId
    }:${epochs.get(contents) ?? 0}:${origin!}`,
  };
}
export function registerLocalFolderBridge() {
  let busy = 0;
  ipcMain.handle("pick-local-folder", async (event) => {
    const auth = authority(event);
    store.releaseAll(auth.owner);
    const window = BrowserWindow.fromWebContents(auth.contents);
    if (!window) localFolderFail("LOCAL_FOLDER_FORBIDDEN");
    const result = await dialog.showOpenDialog(window, {
      title: "选择要读取的本地文件夹",
      properties: ["openDirectory", "dontAddToRecent"],
    });
    if (authority(event).owner !== auth.owner) localFolderFail("LOCAL_FOLDER_REVOKED");
    if (result.canceled || result.filePaths.length !== 1) {
      store.releaseAll(auth.owner);
      return null;
    }
    const manifest = await store.scan(result.filePaths[0]!, auth.owner);
    if (authority(event).owner !== auth.owner) {
      store.release(manifest.grantId, auth.owner);
      localFolderFail("LOCAL_FOLDER_REVOKED");
    }
    return manifest;
  });
  ipcMain.handle(
    "read-local-folder-selection",
    async (event, request: LocalFolderReadRequest) => {
      const auth = authority(event);
      if (busy >= 2) localFolderFail("LOCAL_FOLDER_INVALID_SELECTION");
      busy++;
      try {
        const result = await store.read(request, auth.owner);
        if (authority(event).owner !== auth.owner)
          localFolderFail("LOCAL_FOLDER_REVOKED");
        return result;
      } finally {
        busy--;
      }
    },
  );
  ipcMain.handle("release-local-folder", (event, grantId: string) => {
    const auth = authority(event);
    store.release(grantId, auth.owner);
  });
}
