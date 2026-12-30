// Third-party binaries the desktop build must ship. Every entry is pinned by
// version and SHA256: the build refuses a download it cannot verify, and an
// existing verified file is reused so repeat builds stay offline.
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readdirSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const tools = [
  {
    name: 'tectonic',
    version: '0.17.0',
    archive: 'zip',
    url: 'https://github.com/tectonic-typesetting/tectonic/releases/download/tectonic%400.17.0/tectonic-0.17.0-x86_64-pc-windows-msvc.zip',
    sha256: 'f61ce51f0b0ade1015b7de7ef368541c5424e9756ecbd0d7af97d6d48030845f',
    // One 51.5 MB executable; the TeX bundle is fetched on demand at first compile.
    member: 'tectonic.exe',
    target: 'tools/tectonic',
  },
  {
    name: 'dsh-research-workbench',
    version: '0.7.2',
    archive: 'tgz',
    url: 'https://codeload.github.com/luoyan96/dsh-research-workbench/tar.gz/377ae6e14856bec73b203c991512f32239d5568f',
    sourceDigest: 'ebb6f53bcb9b6ce9b287e857dfa08c7f6ec0aaba255cbe3693f83ee1c8c22f34',
    upstreamPackageDigest: 'f92a792906757682b76cfa51369079329381eaa63ce2679d445719c975a00f11',
    sha256: '3cc177c9839b66d741d98fd4e23f677688b35e014008f81c23e8844de7cdfc3f',
    member: 'dsh-research-workbench-0.7.2-deepchat-cordis.tgz',
    target: 'tools/plugins',
  },
];

async function digest(file) {
  const hash = createHash('sha256');
  hash.update(await readFile(file));
  return hash.digest('hex');
}

// GitHub Releases 走 CDN，偶发 502/503/504 与连接中断。这类错误重试即可恢复；
// 4xx（除 429）说明 URL 或权限有问题，重试没有意义，直接失败。
// 优先用 curl：它自带 HTTP/1.1 回落、断点与 --retry-all-errors，比 fetch 更能扛住 CDN 抖动。
async function download(url, file) {
  try {
    await run('curl.exe', [
      '-fsSL',
      '--http1.1',
      '--retry', '2',
      '--retry-max-time', '180',
      '--retry-delay', '5',
      '--max-time', '120',
      '-o', file,
      url,
    ]);
    return;
  } catch (curlError) {
    if (curlError?.code !== 'ENOENT') console.log(`curl 下载失败，改用 fetch：${curlError?.message ?? curlError}`);
  }
  const attempts = 4;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
      if (!response.ok || !response.body) {
        const retryable = response.status >= 500 || response.status === 429;
        const error = Error(`下载失败 ${response.status}: ${url}`);
        Object.assign(error, { retryable });
        throw error;
      }
      await pipeline(Readable.fromWeb(response.body), createWriteStream(file));
      return;
    } catch (error) {
      const retryable = error?.retryable ?? true; // 网络中断与超时同样重试
      if (!retryable || attempt === attempts) throw error;
      await rm(file, { force: true });
      const wait = attempt * 5000;
      console.log(`下载重试 ${attempt}/${attempts - 1}（${wait}ms 后）：${error?.message ?? error}`);
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
}

