import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "deepchat-learning-test-"));
after(() => fs.rm(workspace, { recursive: true, force: true }));
const compiled = path.join(workspace, "compiled");
await fs.mkdir(compiled);
for (const name of ["localFolder", "localLibrary", "localFolderParser", "libraryLearningFiles", "libraryLearningSync", "windowsOcr", "assistantWritingMaterials"]) {
  const source = await fs.readFile(new URL(`../electron/utils/${name}.ts`, import.meta.url), "utf8");
  const output = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  } }).outputText
    .replace(/require\((["'])(adm-zip|word-extractor\/lib\/(?:word-ole-extractor|buffer-reader)|pdfjs-dist\/(?:legacy\/)?build\/pdf(?:\.worker)?\.js)\1\)/g,
      (_match, _quote, key) => `require(${JSON.stringify(require.resolve(key))})`)
    .replace(/require\.resolve\((["'])pdfjs-dist\/package\.json\1\)/g,
      () => JSON.stringify(require.resolve("pdfjs-dist/package.json")));
  await fs.writeFile(path.join(compiled, name + ".js"), output);
}

const { authorizeLearningFolder, scanLearningFolder, extractLearningFile, readLearningOriginal,
  LearningFolderUnavailableError, LearningScanLimitError } = require(path.join(compiled, "libraryLearningFiles.js"));
const { enrichAssistantWritingGuidance, redactWritingExampleValues,
  selectAssistantWritingDocx, writingRevisionKey } = require(path.join(compiled, "assistantWritingMaterials.js"));
const { parseLocalDocument } = require(path.join(compiled, "localFolderParser.js"));
const { planLearningChanges } = require(path.join(compiled, "libraryLearningSync.js"));
const { runLearningOcr } = require(path.join(compiled, "windowsOcr.js"));
const Zip = require("adm-zip");
const signal = new AbortController().signal;
const noOcr = async () => { throw new Error("unexpected OCR"); };
const genericError = e => e.message;

async function fixture() {
  const run = await fs.mkdtemp(path.join(workspace, "fixture-"));
  const root = path.join(run, "source");
  const profile = path.join(run, "profile");
  await fs.mkdir(root);
  await fs.mkdir(profile);
  return { run, root, profile, folder: await authorizeLearningFolder(root, profile, "owner", profile) };
}

function xmlArchive(entries) {
  const zip = new Zip();
  for (const [entry, xml] of Object.entries(entries)) zip.addFile(entry, Buffer.from(xml));
  return zip.toBuffer();
}

test("learning reads linked Word headers in section order and reprocesses old checkpoints", async () => {
  const { root, folder } = await fixture();
  const section = id => `<w:sectPr><w:headerReference r:id="${id}" w:type="default"/></w:sectPr>`;
  const entries = {
    "word/document.xml": '<w:document><w:body><w:p><w:t>First section body</w:t></w:p>' +
      `<w:p><w:pPr>${section("one")}</w:pPr></w:p>` +
      '<w:p><w:t>Second section body</w:t></w:p>' +
      `<w:p><w:pPr>${section("two")}</w:pPr></w:p>` +
      `<w:p><w:t>Final section body</w:t></w:p>${section("three")}</w:body></w:document>`,
    "word/_rels/document.xml.rels": '<Relationships>' +
      '<Relationship Id="three" Target="header3.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header"/>' +
      '<Relationship Id="two" Target="header2.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header"/>' +
      '<Relationship Id="one" Target="header1.xml" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header"/>' +
      '</Relationships>',
    "word/header1.xml": '<w:hdr><w:p><w:t>First section title</w:t></w:p></w:hdr>',
    "word/header2.xml": '<w:hdr><w:p><w:t>Second section title</w:t></w:p></w:hdr>',
    "word/header3.xml": '<w:hdr><w:p><w:t>Final section title</w:t></w:p></w:hdr>',
    "word/header4.xml": '<w:hdr><w:p><w:t>Unreferenced text</w:t></w:p></w:hdr>',
  };
  await fs.writeFile(path.join(root, "layout.docx"), xmlArchive(entries));
  const { files } = await scanLearningFolder(folder, signal);
  const plan = previous => planLearningChanges(files, previous,
    file => extractLearningFile(folder, file, parseLocalDocument, noOcr, signal), genericError, signal);
  const [file] = files;
  const [initial] = (await plan({})).upserts;
  const oldRevision = createHash("sha256").update(JSON.stringify([5, initial.text, false])).digest("hex");
  const before = { [file.id]: {
    stamp:file.stamp, relativePath:file.relativePath, revision:oldRevision, extractionVersion:5, status:"synced",
  } };
  const updated = await plan(before);
  assert.equal(updated.upserts.length, 1);
  assert.equal(updated.upserts[0].id, file.id);
  assert.equal(updated.upserts[0].text, initial.text);
  assert.notEqual(updated.upserts[0].revision, before[file.id].revision);
  assert.deepEqual(updated.removeIds, []);
  assert.match(updated.upserts[0].text, /^@deepchat-word-section-headers-v1 \["First section title","Second section title","Final section title"\]\nFirst section title\nFirst section body\s+Second section title\nSecond section body\s+Final section title\nFinal section body$/);
  assert.equal((await plan(updated.next)).upserts.length, 0);
  const bytes = await fs.readFile(path.join(root, "layout.docx"));
  const checkpoint = { ...file, revision: updated.upserts[0].revision };
  const extracts = new Map();
  const original = await readLearningOriginal(folder, checkpoint, parseLocalDocument, noOcr, signal, extracts);
  assert.deepEqual(original.bytes, bytes);
  assert.equal(original.sha256, createHash("sha256").update(bytes).digest("hex"));
  const originalAgain = await readLearningOriginal(folder, checkpoint, async () => assert.fail("same original should reuse extract"), noOcr, signal, extracts);
  assert.deepEqual(originalAgain.bytes, bytes);
  await assert.rejects(readLearningOriginal(folder, { ...checkpoint, revision: "f".repeat(64) }, parseLocalDocument, noOcr, signal, extracts), /修订已变化/);
  const generic = await parseLocalDocument(bytes, "docx");
  assert.doesNotMatch(generic.text, /section title/);

  for (const variant of [
    { "word/header2.xml": entries["word/header1.xml"] },
    { "word/header2.xml": entries["word/header2.xml"].replace("</w:hdr>", "<w:p><w:t>Confidential footer note</w:t></w:p></w:hdr>") },
    { "word/header2.xml": entries["word/header2.xml"].replace("<w:p>", '<w:p><w:fldSimple w:instr="PAGE"/>') },
    { "word/document.xml": entries["word/document.xml"].replace(section("two"), section("two").replace("default", "even")) },
    { "word/document.xml": entries["word/document.xml"].replace(section("two"), section("two").replace("<w:sectPr>", '<w:sectPr><w:type w:val="continuous"/>')) },
    { "word/_rels/document.xml.rels": entries["word/_rels/document.xml.rels"].replace('Target="header2.xml"', 'Target="header2.xml" TargetMode="External"') },
  ]) {
    const extracted = await parseLocalDocument(xmlArchive({ ...entries, ...variant }), "learning-word");
    assert.doesNotMatch(extracted.text, /^@deepchat-word-section-headers-v1/m);
    assert.match(extracted.text, /First section body.*Final section body/s);
  }
  await fs.writeFile(path.join(root, "layout.docx"), xmlArchive({ ...entries, "word/styles.xml": "<styles/>" }));
  await assert.rejects(readLearningOriginal(folder, checkpoint, parseLocalDocument, noOcr, signal, extracts), /变化/);
});

test("workbench supplements verified template, teaching, checklist and example evidence using exact local ranges", () => {
  const sections = ["Context", "Measurement", "Results"];
  const make = (relativePath, sourceRole, text, excerpts, extra = {}, docx) => {
    const revision = createHash("sha256").update(text).digest("hex");
    const ref = { relativePath, revision };
    const sources = excerpts.map(excerpt => {
      const start = text.indexOf(excerpt, extra.wordSectionHeaders ? text.indexOf("\n") : 0);
      return { ...ref, sourceRole, start, end: start + excerpt.length, excerpt };
    });
    return [{ sourceRole, references: [{ sources }], ...extra },
      [writingRevisionKey(ref), { text, sha256: "a".repeat(64), docx }]];
  };
  const template = make("layout.docx", "template", `@deepchat-word-section-headers-v1 ${JSON.stringify(sections)}\n${sections.join("\n\n")}`,
    sections, { wordSectionHeaders: sections, wordSectionHeadersRequired: true }, Buffer.from("synthetic Word"));
  const teaching = make("teaching.pdf", "template", "# Earlier content\n".repeat(550) +
    "Selected lesson heading\nDescribe how the result links to the original observations.\n", ["Selected lesson heading"]);
  const checklist = make("review.doc", "checklist", "Review\n# Opening\n1. Include the date.\n2. Omit informal claims.\n# Figures\n1. Size to the page.",
    ["1. Include the date."]);
  const sample = make("sample.pdf", "worked_example", "### 第1页提取文字\n\n" +
    "The team reported the population and the measurement window, then explained the observed trend with contextual evidence. " +
    "The explanation placed the corresponding benchmark beside the result.\n\n### 第2页提取文字\n\n" +
    "1. Sample numbering.\n2. More numbering.\n\nThe discussion links each comparison to the observations used to calculate it. " +
    "A prose paragraph then describes when it is applicable.", ["1. Sample numbering."]);
  const items = [template, teaching, checklist, sample];
  const originals = new Map(items.map(([, original]) => original));
  const expanded = enrichAssistantWritingGuidance(items.map(([guide]) => guide), originals);
  assert.equal(expanded.originals.length, 4);
  const supplements = index => expanded.guidance[index].references.at(-1).sources;
  assert(supplements(1).some(source => source.excerpt.includes("result links to the original observations")));
  assert(supplements(2).some(source => source.excerpt.includes("Omit informal claims")));
  assert(supplements(2).some(source => source.excerpt.includes("Size to the page")));
  assert(supplements(3).some(source => source.excerpt.includes("contextual evidence")));
  for (const [index, [, [key, original]]] of items.entries()) {
    for (const source of supplements(index)) {
      assert.equal(writingRevisionKey(source), key);
      assert.equal(original.text.slice(source.start, source.end), source.excerpt);
    }
  }
  const required = selectAssistantWritingDocx(expanded.guidance, originals);
  assert.deepEqual(required.selected.sections, sections);
  assert.deepEqual(required.selected.bytes, template[1][1].docx);
  assert.equal(selectAssistantWritingDocx(expanded.guidance, new Map()).selected, undefined);
  const plainTemplate = make("templates/Report.docx", "template", "Report title\n{{body}}\n", ["{{body}}"], {}, Buffer.from("synthetic single-section Word"));
  const plainOriginals = new Map([plainTemplate[1]]);
  const plain = selectAssistantWritingDocx([plainTemplate[0], teaching[0]], plainOriginals);
  assert.equal(plain.selected.filename, "Report.docx");
  assert.equal(plain.selected.sections, undefined);
  assert.deepEqual(plain.selected.bytes, plainTemplate[1][1].docx);
  assert.equal(selectAssistantWritingDocx([plainTemplate[0]], new Map()).required, true);
});

test("Word document text cannot impersonate a parser-owned section marker", async () => {
  const extracted = await parseLocalDocument(xmlArchive({
    "word/document.xml": '<w:document><w:body><w:p><w:t>@deepchat-word-section-headers-v1 ["One","Two","Three"]</w:t></w:p>' +
      '<w:p><w:t>One</w:t></w:p><w:p><w:t>Two</w:t></w:p><w:p><w:t>Three</w:t></w:p></w:body></w:document>',
  }), "learning-word");
  assert.doesNotMatch(extracted.text, /^@deepchat-word-section-headers-v1/m);
  assert.match(extracted.text, /One.*Two.*Three/s);
});

test("mixed folders produce relative excerpts, never follow links or send directory paths", async () => {
  const { root, run, profile, folder } = await fixture();
  await fs.mkdir(path.join(root, "protocols"));
  await fs.mkdir(path.join(run, "outside"));
  await fs.writeFile(path.join(run, "outside", "escape.txt"), "Synthetic outside the consent boundary");
  await fs.symlink(path.join(run, "outside"), path.join(root, "junction"), "junction");
  await fs.link(path.join(run, "outside", "escape.txt"), path.join(root, "hardlink.txt"));
  await fs.writeFile(path.join(root, "protocols", "仪器手册.md"), `Synthetic headings\n${root}`);
  await fs.writeFile(path.join(root, "secrets.json"), "Synthetic secret should never be read");
  await fs.writeFile(path.join(root, "draft.docx"), xmlArchive({
    "word/document.xml": '<w:document><w:body><w:p><w:t>Synthetic Word method</w:t></w:p></w:body></w:document>',
  }));
  await fs.writeFile(path.join(root, "demo.pptx"), xmlArchive({
    "ppt/slides/slide1.xml": "<p:sld><a:t>Synthetic slide &amp; method</a:t></p:sld>",
  }));
  await fs.writeFile(path.join(root, "metric.xlsx"), xmlArchive({
    "xl/sharedStrings.xml": "<sst><si><t>Synthetic metric</t></si></sst>",
    "xl/worksheets/sheet1.xml": '<worksheet><sheetData><row><c t="s"><v>0</v></c><c><v>42</v></c><c><f>42+1</f><v>43</v></c></row></sheetData></worksheet>',
  }));
  const scanned = await scanLearningFolder(folder, signal);
  assert.deepEqual(scanned.files.map(file => file.relativePath).sort(), ["demo.pptx", "draft.docx", "metric.xlsx", "protocols/仪器手册.md"]);
  assert.equal(scanned.skipped, 3);
  const extracts = await Promise.all(scanned.files.map(file => extractLearningFile(folder, file, parseLocalDocument, noOcr, signal)));
  assert(extracts.every(extract => !JSON.stringify(extract).includes(root)));
  assert(extracts.some(extract => extract.text.includes("[本地资料目录]")));
  assert(extracts.some(extract => extract.text.includes("Synthetic Word method")));
  assert(extracts.some(extract => extract.text.includes("Synthetic slide & method")));
  assert(extracts.some(extract => extract.text.includes("Synthetic metric\t42") && !extract.text.includes("43")));
  await assert.rejects(authorizeLearningFolder(run, profile, "owner", profile), /资料子文件夹/);
});

test("updates only send changed extracts and immediately invalidate a changed unreadable file", async () => {
  const { root, folder } = await fixture();
  const a = path.join(root, "first.txt"), b = path.join(root, "second.txt");
  await fs.writeFile(a, "initial synthetic note");
  await fs.writeFile(b, "initial synthetic reference");
  const plan = async (previous, force = false) => planLearningChanges(
    (await scanLearningFolder(folder, signal)).files, previous,
    file => extractLearningFile(folder, file, parseLocalDocument, noOcr, signal), genericError, signal, force,
  );
  const first = await plan({});
  assert.equal(first.upserts.length, 2);
  const idle = await plan(first.next);
  assert.equal(idle.upserts.length, 0);
  assert.equal(idle.removeIds.length, 0);
  await fs.writeFile(a, "a new synthetic note");
  await fs.writeFile(b, Buffer.from([0xff, 0xfe, 0xdd, 0x00]));
  const edited = await plan(idle.next);
  assert.equal(edited.upserts.length, 1);
  assert.equal(edited.upserts[0].id, first.upserts[0].id);
  assert.notEqual(edited.upserts[0].revision, first.upserts[0].revision);
  assert.deepEqual(edited.removeIds, [first.upserts[1].id]);
  assert.match(edited.next[first.upserts[1].id].reason, /UTF-8/);
  await fs.unlink(a);
  const deleted = await plan(edited.next);
  assert.deepEqual(deleted.removeIds, [first.upserts[0].id]);
  assert.equal(deleted.upserts.length, 0);
  assert.equal(deleted.unreadable, 1);
});

test("original bytes distinguish truncated tails and formatted Word copies without changing files", async () => {
  const { root, folder } = await fixture();
  const prefix = "A".repeat(24000);
  const document = format => xmlArchive({
    "word/document.xml": `<w:document><w:body><w:p><w:r><w:rPr>${format}</w:rPr><w:t>Same learning extract.</w:t></w:r></w:p></w:body></w:document>`,
  });
  const fixtures = new Map([
    ["a.txt", Buffer.from(prefix+"first original tail")], ["b.txt", Buffer.from(prefix+"other original tail")],
    ["copy.txt", Buffer.from(prefix+"first original tail")],
    ["bold.docx", document("<w:b/>")], ["italic.docx", document("<w:i/>")],
  ]);
  for (const [name, bytes] of fixtures) await fs.writeFile(path.join(root,name),bytes);
  const scanned = await scanLearningFolder(folder,signal);
  const result = new Map(await Promise.all(scanned.files.map(async file =>
    [file.relativePath,await extractLearningFile(folder,file,parseLocalDocument,noOcr,signal)])));
  const a = result.get("a.txt"), b = result.get("b.txt"), copy = result.get("copy.txt");
  assert.equal(a.text,b.text);
  assert.equal(a.truncated,true);
  assert.equal(b.truncated,true);
  assert.notEqual(a.originalDigest,b.originalDigest);
  assert.notEqual(a.revision,b.revision);
  assert.equal(a.originalDigest,copy.originalDigest);
  assert.equal(a.revision,copy.revision);
  const bold = result.get("bold.docx"), italic = result.get("italic.docx");
  assert.equal(bold.text,italic.text);
  assert.notEqual(bold.originalDigest,italic.originalDigest);
  assert.notEqual(bold.revision,italic.revision);
  const legacy = await extractLearningFile(folder,scanned.files.find(file=>file.relativePath==="a.txt"),
    parseLocalDocument,noOcr,signal,false);
  assert.equal(legacy.originalDigest,undefined);
  assert.notEqual(legacy.revision,a.revision);
  assert.deepEqual((await fs.readdir(root)).sort(),[...fixtures.keys()].sort());
  for (const [name, bytes] of fixtures) assert.deepEqual(await fs.readFile(path.join(root,name)),bytes);
});

test("a folder over the supported limit or offline is distinguishable from a completed scan", async () => {
  const { root, folder } = await fixture();
  await Promise.all(Array.from({length:201},(_,index)=>fs.writeFile(path.join(root,`${index}.txt`),"Synthetic.")));
  await assert.rejects(scanLearningFolder(folder,signal),LearningScanLimitError);
  await fs.rename(root,root+"-disconnected");
  await assert.rejects(scanLearningFolder(folder,signal),LearningFolderUnavailableError);
});

test("writing guidance removes example measurements and preserves current checklist thresholds", () => {
  const sample = {sourceRole:"worked_example",title:"72.42% sample",guidelines:["An example used 72.42%."],
    references:[{title:"Example",summary:"Two measurements",sources:[{sourceRole:"worked_example",excerpt:"沉降时间为三点五秒；合格值 72.42%。"}]}]};
  const checklist = {sourceRole:"checklist",guidelines:["Check thresholds at 12%."],
    references:[{title:"Verification",sources:[{sourceRole:"checklist",excerpt:"Limit is 12%."}]}]};
  const safe = JSON.stringify(redactWritingExampleValues([sample,checklist]));
  assert.doesNotMatch(safe,/72\.42|三点五/u);
  assert.match(safe,/Limit is 12%/);
  assert.match(sample.references[0].sources[0].excerpt,/72\.42/u);
});

test("partial batches respect UTF-8 size, then continue without duplicate uploads", async () => {
  const files = Array.from({ length: 20 }, (_, i) => ({ id: String(i), relativePath: `${i}.txt`, stamp: "1" }));
  const extract = async ({ id, relativePath }) => ({ id, relativePath, revision: "rev", text: "科研".repeat(12000) });
  let previous = {};
  let result;
  const sent = new Set();
  do {
    result = await planLearningChanges(files, previous, extract, genericError, signal);
    assert(Buffer.byteLength(JSON.stringify(result.upserts)) < 600000);
    for (const file of result.upserts) {
      assert(!sent.has(file.id));
      sent.add(file.id);
    }
    previous = result.next;
  } while (result.waiting);
  assert.equal(sent.size, 20);
});

test("directory replacement cannot reuse the old authorization", async () => {
  const { root, run, folder } = await fixture();
  await fs.rename(root, path.join(run, "old"));
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "replacement.txt"), "Synthetic unexpected replacement");
  await assert.rejects(scanLearningFolder(folder, signal), /已移动或替换/);
});

const nativeProof = process.env.DEEPCHAT_SYNTHETIC_LEARNING_PROOF;
test("synthetic legacy DOC disguised as DOCX and an image-only PDF use local extraction", {
  skip: !nativeProof || process.platform !== "win32",
}, async () => {
  const doc = await parseLocalDocument(await fs.readFile(path.join(nativeProof, "old-word.docx")), "learning-word");
  assert.match(doc.text, /Library learning synthetic Word/);
  const bytes = await fs.readFile(path.join(nativeProof, "synthetic-image.pdf"));
  const parsed = await parseLocalDocument(bytes, "learning-pdf");
  assert.equal(parsed.text, "");
  assert.deepEqual(parsed.ocrPages, [1]);
  const pdf = await runLearningOcr(bytes, "pdf", signal, parsed.ocrPages);
  assert.match(pdf.text, /the baseline in your report/i);
  const image = await runLearningOcr(await fs.readFile(path.join(nativeProof, "synthetic-image.png")), "image", signal);
  assert.match(image.text, /the baseline in your report/i);
});
