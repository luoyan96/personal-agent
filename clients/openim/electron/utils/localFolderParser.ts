import { inflateRawSync } from "node:zlib";
import { createRequire } from "node:module";
import type { LocalFolderFileKind } from "../../src/types/localFolder";
import { localFolderFail } from "./localFolder";

export type IsolatedDocumentKind = LocalFolderFileKind | "pptx" | "xlsx" |
  "learning-word" | "learning-pptx" | "learning-xlsx" | "learning-pdf";
export type IsolatedDocumentResult = {
  text: string;
  pageCount?: number;
  truncated?: boolean;
  ocrPages?: number[];
};
const officeEntities = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", '"'], ["apos", "'"]]);

function officeZip(bytes: Uint8Array) {
  const AdmZip = require("adm-zip");
  try {
    const zip = new AdmZip({ input: Buffer.from(bytes), readEntries: true });
    if (zip.getEntries().length > 500) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
    return zip;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("LOCAL_FOLDER_")) throw error;
    localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  }
}

function readOfficeXml(zip: ReturnType<typeof officeZip>, name: string) {
  try {
    const entry = zip.getEntry(name);
    if (!entry || entry.header.size > 2097152 || entry.header.compressedSize > 10485760)
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const compressed = entry.getCompressedData();
    const data = entry.header.method === 0 ? compressed
      : entry.header.method === 8 ? inflateRawSync(compressed, { maxOutputLength: 2097152 }) : null;
    if (!data || data.length !== entry.header.size) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(data);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    return xml;
  } catch { localFolderFail("LOCAL_FOLDER_PARSE_FAILED"); }
}