async function adaptWorkbenchSource(staging, manifest) {
  const updater = path.join(staging, 'lib/workbench/updates.js');
  const text = await readFile(updater, 'utf8');
  const guard = "  if (typeof ctx.root?.plugin !== 'function' || typeof ctx.inject !== 'function') return;";
  const register = 'ctx.root.plugin(';
  if (text.split(guard).length !== 2 || text.split(register).length !== 2)
    throw Error('科研插件的 Cordis 兼容补丁与固定源码不匹配。');

  // Cordis exposes the root context through a symbol in the current Harness.
  const resolveRoot = "  const root = typeof ctx.constructor.root === 'symbol' ? ctx[ctx.constructor.root] : ctx.root;";
  await writeFile(updater, text.replace(guard, resolveRoot + '\n' + guard.replace('ctx.root', 'root'))
    .replace(register, 'root.plugin('));

  const papers = path.join(staging, 'lib/papers.js');
  const requestGate = await readFile(papers, 'utf8');
  const authorization = 'export function authorized(req, write = false, connection) {';
  const legacyGate = "  if (typeof connection?.requestRejection !== 'function') return false;";
  if (requestGate.split(authorization).length !== 2 || requestGate.split(legacyGate).length !== 2)
    throw Error('科研插件的连接授权补丁与固定源码不匹配。');
  // Required routes receive the host-authenticated peer as an argument.
  const routeRegistration = [
    'const admittedResearchPeers = new WeakMap();',
    'export function registerResearchRoute(server, route) {',
    "  return server.register({ ...route, auth: 'required', handler(req, res, peer) {",
    '    if (peer !== undefined) admittedResearchPeers.set(req, peer);',
    '    return route.handler(req, res);',
    '  } });',
    '}',
    '',
    '',
  ].join('\n');
  const admit = [
    '  const peer = admittedResearchPeers.get(req);',
    "  if (peer !== undefined) return peer?.principal?.kind === 'owner' && peer.signal?.aborted === false;",
    legacyGate,
  ].join('\n');
  await writeFile(papers, requestGate.replace(authorization, routeRegistration + authorization).replace(legacyGate, admit));

  const index = path.join(staging, 'lib/index.js');
  const routes = await readFile(index, 'utf8');
  const papersImport = "import { createPaperService } from './papers.js';";
  const handler = 'ctx.webServer.register({';
  if (routes.split(papersImport).length !== 2 || routes.split(handler).length !== 9)
    throw Error('科研插件的路由补丁与固定源码不匹配。');
  await writeFile(index, routes.replace(papersImport, "import { createPaperService, registerResearchRoute } from './papers.js';")
    .replaceAll(handler, 'registerResearchRoute(ctx.webServer, {'));

  manifest.deepchatCompatibility = 'cordis-root-symbol';
  await writeFile(path.join(staging, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
}

async function packPlugin(staging) {
  if (process.platform === 'win32') {
    await run('cmd.exe', ['/d', '/c', 'npm.cmd pack --ignore-scripts --silent'], { cwd: staging });
  } else {
    await run('npm', ['pack', '--ignore-scripts', '--silent'], { cwd: staging });
  }
}

async function unpack(entry, archive, destination, upstreamPackage) {
  if (entry.archive === 'tgz') {
    if (entry.sourceDigest) {
      // The pinned plugin commit includes its built JS and notices. Use its npm
      // files list so the installed profile gets the same layout as a release.
      const staging = await mkdtemp(path.join(os.tmpdir(), 'deepchat-plugin-pack-'));
      try {
        await run('tar', ['-xzf', archive, '--strip-components', '1', '-C', staging]);
        const manifest = JSON.parse(await readFile(path.join(staging, 'package.json'), 'utf8'));
        if (manifest.name !== entry.name || manifest.version !== entry.version)
          throw Error('科研插件源码版本与构建配置不匹配。');
        const packed = path.join(staging, `${entry.name}-${entry.version}.tgz`);
        if (upstreamPackage) {
          await packPlugin(staging);
          if (await digest(packed) !== entry.upstreamPackageDigest) throw Error('科研插件上游原包校验失败。');
          await copyFile(packed, upstreamPackage);
          await rm(packed);
          await adaptWorkbenchSource(staging, manifest);
        }
        await packPlugin(staging);
        if (await digest(packed) !== entry.sha256) throw Error('科研插件打包结果校验失败。');
        await copyFile(packed, path.join(destination, entry.member));
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
      return;
    }
    await copyFile(archive, path.join(destination, entry.member));
    return;
  }
  const staging = `${destination}.unpack`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  // bsdtar ships in System32 and exits non-zero when an entry cannot be written.
  // Expand-Archive can leave the member out and still exit 0, which surfaced later
  // as an unexplained ENOENT on the copy; the absolute path keeps Git's tar out of
  // the way, since GNU tar cannot read zip.
  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  await run(tar, ['-xf', archive, '-C', staging]);
  const extracted = path.join(staging, entry.member);
  if (!existsSync(extracted))
    throw Error(`${entry.name} 解包后缺少 ${entry.member}；解出内容：${readdirSync(staging).join(', ') || '空'}`);
  await copyFile(extracted, path.join(destination, entry.member));
  await rm(staging, { recursive: true, force: true });
}

/** Ensures every pinned tool is present and verified; returns the manifest path. */
export async function prepareTools(client) {
  const manifest = [];
  for (const entry of tools) {
    const destination = path.join(client, entry.target);
    const file = path.join(destination, entry.member);
    const cache = path.join(client, 'tools', '.cache', `${entry.name}-${entry.version}.${entry.archive}`);
    const upstreamPackage = entry.upstreamPackageDigest
      ? path.join(path.dirname(cache), `${entry.name}-${entry.version}-upstream.tgz`)
      : undefined;
    await mkdir(destination, { recursive: true });
    if (existsSync(file)) {
      if (entry.archive === 'tgz' && (await digest(file)) !== entry.sha256)
        throw Error(`${entry.name} 已有插件文件校验失败`);
      if (!upstreamPackage || (existsSync(upstreamPackage) && await digest(upstreamPackage) === entry.upstreamPackageDigest)) {
        manifest.push({ ...entry, path: `${entry.target}/${entry.member}` });
        continue;
      }
    }
    const downloadDigest = entry.sourceDigest || entry.sha256;
    if (!existsSync(cache) || (await digest(cache)) !== downloadDigest) {
      await mkdir(path.dirname(cache), { recursive: true });
      console.log(`Downloading ${entry.name} ${entry.version}…`);
      await rm(cache, { force: true });
      await download(entry.url, cache);
      const actual = await digest(cache);
      if (actual !== downloadDigest)
        throw Error(`${entry.name} 校验失败：期望 ${downloadDigest}，实际 ${actual}`);
    }
    await unpack(entry, cache, destination, upstreamPackage);
    const installed = await digest(file);
    if (entry.archive === 'tgz' && installed !== entry.sha256)
      throw Error(`${entry.name} 解包后校验失败`);
    manifest.push({ ...entry, path: `${entry.target}/${entry.member}` });
  }
  const file = path.join(client, 'tools', 'manifest.json');
  await writeFile(file, JSON.stringify(manifest.map(({ name, version, sha256, path: relative }) => ({ name, version, sha256, path: relative })), null, 2));
  return file;
}
