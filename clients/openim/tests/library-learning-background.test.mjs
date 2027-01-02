import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const code = ts.transpileModule(
  await fs.readFile(new URL("../electron/main/libraryLearningManage.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } },
).outputText;
const writingCode = ts.transpileModule(
  await fs.readFile(new URL("../electron/utils/assistantWritingMaterials.ts", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
).outputText;
const writingModule = { exports: {} };
vm.runInNewContext(writingCode, { module: writingModule, exports: writingModule.exports, Buffer });
const writingMaterials = writingModule.exports;
const waitFor = async predicate => {
  const end = Date.now() + 3000;
  while (!(await predicate())) {
    assert(Date.now() < end, "timed out waiting for background work");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function fixture(t, readLearningOriginal) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "deepchat-background-test-"));
  const data = path.join(root, "data");
  await fs.mkdir(data);
  const app = new EventEmitter();
  app.getPath = key => key === "userData" ? data : root;
  const contents = new EventEmitter();
  contents.getURL = () => "https://example.test/library";
  const cookies = new EventEmitter();
  const handlers = new Map(), posts = [], learned = new Map();
  let interval, owner = "first", nextPlan, gate, contractVersion = "0.86.0";
  const traversal = [];
  const event = {};
  const mockRequest = options => {
    const route = new URL(options.url).pathname;
    const request = new EventEmitter();
    const headers = {};
    let aborted = false;
    request.abort = () => { aborted = true; };
    request.setHeader = (name, value) => { headers[name] = value; };
    request.end = async value => {
      const account = headers.Cookie.replace("rap_session=", "");
      const send = (statusCode, body) => {
        if (aborted) return;
        const response = new EventEmitter();
        response.statusCode = statusCode;
        response.headers = { "x-contract-version": contractVersion };
        request.emit("response", response);
        response.emit("data", Buffer.from(JSON.stringify({ data: body })));
        response.emit("end");
      };
      if (route === "/api/v1/auth/session") return send(200, { member: { id: account }, csrfToken: "c".repeat(64) });
      if (route.endsWith("/sources")) return send(200, []);
      const [, id, action] = /sources\/([^/]+)(?:\/(\w+))?$/.exec(route);
      const key = `${account}:${id}`;
      const old = learned.get(key);
      if (!action) return send(old ? 200 : 404, old);
      const body = JSON.parse(value);
      posts.push({ action, account, body });
      if (action === "sync") await gate?.promise;
      const next = { id, status: action === "revoke" ? "revoked" : "active", version: (old?.version ?? 0) + 1 };
      learned.set(key, next);
      send(200, next);
    };
    return request;
  };
  const imports = {
    electron: {
      app, BrowserWindow: { fromWebContents: () => ({}) },
      dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [path.join(root, "research")] }) },
      ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
      net: { request: mockRequest }, shell: { showItemInFolder: () => undefined },
    },
    "./desktopAccount": {
      desktopCredentials: async () => ({
        owner: "trusted-frame", service: "https://example.test", token: owner, session: { cookies },
      }),
      desktopAccountIdentity: (_service, id) => id,
    },
    "./localFolderManage": { authority: () => ({ contents }) },
    "../utils/desktopServer": { desktopSessionCookie: () => "rap_session" },
    "../utils/windowsOcr": {},
    "../utils/assistantWritingMaterials": writingMaterials,
    "../utils/libraryLearningFiles": {
      learningExtractionVersion: 7,
      extractLearningFile: async (_folder, _file, _parse, _ocr, _signal, originalFingerprint) => ({
        id:"file1",relativePath:"example.txt",text:"Synthetic sample",revision:(originalFingerprint?"e":"f").repeat(64),
        ...(originalFingerprint ? {originalDigest:"d".repeat(64)} : {}),
      }),
      authorizeLearningFolder: async selected => ({ root: selected, name: "research", identity: "stable" }),
      scanLearningFolder: async (grant, signal) => {
        traversal.push(grant.id);
        await nextPlan?.promise;
        signal.throwIfAborted();
        return { files: [], skipped: 0 };
      },
      verifyLearningFiles: async () => undefined,
      readLearningOriginal,
    },
    "../utils/libraryLearningSync": {
      planLearningChanges: async (_files, _previous, extract) => ({
        next: {}, upserts: [await extract({})],
        removeIds: [], waiting: false, unreadable: 0,
      }),
    },
  };
  const session = imports["./desktopAccount"].desktopCredentials;
  const stableSession = { cookies };
  imports["./desktopAccount"].desktopCredentials = async () => ({ ...(await session()), session: stableSession });
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports,
    require: key => imports[key] ?? require(key),
    process: { platform: "win32" }, Buffer, URL, AbortController,
    setInterval: tick => { interval = tick; return { unref() {} }; },
    clearInterval() {}, clearTimeout, setTimeout,
  });
  module.exports.registerLibraryLearningBridge();
  t.after(async () => { app.emit("before-quit"); await fs.rm(root, { recursive: true, force: true }); });
  return {
    root, data, traversal, posts, learned, readOriginals: module.exports.readWorkbenchLearningOriginals,
    pick: () => handlers.get("library-learning-pick-source")(event),
    list: () => handlers.get("library-learning-local-sources")(event),
    revoke: id => handlers.get("library-learning-revoke-source")(event, id),
    refresh: id => handlers.get("library-learning-refresh-source")(event, id),
    tick: () => interval(),
    setVersion: value => { contractVersion = value; },
    switchAccount: next => { owner = next; cookies.emit("changed", {}, { name: "rap_session" }); },
    holdScan: () => (nextPlan = deferred()),
    holdSync: () => (gate = deferred()),
  };
}

