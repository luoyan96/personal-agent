import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * The research plugin ships inside the installer and is installed through DSH's
 * own package manager, so the profile stays DSH's: pnpm writes the manifest and
 * lockfile, and we only add the bundle name DSH needs to load it.
 */
export const researchPlugin = {
  name: "dsh-research-workbench",
  version: "0.7.2",
  tarball: "dsh-research-workbench-0.7.2-deepchat-cordis.tgz",
};
const researchCompatibility = "cordis-root-symbol";
const originalResearchTree = "4a6a082c6260afbac2a3cc16fabe5b2f5bf6d272d8da0703d7ed2a76af54ac33";

/** Private learned material is scoped to the supplied account's stock embedded DSH profile. */
export async function allowsPrivateWorkbenchMethods(home: string) {
  try {
    const profile = path.join(home, 'profiles', 'web');
    const read = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
    const manifest = await read(path.join(profile, 'package.json'));
    const bundles = manifest.dsh?.profile?.bundles;
    const official = new Set(['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', researchPlugin.name]);
    if (!Array.isArray(bundles) || !bundles.every(name => official.has(name))) return false;
    const packages = new Set(['acceptcat-task-context', researchPlugin.name]);
    for (const field of ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies']) {
      if (Object.keys(manifest[field] ?? {}).some(name => !packages.has(name))) return false;
    }
    const modules = path.join(profile, 'node_modules');
    const [source, installed] = await Promise.all([
      read(path.join(home, 'acceptcat-task-context', 'package.json')),
      read(path.join(modules, 'acceptcat-task-context', 'package.json')),
    ]);
    if (installed.name !== 'acceptcat-task-context' || installed.version !== source.version) return false;
    if (bundles.includes(researchPlugin.name) || manifest.dependencies?.[researchPlugin.name]) {
      const research = await read(path.join(modules, researchPlugin.name, 'package.json'));
      if (research.name !== researchPlugin.name || research.version !== researchPlugin.version ||
          research.deepchatCompatibility !== researchCompatibility) return false;
    }
    return true;
  } catch { return false; }
}

type EnsureResult = { changed: boolean; version?: string; reason?: string };

