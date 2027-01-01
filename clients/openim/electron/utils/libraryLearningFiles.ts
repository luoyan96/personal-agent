import { createHash } from "node:crypto";
import { constants, promises as fs, type Stats } from "node:fs";
import path from "node:path";
import { excludedLocalName, learningPdfByteLimit, localFolderLimits } from "./localFolder";
import { insideRoot, resolveInRoot } from "./localLibrary";
import type { IsolatedDocumentKind, IsolatedDocumentResult } from "./localFolderParser";

export const learningFolderLimits = {
  files: 200,
  entries: 10000,
  depth: 12,
  scanMs: 6000,
  textChars: 24000,
};

const textExtensions = new Set([".txt", ".md", ".csv", ".tsv", ".json"]);
const documentExtensions = new Map<string, IsolatedDocumentKind>([
  [".doc", "learning-word"], [".docx", "learning-word"],
  [".pdf", "learning-pdf"], [".pptx", "learning-pptx"], [".xlsx", "learning-xlsx"],
]);
const imageExtensions = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tiff", ".tif"]);
const legacyExtensions = new Set([".xls", ".ppt", ".rtf"]);
type LearningFileKind = "text" | "image" | "legacy" | IsolatedDocumentKind;

const idFor = (value: string) => createHash("sha256").update(value).digest("hex");
export const learningExtractionVersion = 7;
const rootStamp = (info: Stats) => `${info.dev}:${info.ino}:${info.birthtimeMs}`;
const fileStamp = (info: Stats) =>
  `${rootStamp(info)}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
const safeName = (name: string) => !!name.trim() && !/^[.]{1,2}$/.test(name.trim()) &&
  !/[\\/:\x00-\x1f\x7f]/.test(name) && !excludedLocalName(name);

export type LearningFolder = { root: string; identity: string; name: string };
export type LearningFile = {
  id: string;
  relativePath: string;
  kind: LearningFileKind;
  stamp: string;
  size: number;
};
export type LearningExcerpt = {
  id: string;
  relativePath: string;
  revision: string;
  originalDigest?: string;
  text: string;
  truncated?: boolean;
};

export class LearningScanLimitError extends Error {}
export class LearningFolderUnavailableError extends Error {}

export async function authorizeLearningFolder(
  chosen: string,
  userData: string,
  owner: string,
  home: string,
): Promise<LearningFolder> {
  const info = await fs.lstat(chosen);
  const root = await fs.realpath(chosen);
  const profile = await fs.realpath(userData);
  const allowed = path.join(profile, "personal-files", owner, "myfiles");
  const name = path.basename(root);
  if (!info.isDirectory() || info.isSymbolicLink() || !name || !safeName(name) || name.length > 200 ||
      path.relative(chosen, root) ||
      !path.relative(root, home) || insideRoot(root, home) ||
      !path.relative(root, profile) || insideRoot(root, profile) ||
      (insideRoot(profile, root) && path.relative(allowed, root) && !insideRoot(allowed, root))) {
    throw new Error("请选择一个普通的资料子文件夹。");
  }
  if (rootStamp(await fs.lstat(root)) !== rootStamp(info))
    throw new Error("所选文件夹已经变化，请重新选择。");
  return { root, identity: rootStamp(info), name };
}

async function verifyFolder(folder: LearningFolder) {
  const info = await fs.lstat(folder.root).catch(error => {
    if (["ENOENT", "ENOTDIR", "ENODEV"].includes((error as NodeJS.ErrnoException).code ?? ""))
      throw new LearningFolderUnavailableError("本机暂时无法访问授权文件夹。请核对文件夹或磁盘连接后刷新。");
    throw error;
  });
  if (!info.isDirectory() || info.isSymbolicLink() || rootStamp(info) !== folder.identity ||
      path.relative(folder.root, await fs.realpath(folder.root))) {
    throw new Error("资料文件夹已移动或替换。请撤回旧授权，再选择当前文件夹。");
  }
}

async function verifiedPath(folder: LearningFolder, file: string) {
  await verifyFolder(folder);
  const relative = path.relative(folder.root, file);
  const components = relative.split(path.sep);
  const absolute = resolveInRoot(folder.root, relative);
  let current = folder.root;
  let info: Stats | undefined;
  for (const component of components) {
    if (!safeName(component) || component === "..") throw new Error("资料路径无效。");
    current = path.join(current, component);
    info = await fs.lstat(current);
    if (info.isSymbolicLink()) throw new Error("资料路径包含链接。");
  }
  if (path.relative(absolute, await fs.realpath(absolute))) throw new Error("资料路径已经变化。");
  return info!;
}

function fileKind(name: string): LearningFileKind | undefined {
  const ext = path.extname(name).toLowerCase();
  return documentExtensions.get(ext) ??
    (textExtensions.has(ext) ? "text" : imageExtensions.has(ext) ? "image" : legacyExtensions.has(ext) ? "legacy" : undefined);
}

export async function scanLearningFolder(folder: LearningFolder, signal: AbortSignal) {
  await verifyFolder(folder);
  const started = Date.now();
  const files: LearningFile[] = [];
  let visited = 0;
  let skipped = 0;
  const visit = async (directory: string, depth: number) => {
    if (directory !== folder.root && !(await verifiedPath(folder, directory)).isDirectory())
      throw new Error("资料目录已经变化。");
    const handle = await fs.opendir(directory);
    for await (const entry of handle) {
      signal.throwIfAborted();
      if (++visited > learningFolderLimits.entries || Date.now() - started > learningFolderLimits.scanMs)
        throw new LearningScanLimitError("资料目录扫描达到上限，请选择范围更小的文件夹。");
      if (!safeName(entry.name) || entry.isSymbolicLink() || entry.name.startsWith("~$")) {
        skipped++;
        continue;
      }
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (depth >= learningFolderLimits.depth)
          throw new LearningScanLimitError("资料目录层级过深，请选择范围更小的文件夹。");
        await visit(absolute, depth + 1);
        continue;
      }
      const kind = fileKind(entry.name);
      if (!entry.isFile() || !kind) {
        skipped++;
        continue;
      }
      const relativePath = path.relative(folder.root, absolute).split(path.sep).join("/");
      if (relativePath.length > 512)
        throw new LearningScanLimitError("有资料的相对路径超过 512 个字符，请缩短路径后刷新。");
      const info = await verifiedPath(folder, absolute);
      if (!info.isFile() || info.nlink !== 1) {
        skipped++;
        continue;
      }
      if (files.length >= learningFolderLimits.files)
        throw new LearningScanLimitError(`每个学习来源最多包含 ${learningFolderLimits.files} 个资料文件，请选择范围更小的文件夹。`);
      files.push({ id: idFor(relativePath), relativePath, kind, stamp: fileStamp(info), size: info.size });
    }
  };
  await visit(folder.root, 0);
  await verifyFolder(folder);
  return { files: files.sort((a, b) => a.relativePath.localeCompare(b.relativePath)), skipped };
}

function verifyFileStamp(info: Stats, file: LearningFile) {
  if (!info.isFile() || info.nlink !== 1 || fileStamp(info) !== file.stamp)
    throw new Error("文件在读取期间变化，将在下次扫描重试。");
}

export async function verifyLearningFiles(folder: LearningFolder, files: LearningFile[], signal: AbortSignal) {
  for (const file of files) {
    signal.throwIfAborted();
    verifyFileStamp(await verifiedPath(folder, resolveInRoot(folder.root, file.relativePath)), file);
  }
}

export async function resolveLearningSourceFile(folder: LearningFolder, relativePath: string, expectedStamp?: string) {
  const absolute = resolveInRoot(folder.root, relativePath);
  const info = await verifiedPath(folder, absolute);
  if (!info.isFile() || info.nlink !== 1 || (expectedStamp && fileStamp(info) !== expectedStamp))
    throw new Error("资料已移动或替换。");
  return absolute;
}

type Parse = (bytes: Uint8Array, kind: IsolatedDocumentKind, signal: AbortSignal) => Promise<IsolatedDocumentResult>;
type Ocr = (bytes: Buffer, format: "image" | "pdf", signal: AbortSignal, pages?: number[]) => Promise<IsolatedDocumentResult>;

export async function extractLearningFile(
  folder: LearningFolder,
  file: LearningFile,
  parse: Parse,
  ocr: Ocr,
  signal: AbortSignal,
  originalFingerprint = true,
): Promise<LearningExcerpt> {
  const bytes = await readLearningBytes(folder, file, signal);
  const extracted = await extractLearningBytes(folder, file, bytes, createHash("sha256").update(bytes).digest("hex"), parse, ocr, signal);
  if (originalFingerprint) return extracted;
  const { originalDigest: _originalDigest, ...legacy } = extracted;
  return { ...legacy, revision: legacyLearningRevision(extracted) };
}

async function readLearningBytes(folder: LearningFolder, file: LearningFile, signal: AbortSignal) {
  if (file.kind === "legacy") throw new Error("请将这份旧式 Office 资料另存为 DOCX、PPTX 或 XLSX。");
  if (!file.size) throw new Error("文件为空。");
  const byteLimit = file.kind === "learning-pdf" ? learningPdfByteLimit
    : file.kind === "text" ? localFolderLimits.textBytes : localFolderLimits.pdfBytes;
  if (file.size > byteLimit)
    throw new Error(`文件超过本机提取大小上限（${byteLimit / 1024 / 1024} MiB）。`);
  const absolute = resolveInRoot(folder.root, file.relativePath);
  const verify = (info: Stats) => verifyFileStamp(info, file);
  verify(await verifiedPath(folder, absolute));
  const handle = await fs.open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let bytes: Buffer;
  try {
    verify(await handle.stat());
    verify(await verifiedPath(folder, absolute));
    bytes = Buffer.alloc(file.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, Math.min(65536, bytes.length - offset), offset);
      if (!bytesRead) throw new Error("文件在读取期间变化，将在下次扫描重试。");
      offset += bytesRead;
    }
    verify(await handle.stat());
  } finally {
    await handle.close();
  }
  verify(await verifiedPath(folder, absolute));
  signal.throwIfAborted();
  return bytes;
}

async function extractLearningBytes(
  folder: LearningFolder, file: LearningFile, bytes: Buffer, originalDigest: string, parse: Parse, ocr: Ocr, signal: AbortSignal,
): Promise<LearningExcerpt> {
  if (file.kind === "legacy") throw new Error("请将这份旧式 Office 资料另存为 DOCX、PPTX 或 XLSX。");
  let extracted;
  if (file.kind === "text") {
    try {
      extracted = { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
      throw new Error("文本编码无法读取，请另存为 UTF-8。");
    }
    if (/[\x00-\x08\x0b\x0e-\x1f]/.test(extracted.text)) throw new Error("文件含有不可读取的二进制数据。");
  } else if (file.kind === "image") {
    extracted = await ocr(bytes, "image", signal);
  } else {
    extracted = await parse(bytes, file.kind, signal);
    if (extracted.ocrPages?.length) {
      const scanned = await ocr(bytes, "pdf", signal, extracted.ocrPages);
      const pages = extracted.pages && scanned.pages
        ? [...extracted.pages, ...scanned.pages].sort((a, b) => a.page - b.page)
        : undefined;
      extracted = {
        text: (pages?.map(page => page.text) ?? [scanned.text, extracted.text]).filter(Boolean).join("\n\n"),
        truncated: extracted.truncated || scanned.truncated || !scanned.text.trim(),
      };
    }
  }
  await verifyLearningFiles(folder, [file], signal);
  const text = extracted.text.replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0e-\x1f]/g, "")
    .split(folder.root).join("[本地资料目录]")
    .split(folder.root.split(path.sep).join("/")).join("[本地资料目录]")
    .trim();
  if (!text) throw new Error("文件未提取到可学习的文字。");
  const truncated = extracted.truncated || text.length > learningFolderLimits.textChars;
  const excerpt = text.slice(0, learningFolderLimits.textChars).replace(/[\ud800-\udbff]$/, "");
  return {
    id: file.id, relativePath: file.relativePath,
    revision: idFor(JSON.stringify([learningExtractionVersion, originalDigest, excerpt, Boolean(truncated)])),
    originalDigest,
    text: excerpt, ...(truncated ? { truncated } : {}),
  };
}

const legacyLearningRevision = (excerpt: LearningExcerpt) =>
  idFor(JSON.stringify([6, excerpt.text, Boolean(excerpt.truncated)]));

/** Reopen the enrolled original only while its file stamp and extract match. */
export async function readLearningOriginal(
  folder: LearningFolder,
  checkpoint: { relativePath: string; revision: string; stamp: string },
  parse: Parse,
  ocr: Ocr,
  signal: AbortSignal,
  validatedExtracts?: Map<string, LearningExcerpt>,
) {
  const { relativePath, revision, stamp } = checkpoint;
  const kind = fileKind(relativePath);
  if (!kind) throw new Error("学习资料格式不可用。");
  const info = await verifiedPath(folder, resolveInRoot(folder.root, relativePath));
  const file = { id: idFor(relativePath), relativePath, kind, stamp, size: info.size };
  verifyFileStamp(info, file);
  const bytes = await readLearningBytes(folder, file, signal);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const key = JSON.stringify([folder.root, relativePath, revision, sha256]);
  const extracted = validatedExtracts?.get(key) ?? await extractLearningBytes(folder, file, bytes, sha256, parse, ocr, signal);
  if (extracted.revision !== revision && legacyLearningRevision(extracted) !== revision) throw new Error("学习资料的提取修订已变化。");
  if (validatedExtracts && !validatedExtracts.has(key)) {
    if (validatedExtracts.size >= 24) validatedExtracts.delete(validatedExtracts.keys().next().value!);
    validatedExtracts.set(key, extracted);
  }
  return { ...extracted, revision, bytes, sha256 };
}