test("workbench accepts an exact original only from an unambiguous active account checkpoint", async t => {
  const opened = [];
  const f = await fixture(t, async (source, checkpoint, _extract, _ocr, signal) => {
    opened.push({ source, checkpoint });
    signal.throwIfAborted();
    return { text: "synthetic template", sha256: "b".repeat(64), bytes: Buffer.from("504b0304", "hex") };
  });
  const account = { identity: "a".repeat(64), valid: async () => undefined };
  const ref = { relativePath: "sample.docx", revision: "c".repeat(64) };
  const file = path.join(f.data, `learning-sources-${account.identity}.json`);
  const source = { root: f.root, identity: "stable", id: randomUUID(), name: "synthetic",
    files: { [createHash("sha256").update(ref.relativePath).digest("hex")]: { ...ref, stamp: "strong stamp", status: "synced" } } };
  const read = (references = [ref]) => f.readOriginals(account, references, new AbortController().signal, new Map());
  await fs.writeFile(file, JSON.stringify([source]));
  assert.equal((await read()).get(writingMaterials.writingRevisionKey(ref)).docx.toString("hex"), "504b0304");
  assert.equal(opened[0].checkpoint.stamp, "strong stamp");
  assert.equal((await read([{ ...ref, revision: "e".repeat(64) }])).size, 0);
  assert.equal((await read([{ ...ref, relativePath: "../sample.docx" }])).size, 0);
  await fs.writeFile(file, JSON.stringify([source, { ...source, id: randomUUID() }]));
  assert.equal((await read()).size, 0);
  const selected = { ...ref, sourceId:source.id };
  assert.equal((await read([selected])).get(writingMaterials.writingRevisionKey(selected)).docx.toString("hex"),"504b0304");
  assert.equal(opened.at(-1).source.id,source.id);
  await fs.writeFile(file, JSON.stringify([{ ...source, revoking: true }]));
  assert.equal((await read()).size, 0);
  assert.equal((await read([selected])).size, 0);
  assert.equal(opened.length, 2);
});

test("the desktop adds complete original fingerprints only after the service advertises support", async t => {
  const f = await fixture(t);
  const id = await f.pick();
  await waitFor(async () => f.posts.length === 1 && (await f.list())[0]?.status === "ready");
  assert.equal(f.posts[0].body.upserts[0].originalDigest,undefined);
  f.setVersion("0.87.0");
  await f.refresh(id);
  await waitFor(() => f.posts.length === 2);
  assert.equal(f.posts[1].body.upserts[0].originalDigest,"d".repeat(64));
  assert.notEqual(f.posts[1].body.upserts[0].revision,f.posts[0].body.upserts[0].revision);
});

test("background work cancels when the login changes and resumes only under the owner", async t => {
  const f = await fixture(t);
  const scan = f.holdScan();
  const id = await f.pick();
  await waitFor(() => f.traversal.length === 1);
  f.switchAccount("second");
  scan.resolve();
  assert.equal((await f.list()).length, 0);
  f.tick();
  assert.equal(f.posts.length, 0);
  f.switchAccount("first");
  await waitFor(() => { f.tick(); return f.posts.length > 0; });
  assert.equal(f.posts[0].account, "first");
  assert.equal(f.posts[0].body.upserts[0].relativePath, "example.txt");
  assert(!JSON.stringify(f.posts).includes(f.root));
  await waitFor(() => f.learned.has(`first:${id}`));
  await waitFor(async () => (await f.list())[0]?.status === "ready");
});

test("revocation waits out an in-flight sync and then invalidates the committed version", async t => {
  const f = await fixture(t);
  const write = f.holdSync();
  const id = await f.pick();
  await waitFor(() => f.posts.length === 1);
  await f.revoke(id);
  assert.equal((await f.list())[0].status, "revoking");
  assert.equal(f.posts.filter(post => post.action === "revoke").length, 0);
  write.resolve();
  await waitFor(() => { f.tick(); return f.learned.get(`first:${id}`)?.status === "revoked"; });
  assert.equal(f.posts.find(post => post.action === "revoke").body.expectedVersion, 1);
  await waitFor(async () => (await f.list()).length === 0);
});