function decodeOfficeText(value: string) {
  return value.replace(/&([^;]+);/g, (_all, entity: string) => {
    const named = officeEntities.get(entity);
    if (named !== undefined) return named;
    const match = /^#(x[\da-f]+|\d+)$/i.exec(entity);
    if (!match) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const code = match[1].toLowerCase().startsWith("x") ? parseInt(match[1].slice(1), 16) : Number(match[1]);
    if (!Number.isInteger(code) || code < 1 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    return String.fromCodePoint(code);
  });
}

// These two formats use the fixed layouts of the automatic workbench exporters.
// Read their data without evaluating formulas, loading relationships or rendering.
function readWorkbenchOffice(bytes: Uint8Array, kind: "pptx" | "xlsx") {
  const zip = officeZip(bytes);
  if (kind === "pptx") {
    const properties = readOfficeXml(zip, "docProps/app.xml");
    const total = Number(/<Slides>([1-9]\d?)<\/Slides>/.exec(properties)?.[1]);
    if (!properties.includes("<Application>DSH Research Workbench</Application>") || !Number.isInteger(total) || total > 30)
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const slides = [];
    for (let slide = 1; slide <= total; slide++) {
      const xml = readOfficeXml(zip, `ppt/slides/slide${slide}.xml`);
      const content = Array.from(xml.matchAll(/<p:sp>([\s\S]*?)<\/p:sp>/g), match => match[1])
        .filter(shape => /<p:cNvPr id="\d+" name="(?:标题|主标题|副标题|正文)"\/>/.test(shape));
      const lines = content.flatMap(shape => Array.from(shape.matchAll(/<a:t>([^<]*)<\/a:t>/g), match => decodeOfficeText(match[1])));
      if (!lines.some(line => line.trim())) localFolderFail("LOCAL_FOLDER_NO_TEXT");
      slides.push(`第 ${slide} 张\n${lines.join("\n")}`);
      if (slides.join("\n\n").length > 6000) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
    }
    return { text: slides.join("\n\n") };
  }
  const workbook = readOfficeXml(zip, "xl/workbook.xml");
  if (!workbook.includes('<sheets><sheet name="成果" sheetId="1" r:id="rId1"/></sheets>'))
    localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  const sheet = /<sheetData>([\s\S]+)<\/sheetData>/.exec(readOfficeXml(zip, "xl/worksheets/sheet1.xml"))?.[1];
  if (!sheet) localFolderFail("LOCAL_FOLDER_NO_TEXT");
  const rows = [];
  let remainder = sheet;
  while (remainder) {
    const row = /^<row r="(\d+)">([\s\S]+?)<\/row>/.exec(remainder);
    if (!row || Number(row[1]) !== rows.length + 1 || rows.length >= 100) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const cells = [];
    let contents = row[2];
    while (contents) {
      const cell = /^<c r="([A-Z]\d+)" t="inlineStr"><is><t xml:space="preserve">([^<]*)<\/t><\/is><\/c>/.exec(contents);
      if (!cell || cell[1] !== String.fromCharCode(65 + cells.length) + row[1] || cells.length >= 26)
        localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
      cells.push(decodeOfficeText(cell[2]));
      contents = contents.slice(cell[0].length);
    }
    rows.push(cells);
    remainder = remainder.slice(row[0].length);
    if (JSON.stringify(rows).length > 6000) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
  }
  if (!rows.some(row => row.some(cell => cell.trim()))) localFolderFail("LOCAL_FOLDER_NO_TEXT");
  return { text: JSON.stringify(rows) };
}

export async function parseLocalDocument(
  bytes: Uint8Array,
  kind: IsolatedDocumentKind,
): Promise<IsolatedDocumentResult> {
  if (bytes.byteLength > 10485760) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
  if (kind === "pptx" || kind === "xlsx") return readWorkbenchOffice(bytes, kind);
  if (kind === "learning-pptx" || kind === "learning-xlsx") return readLearningOffice(bytes, kind);
  if (kind === "learning-word") {
    const buffer = Buffer.from(bytes);
    // Word 97–2003 uses CFB, even if the file has a .docx suffix.
    if (buffer.subarray(0, 8).toString("hex") === "d0cf11e0a1b11ae1") {
      const WordOleExtractor = require("word-extractor/lib/word-ole-extractor");
      const BufferReader = require("word-extractor/lib/buffer-reader");
      // The pinned extractor's OLE hook supplies the WordDocument stream.
      // Check the clear format flags before allowing text extraction.
      const extractor = new class extends WordOleExtractor {
        extractWordDocument(document: unknown, stream: Buffer) {
          if (stream.length >= 12 && (stream.readUInt16LE(10) & 0x8100))
            localFolderFail("LOCAL_FOLDER_ENCRYPTED");
          return super.extractWordDocument(document, stream);
        }
      }();
      const reader = new BufferReader(buffer);
      await reader.open();
      const document = await extractor.extract(reader).finally(() => reader.close());
      const text: string = document.getBody();
      if (!text.trim()) localFolderFail("LOCAL_FOLDER_NO_TEXT");
      return boundLearningText(text);
    }
    if (buffer.subarray(0, 4).toString("hex") !== "504b0304")
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    kind = "docx";
  }
  if (kind === "docx") {
    const xml = readOfficeXml(officeZip(bytes), "word/document.xml");
    if (!/<w:document\b/.test(xml) || !/<\/w:document>/.test(xml))
      localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
    const body = xml.replace(/<w:(del|moveFrom|drawing|pict|object)(?:\s[^>]*?)?>[\s\S]*?<\/w:\1\s*>/g, "");
    let text = "";
    for (const match of body.matchAll(
      /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<\/w:p>/g,
    )) {
      text +=
        match[1] !== undefined
          ? decodeOfficeText(match[1])
          : match[0].startsWith("<w:tab")
          ? "\t"
          : "\n";
      if (text.length > 200000 || Buffer.byteLength(JSON.stringify(text), "utf8") > 512000)
        localFolderFail("LOCAL_FOLDER_TOO_LARGE");
    }
    if (!text.trim()) localFolderFail("LOCAL_FOLDER_NO_TEXT");
    return { text };
  }
  const learning = kind === "learning-pdf";
  if (kind !== "pdf" && !learning) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  // Electron 22 utility processes run Node16 but PDF.js identifies them as a
  // browser without a DOM. Use its official legacy build and a preloaded local
  // worker handler, so neither a browser Worker nor a script URL is needed.
  const legacyUtility = Boolean(
    process.versions.electron && process.type === "utility",
  );
  const pdfjs = legacyUtility
    ? require("pdfjs-dist/legacy/build/pdf.js")
    : require("pdfjs-dist/build/pdf.js");
  const pdfGlobal = globalThis as typeof globalThis & { pdfjsWorker?: unknown };
  if (typeof pdfGlobal.ReadableStream !== "function") {
    const pdfRequire = createRequire(require.resolve("pdfjs-dist/package.json"));
    pdfGlobal.ReadableStream = pdfRequire(
      "web-streams-polyfill/dist/ponyfill.js",
    ).ReadableStream;
  }
  pdfGlobal.pdfjsWorker = legacyUtility
    ? require("pdfjs-dist/legacy/build/pdf.worker.js")
    : require("pdfjs-dist/build/pdf.worker.js");
  let loading: any, document: any;
  try {
    // Byte-only, no eval, no image rendering, no external assets or JS actions.
    loading = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      isEvalSupported: false,
      disableFontFace: true,
      useSystemFonts: false,
      useWorkerFetch: false,
      disableAutoFetch: true,
      disableStream: true,
      stopAtErrors: true,
      verbosity: 0,
    });
    document = await loading.promise;
    if (document.numPages > 200) localFolderFail("LOCAL_FOLDER_TOO_LARGE");
    let text = "";
    const ocrPages: number[] = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
      const page = await document.getPage(pageNumber),
        content = await page.getTextContent(),
        body = content.items
          .map((item: { str?: string; hasEOL?: boolean }) =>
            typeof item.str === "string" ? item.str + (item.hasEOL ? "\n" : " ") : "",
          )
          .join("");
      if (body.trim()) text += `### 第${pageNumber}页提取文字\n\n${body}\n\n`;
      else if (learning) ocrPages.push(pageNumber);
      if (learning && text.length > 24000) return { ...boundLearningText(text), pageCount: document.numPages, ocrPages };
      if (text.length > 200000 || Buffer.byteLength(JSON.stringify(text), "utf8") > 512000)
        localFolderFail("LOCAL_FOLDER_TOO_LARGE");
      await page.cleanup();
    }
    if (!text.trim() && !learning) localFolderFail("LOCAL_FOLDER_NO_TEXT");
    return { text, pageCount: document.numPages, ...(ocrPages.length ? { ocrPages } : {}) };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("LOCAL_FOLDER_"))
      throw error;
    if ((error as { name?: string })?.name === "PasswordException")
      localFolderFail("LOCAL_FOLDER_ENCRYPTED");
    localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  } finally {
    try {
      if (document) await document.destroy();
      else if (loading) await loading.destroy();
    } catch {
      /* process is also bounded by its parent */
    }
  }
}

