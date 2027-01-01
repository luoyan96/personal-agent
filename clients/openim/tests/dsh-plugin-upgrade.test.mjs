import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, readdir, realpath, rm, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { tools } from "../../../scripts/desktop-tools.mjs";

const require = createRequire(import.meta.url);
const client = fileURLToPath(new URL("../", import.meta.url));
const esbuild = createRequire(require.resolve("vite"))("esbuild");
const compiled = await esbuild.build({ entryPoints: [path.join(client, "electron/utils/dshPlugin.ts")],
  bundle: true, platform: "node", format: "cjs", write: false });
const runtime = path.join(client, ".dsh-runtime");
const name = "dsh-research-workbench";
const bundled = tools.find(entry => entry.name === name);
const tarball = path.join(client, bundled.target, bundled.member);
const upstream = path.join(client, "tools/.cache/dsh-research-workbench-0.7.2-upstream.tgz");
const oldRef = "https://codeload.github.com/luoyan96/dsh-research-workbench/tar.gz/3d2805c87676505a635cbdc619bf85c95ee40bc4";

for (const nodeLinker of ["isolated", "hoisted"]) {
test(`real bundled pnpm repairs and upgrades the DeepChat extension (${nodeLinker} profile)`,
  { skip: process.platform !== "win32", timeout: 60000 }, async t => {
    assert(existsSync(path.join(runtime, "DeepSeek Harness.exe")), "stage the pinned DSH before running upgrade checks");
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "acceptcat-context-upgrade-")));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = path.join(root, "home");
    const profile = path.join(home, "profiles", "web");
    const packageName = "acceptcat-task-context";
    const source = path.join(home, packageName);
    const installed = path.join(profile, "node_modules", packageName);
    await mkdir(profile, { recursive: true });
    const other = path.join(root, "other-plugin");
    await mkdir(other);
    await writeFile(path.join(other, "package.json"), JSON.stringify({ name: "other-plugin", version: "1.0.0" }));
    const profileManifest = path.join(profile, "package.json");
    await writeFile(path.join(profile, "pnpm-workspace.yaml"), `nodeLinker: ${nodeLinker}\n`);
    const profileSettings = { bundles: ["other-plugin"], custom: "preserve" };
    await writeFile(profileManifest, JSON.stringify({
      name: "synthetic-profile", private: true,
      dependencies: { "other-plugin": "link:" + other.replaceAll("\\", "/") }, dsh: { profile: profileSettings },
    }));
    const retained = path.join(home, "session-history.json");
    await writeFile(retained, "synthetic existing session");
    const env = { ...process.env, pnpm_config_store_dir: path.join(root, "store") };
    const installation = { exports: {} };
    let failRepair = false;
    vm.runInNewContext(compiled.outputFiles[0].text, { module: installation, exports: installation.exports,
      require: id => id === "node:child_process" ? { spawn: (...args) => {
        if (!failRepair || existsSync(installed)) return require(id).spawn(...args);
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        queueMicrotask(() => child.emit("close", 1));
        return child;
      } } : require(id), process: { platform: process.platform, env } });
    const built = await esbuild.build({
      entryPoints: [path.resolve(client, "../../integrations/deepseek-harness/desktop/account-profile.ts")],
      bundle: true, platform: "node", format: "cjs", write: false,
    });
    const module = { exports: {} };
    vm.runInNewContext(built.outputFiles[0].text, { module, exports: module.exports, require, process });
    const gateway = { baseURL: "http://127.0.0.1:1", protocol: "openai-completions", model: "fixture", maxTokens: 1000 };
    const prepare = avatar => module.exports.prepareAccountProfile(home, gateway, avatar);
    const reconcile = () => installation.exports.ensureTaskContextPlugin({ runtime, home });
    const omitted = ["task-context.mjs", "word-template.mjs", "research-skills.mjs"];
    const manifestAt = async directory => JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
    const assertComplete = async () => {
      const manifest = await manifestAt(source);
      for (const name of ["package.json", ...manifest.files])
        assert.deepEqual(await readFile(path.join(installed, name)), await readFile(path.join(source, name)), name);
      return manifest.version;
    };
    await prepare();
    const original = await manifestAt(source);
    for (const name of omitted) await rm(path.join(source, name));
    const pnpm = path.join(runtime, "resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs");
    const installLegacy = () => promisify(execFile)(path.join(runtime, "DeepSeek Harness.exe"),
      ["--expose-internals", pnpm, "add", `${packageName}@file:${source}`, "--offline", "--ignore-scripts"],
      { cwd: profile, env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true });
    await installLegacy();
    await installLegacy();
    assert.equal((await manifestAt(installed)).version, original.version);
    for (const name of omitted) assert.equal(existsSync(path.join(installed, name)), false);
    await prepare();
    assert.equal((await reconcile()).changed, true);
    assert.equal(await assertComplete(), original.version);
    assert.equal((await import(pathToFileURL(path.join(installed, "index.mjs")).href)).name, packageName);
    assert.equal((await reconcile()).changed, false);

    const brokenModule = path.join(installed, "research-skills.mjs");
    await rm(brokenModule);
    await writeFile(brokenModule, "// truncated");
    assert.equal((await reconcile()).changed, true);
    assert.equal(await assertComplete(), original.version);

    const files = ["package.json", ...original.files];
    const previous = await Promise.all(files.map(name => readFile(path.join(installed, name))));
    await prepare("data:image/png;base64,synthetic");
    assert.equal((await manifestAt(installed)).version, original.version);
    if (nodeLinker === "hoisted") {
      failRepair = true;
      await assert.rejects(reconcile, /pnpm 退出码 1/);
      failRepair = false;
      assert.deepEqual(await Promise.all(files.map(name => readFile(path.join(installed, name)))), previous);
      assert(!(await readdir(profile)).some(name => name.startsWith(".deepchat-context-")));
    }
    assert.equal((await reconcile()).changed, true);
    assert.notEqual(await assertComplete(), original.version);
    assert.equal((await reconcile()).changed, false);
    assert.equal(await readFile(retained, "utf8"), "synthetic existing session");
    const profileAfter = JSON.parse(await readFile(profileManifest, "utf8"));
    assert.deepEqual(profileAfter.dsh.profile, profileSettings);
    assert.equal(profileAfter.dependencies["other-plugin"], "link:" + other.replaceAll("\\", "/"));
    assert.match(await readFile(path.join(profile, "pnpm-lock.yaml"), "utf8"), /file:\.\.\/\.\.\/acceptcat-task-context/);
  });
}