async function normalizePnpmVirtualStore(profile: string) {
  const modules = await realpath(path.join(profile, "node_modules")).catch(() => undefined);
  if (!modules) return;
  const manifest = path.join(modules, ".modules.yaml");
  const info = await lstat(manifest).catch(() => undefined);
  if (!info?.isFile()) return;
  const before = await readFile(manifest, "utf8");
  let metadata;
  try {
    // DSH's bundled pnpm 11 writes JSON in this file. Leave older layouts to pnpm.
    metadata = JSON.parse(before);
  } catch {
    return;
  }
  const recorded = metadata?.virtualStoreDir;
  const expected = path.join(modules, ".pnpm");
  if (typeof recorded !== "string" || !path.isAbsolute(recorded) || !path.relative(recorded, expected)) return;
  // pnpm compares the path strings, so a junction, short name or extended path
  // may look like a different store. Resolve both before changing its metadata.
  const [recordedStore, expectedStore] = await Promise.all([recorded, expected].map(file => realpath(file).catch(() => undefined)));
  if (!recordedStore || !expectedStore || path.relative(recordedStore, expectedStore)) return;
  const temporary = `${manifest}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ ...metadata, virtualStoreDir: expected }, null, 2), { flag: "wx" });
    if (await readFile(manifest, "utf8") === before) await rename(temporary, manifest);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function runPnpm(runtime: string, profile: string, args: string[]) {
  const pnpm = path.join(runtime, "resources", "runtime", "primary-runtime", "dependencies", "pnpm", "bin", "pnpm.mjs");
  if (!existsSync(pnpm)) throw Error("这个 DSH 版本没有内置 pnpm，暂时无法安装插件。");
  const cwd = process.platform === "win32" ? await realpath(profile) : profile;
  if (process.platform === "win32") await normalizePnpmVirtualStore(cwd);
  return new Promise<void>((resolve, reject) => {
    // DSH runs pnpm through its own Electron binary; reuse that instead of
    // requiring a system Node or pnpm.
    const child = spawn(path.join(runtime, "DeepSeek Harness.exe"), ["--expose-internals", pnpm, ...args], {
      cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += String(chunk)));
    child.stderr.on("data", (chunk) => (output += String(chunk)));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(Error(`pnpm 退出码 ${code}：${output.trim().slice(-400)}`)),
    );
  });
}

async function installedResearchPlugin(profile: string) {
  try {
    const manifest = JSON.parse(await readFile(path.join(profile, "node_modules", researchPlugin.name, "package.json"), "utf8"));
    if (typeof manifest.version !== "string") throw Error("已安装科研插件缺少版本号。");
    return { version: manifest.version as string, compatibility: manifest.deepchatCompatibility as unknown };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw Error("无法核对已安装科研插件的版本，已保留现有插件，请在插件管理中检查。");
  }
}

/** Compare the complete installed package against the verified upstream tarball before replacing the same version. */
async function hasOriginalResearchFiles(directory: string) {
  const hash = createHash("sha256");
  async function fingerprint(folder: string, prefix: string): Promise<boolean> {
    const entries = await readdir(folder, { withFileTypes: true });
    entries.sort((left, right) => left.name === right.name ? 0 : left.name < right.name ? -1 : 1);
    for (const entry of entries) {
      const location = path.join(folder, entry.name), relative = prefix + entry.name;
      if (entry.isDirectory()) {
        if (!(await fingerprint(location, relative + "/"))) return false;
      } else {
        if (!entry.isFile()) return false;
        const file = createHash("sha256");
        for await (const chunk of createReadStream(location)) file.update(chunk);
        hash.update(relative).update("\0").update(file.digest("hex"));
      }
    }
    return true;
  }
  return await fingerprint(directory, "") && hash.digest("hex") === originalResearchTree;
}

// Compare against our stable bundled release. A newer independently installed
// release (including a newer prerelease) must survive a DeepChat restart.
function olderThanBundled(current: string, bundled: string) {
  const parsed = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(current);
  if (!parsed) throw Error("科研插件版本无法比较，已保留现有插件，请在插件管理中检查。");
  const target = bundled.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) {
    const value = BigInt(parsed[i + 1]);
    if (value !== target[i]) return value < target[i];
  }
  return parsed[4] !== undefined;
}

/**
 * Installs the bundled plugin when it is missing or older, then makes sure the
 * profile lists it as a bundle. A profile that DSH has not created yet is left
 * alone: DSH writes it on first start and we try again afterwards.
 */
export async function ensureResearchPlugin(input: {
  runtime: string;
  home: string;
  tarball: string;
}): Promise<EnsureResult> {
  const profile = path.join(input.home, "profiles", "web");
  const manifestPath = path.join(profile, "package.json");
  if (!existsSync(manifestPath)) return { changed: false, reason: "profile 尚未创建" };
  if (!existsSync(input.tarball)) return { changed: false, reason: "安装包内没有插件文件" };
  let current = await installedResearchPlugin(profile);
  const bundled = researchPlugin.version;
  const needsCompatibility = current?.version === bundled && current.compatibility === undefined
    && await hasOriginalResearchFiles(path.join(profile, "node_modules", researchPlugin.name));
  let changed = false;
  if (current === undefined || olderThanBundled(current.version, bundled) || needsCompatibility) {
    // Name the dependency explicitly: a bare file: argument makes pnpm 11 try
    // to restore an existing GitHub dependency before replacing it, which fails
    // offline even though the replacement tarball is already in the installer.
    await runPnpm(input.runtime, profile, ["add", `${researchPlugin.name}@file:${input.tarball}`, "--offline", "--ignore-scripts"]);
    current = await installedResearchPlugin(profile);
    if (current?.version !== bundled || current.compatibility !== researchCompatibility)
      throw Error(`科研插件安装结果与内置 ${bundled} 不一致，请重试或在插件管理中检查。`);
    changed = true;
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const bundles: string[] = manifest?.dsh?.profile?.bundles ?? [];
  if (!Array.isArray(bundles) || bundles.some((bundle) => typeof bundle !== "string"))
    throw Error("科研插件列表格式异常，已保留原配置，请在插件管理中检查。");
  if (!bundles.includes(researchPlugin.name)) {
    manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles: [...bundles, researchPlugin.name] } };
    await mkdir(profile, { recursive: true });
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2));
    changed = true;
  }
  return { changed, version: current.version };
}

/** Reconcile the app-owned extension using the same pnpm store and profile as DSH. */
export async function ensureTaskContextPlugin(input: { runtime: string; home: string }): Promise<EnsureResult> {
  const profile = path.join(input.home, "profiles", "web");
  if (!existsSync(path.join(profile, "package.json"))) return { changed: false, reason: "profile 尚未创建" };
  const name = "acceptcat-task-context";
  const directory = path.join(input.home, name);
  const installed = path.join(profile, "node_modules", name);
  const manifest = await readFile(path.join(directory, "package.json"));
  const source = JSON.parse(manifest.toString("utf8"));
  if (source.name !== name || typeof source.version !== "string" || !Array.isArray(source.files) ||
      source.files.length === 0 || source.files.some((file: unknown) => typeof file !== "string" || !/^[\w-]+\.mjs$/.test(file))) {
    throw Error("无法核验工作台连接扩展的安装清单，请重试连接。");
  }
  const expected = await Promise.all(source.files.map(async (file: string) =>
    [file, await readFile(path.join(directory, file))] as const));
  expected.unshift(["package.json", manifest]);
  async function matchesSource() {
    for (const [file, content] of expected) {
      try {
        if (!content.equals(await readFile(path.join(installed, file)))) return false;
      } catch (error) {
        if (["ENOENT", "ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
        throw error;
      }
    }
    return true;
  }
  if (await matchesSource()) return { changed: false, version: source.version };
  const add = () => runPnpm(input.runtime, profile, ["add", `${name}@file:${directory}`, "--offline", "--ignore-scripts"]);
  await add();
  if (!(await matchesSource())) {
    const installationError = () => Error("无法核验工作台连接扩展的已安装文件，请重试连接。");
    const profileManifest = JSON.parse(await readFile(path.join(profile, "package.json"), "utf8"));
    const dependency = profileManifest.dependencies?.[name];
    const installedEntry = await lstat(installed).catch(() => undefined);
    if (!installedEntry?.isDirectory() || typeof dependency !== "string" || !dependency.startsWith("file:") ||
        path.relative(await realpath(profile), await realpath(path.dirname(installed))) !== "node_modules" ||
        path.relative(await realpath(directory), await realpath(path.resolve(profile, dependency.slice(5))))) {
      throw installationError();
    }

    // Hoisted pnpm can report success while retaining an existing directory for
    // the same file dependency. Move only the verified app-owned installation
    // aside so pnpm materializes the package again in its normal location.
    const rollback = await mkdtemp(path.join(profile, ".deepchat-context-"));
    const previous = path.join(rollback, name);
    let preserveRollback = false;
    try {
      await rename(installed, previous);
      preserveRollback = true;
      try {
        await add();
        if (!(await matchesSource())) throw installationError();
      } catch (error) {
        await rename(installed, path.join(rollback, "unverified")).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        });
        await rename(previous, installed);
        preserveRollback = false;
        throw error;
      }
      preserveRollback = false;
    } finally {
      if (!preserveRollback) await rm(rollback, { recursive: true, force: true }).catch(() => {});
    }
  }
  return { changed: true, version: source.version };
}