function boundLearningText(text: string) {
  const limit = 24001;
  return text.length > limit ? { text: text.slice(0, limit), truncated: true } : { text };
}

function readLearningOffice(bytes: Uint8Array, kind: "learning-pptx" | "learning-xlsx") {
  const zip = officeZip(bytes);
  const isSlides = kind === "learning-pptx";
  const pattern = isSlides ? /^ppt\/slides\/slide(\d+)\.xml$/ : /^xl\/worksheets\/sheet(\d+)\.xml$/;
  const names = (zip.getEntries() as { entryName: string }[])
    .map(({ entryName }) => ({ entryName, number: Number(pattern.exec(entryName)?.[1]) }))
    .filter(({ number }) => Number.isSafeInteger(number))
    .sort((a, b) => a.number - b.number);
  if (!names.length) localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
  const runs = (xml: string, presentation = false) => Array.from(
    xml.matchAll(presentation ? /<a:t(?:\s+[^>]*?)?>([^<]*)<\/a:t>/g : /<t(?:\s+[^>]*?)?>([^<]*)<\/t>/g),
    match => decodeOfficeText(match[1]),
  );
  const shared = !isSlides && zip.getEntry("xl/sharedStrings.xml")
    ? Array.from(readOfficeXml(zip, "xl/sharedStrings.xml").matchAll(/<si(?:\s+[^>]*?)?>([\s\S]*?)<\/si>/g),
      match => runs(match[1]).join(""))
    : [];
  let text = "";
  for (const { entryName, number } of names) {
    const xml = readOfficeXml(zip, entryName);
    const lines = isSlides
      ? runs(xml, true)
      : Array.from(xml.matchAll(/<row(?:\s+[^>]*?)?>([\s\S]*?)<\/row>/g), ([, row]) =>
        Array.from(row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g), ([, attributes, body = ""]) => {
          if (/<f(?:\s|>|\/>)/.test(body)) return "";
          const type = /\bt="([^"]+)"/.exec(attributes)?.[1];
          const value = /<v(?:\s+[^>]*?)?>([^<]*)<\/v>/.exec(body)?.[1];
          if (type === "e") return "";
          if (type === "s") return shared[Number(value)] ?? "";
          if (type === "inlineStr") return runs(body).join("");
          return value === undefined ? "" : decodeOfficeText(value);
        }).join("\t"));
    if (lines.some(line => line.trim()))
      text += `### 第 ${number} ${isSlides ? "张幻灯片" : "个工作表"}\n\n${lines.join("\n")}\n\n`;
    if (text.length > 24000) return boundLearningText(text);
  }
  if (!text.trim()) localFolderFail("LOCAL_FOLDER_NO_TEXT");
  return { text };
}

// This entry runs in an isolated Electron utility process (Node16). Node test
// imports have no parentPort, so importing the actual parser is side-effect-free.
const port = (
  process as typeof process & {
    parentPort?: {
      once: (event: string, callback: (event: { data: any }) => void) => void;
      postMessage: (message: unknown) => void;
    };
  }
).parentPort;
if (port)
  port.once("message", async (event) => {
    try {
      const data = event.data;
      if (
        !data ||
        !(data.bytes instanceof Uint8Array) ||
        !["pdf", "docx", "pptx", "xlsx", "learning-word", "learning-pptx", "learning-xlsx", "learning-pdf"].includes(data.kind)
      )
        localFolderFail("LOCAL_FOLDER_PARSE_FAILED");
      port.postMessage({
        ok: true,
        ...(await parseLocalDocument(data.bytes, data.kind)),
      });
    } catch (error) {
      const code =
        error instanceof Error
          ? /^LOCAL_FOLDER_[A-Z_]+/.exec(error.message)?.[0]
          : undefined;
      port.postMessage({ ok: false, code: code ?? "LOCAL_FOLDER_PARSE_FAILED" });
    }
  });