for (const scenario of ["installed 0.3.1", "previous failed upgrade", "unmodified upstream 0.7.2",
  "upstream installed through a Windows path alias", "upstream installed in a different virtual store"]) {
  const separateStore = scenario === "upstream installed in a different virtual store";
  const title = separateStore ? "keeps a distinct pnpm virtual store intact when refusing the upgrade"
    : `real bundled pnpm installs the compatible research plugin offline (${scenario})`;
  test(title,
    { skip: process.platform !== "win32", timeout: 60000 }, async t => {
      assert(existsSync(path.join(runtime, "DeepSeek Harness.exe")), "stage the pinned DSH before running upgrade checks");
      assert(existsSync(tarball), "stage the pinned plugin before running upgrade checks");
      const root = await mkdtemp(path.join(os.tmpdir(), "acceptcat-plugin-upgrade-"));
      const home = path.join(root, "home"), profile = path.join(home, "profiles/web");
      const other = path.join(root, "other-plugin"), otherSpec = "link:" + other.replaceAll("\\", "/");
      const throughAlias = scenario === "upstream installed through a Windows path alias";
      const fromUpstream = scenario === "unmodified upstream 0.7.2" || throughAlias || separateStore;
      const children = [], output = [];
      t.after(async () => {
        for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
        assert.equal(path.dirname(await realpath(root)), await realpath(os.tmpdir()));
        assert(path.basename(root).startsWith("acceptcat-plugin-upgrade-"));
        await rm(root, { recursive: true, force: true });
      });
      await mkdir(profile, { recursive: true }); await mkdir(other, { recursive: true });
      await writeFile(path.join(other, "package.json"), JSON.stringify({ name: "synthetic-other-plugin", version: "1.2.3" }));
      const bundles = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "synthetic-other-plugin", name];
      await writeFile(path.join(profile, "package.json"), JSON.stringify({ name: "synthetic-legacy-profile", private: true,
        dependencies: { [name]: fromUpstream ? `file:${upstream.replaceAll("\\", "/")}` : "github:luoyan96/dsh-research-workbench",
          "synthetic-other-plugin": otherSpec },
        dsh: { profile: { bundles, retainedSetting: "synthetic preference" } } }));
      const sentinels = [path.join(profile, "cordis.patch.yml"), path.join(home, "session-history.json"), path.join(root, "research-original.docx")];
      for (const file of sentinels) await writeFile(file, "synthetic retained bytes: " + path.basename(file));
      const before = await Promise.all(sentinels.map(file => readFile(file)));
      const env = { npm_config_store_dir: path.join(root, "empty-store") };
      for (const key of ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "COMSPEC", "PATHEXT"]) {
        const actual = Object.keys(process.env).find(n => n.toLowerCase() === key.toLowerCase());
        if (actual) env[actual] = process.env[actual];
      }
      if (fromUpstream) {
        assert(existsSync(upstream), "stage the verified upstream plugin before running same-version upgrade checks");
        const pnpm = path.join(runtime, "resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs");
        const alias = path.join(root, "home alias");
        if (throughAlias) await symlink(home, alias, "junction");
        const storeArguments = separateStore ? ["--virtual-store-dir", path.join(root, "custom-store")] : [];
        await promisify(execFile)(path.join(runtime, "DeepSeek Harness.exe"),
          ["--expose-internals", pnpm, "install", "--offline", "--ignore-scripts", ...storeArguments],
          { cwd: throughAlias ? path.join(alias, "profiles/web") : profile, env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true });
        const plain = JSON.parse(await readFile(path.join(profile, "node_modules", name, "package.json"), "utf8"));
        assert.equal(plain.version, bundled.version);
        assert.equal(plain.deepchatCompatibility, undefined);
        if (throughAlias) {
          const modulesManifest = path.join(profile, "node_modules", ".modules.yaml");
          const metadata = JSON.parse(await readFile(modulesManifest, "utf8"));
          metadata.virtualStoreDir = path.join(alias, "profiles/web/node_modules/.pnpm");
          await writeFile(modulesManifest, JSON.stringify(metadata));
        }
      } else {
        // Public old dependency metadata, never copied from a person's profile.
        const oldModule = path.join(profile, "node_modules", ...(scenario === "previous failed upgrade" ? [".ignored"] : []), name);
        await mkdir(oldModule, { recursive: true });
        await writeFile(path.join(oldModule, "package.json"), JSON.stringify({ name, version: "0.3.1" }));
        await writeFile(path.join(profile, "pnpm-lock.yaml"), `lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: false\n  excludeLinksFromLockfile: false\nimporters:\n  .:\n    dependencies:\n      ${name}:\n        specifier: github:luoyan96/dsh-research-workbench\n        version: ${oldRef}\n      synthetic-other-plugin:\n        specifier: ${JSON.stringify(otherSpec)}\n        version: ${JSON.stringify(otherSpec)}\npackages:\n  ${name}@${oldRef}:\n    resolution: {tarball: ${oldRef}}\n    version: 0.3.1\nsnapshots:\n  ${name}@${oldRef}: {}\n`);
      }
      const module = { exports: {} };
      vm.runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, process: { env, platform: process.platform },
        require: id => id === "node:child_process" ? { spawn: (...args) => {
          const child = require(id).spawn(...args); children.push(child);
          child.stdout.on("data", b => output.push(b.toString())); child.stderr.on("data", b => output.push(b.toString()));
          return child;
        } } : require(id) });
      if (separateStore) {
        await mkdir(path.join(profile, "node_modules/.pnpm"), { recursive: true });
        const files = [path.join(profile, "node_modules/.modules.yaml"), path.join(profile, "package.json"), ...sentinels];
        const snapshots = await Promise.all(files.map(file => readFile(file)));
        await assert.rejects(module.exports.ensureResearchPlugin({ runtime, home, tarball }), /退出码 1/);
        assert.match(output.join(""), /ERR_PNPM_UNEXPECTED_VIRTUAL_STORE/);
        assert.deepEqual(await Promise.all(files.map(file => readFile(file))), snapshots);
        return;
      }
      const result = await module.exports.ensureResearchPlugin({ runtime, home, tarball }).catch(error => {
        t.diagnostic(output.join(""));
        throw error;
      });
      assert.equal(result.changed, true); assert.equal(result.version, bundled.version);
      const manifest = JSON.parse(await readFile(path.join(profile, "package.json"), "utf8"));
      assert.match(manifest.dependencies[name], /^file:/); assert.equal(manifest.dependencies["synthetic-other-plugin"], otherSpec);
      assert.deepEqual(manifest.dsh.profile, { bundles, retainedSetting: "synthetic preference" });
      const installed = JSON.parse(await readFile(path.join(profile, "node_modules", name, "package.json"), "utf8"));
      assert.equal(installed.version, bundled.version);
      assert.equal(installed.deepchatCompatibility, "cordis-root-symbol");
      const browser = await readFile(path.join(profile, "node_modules", name, "lib/client.js"), "utf8");
      assert.match(browser, /__DSH_WORKBENCH_LITERATURE__/);
      assert.match(browser, /dsh-workbench-literature-reset/);
      assert.equal(JSON.parse(await readFile(path.join(profile, "node_modules/synthetic-other-plugin/package.json"), "utf8")).version, "1.2.3");
      assert(!(await readFile(path.join(profile, "pnpm-lock.yaml"), "utf8")).includes(oldRef));
      const after = await Promise.all(sentinels.map(file => readFile(file)));
      after.forEach((bytes, i) => assert(bytes.equals(before[i])));
      const repeat = await module.exports.ensureResearchPlugin({ runtime, home, tarball });
      assert.equal(repeat.changed, false); assert.equal(children.length, 1);
      t.diagnostic("Real bundled pnpm; isolated store; --offline; other plugin, configuration, session and material sentinels preserved.");
    });
}
