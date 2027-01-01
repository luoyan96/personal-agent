import { execFile } from 'node:child_process';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import { SaxesParser } from 'saxes';

const officeRelations = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageRelations = 'http://schemas.openxmlformats.org/package/2006/relationships';
const ppt = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const xlsx = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing';
const chart = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const maxPackage = 32 * 1024 * 1024;
const maxPart = 4 * 1024 * 1024;
const run = promisify(execFile);

export type WorkbenchFormatReview = { checked: string[]; unchecked: string[]; issues: string[] };
type Element = { local: string; uri: string; attrs: Map<string, string>; children: Element[]; text: string };
type Relation = { type: string; part: string };
type ZipEntry = { entryName: string; isDirectory: boolean;
  header: { size: number; method: number }; getCompressedData(): Buffer };
const attr = (element: Element, name: string, uri = '') => element.attrs.get(`${uri} ${name}`);
const children = (element: Element, uri: string, name: string) => element.children.filter(child => child.local === name && child.uri === uri);
function descendants(element: Element, uri: string, name: string): Element[] {
  return element.children.flatMap(child => child.uri === uri && child.local === name ? [child] : descendants(child, uri, name));
}

function readOfficePackage(bytes: Buffer) {
  if (bytes.length > maxPackage || bytes.length < 4 || bytes.readUInt32LE() !== 0x04034b50) throw Error();
  const AdmZip = require('adm-zip') as new (input: object) => { getEntries(): ZipEntry[] };
  const entries = new AdmZip({ input: bytes, readEntries: true }).getEntries();
  if (entries.length > 1500) throw Error();
  const files = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    const name = entry.entryName;
    if (name !== path.posix.normalize(name) || /^(?:\/|\.\.(?:\/|$))|[\\\0]/u.test(name) || files.has(name) ||
      /(?:vbaProject\.bin|activeX\/|embeddings\/)/iu.test(name)) throw Error();
    files.set(name, entry);
  }
  const contents = new Map<string, Buffer>();
  let expanded = 0;
  function part(name: string) {
    const cached = contents.get(name);
    if (cached) return cached;
    const entry = files.get(name);
    if (!entry?.header.size || entry.header.size > maxPart || (expanded += entry.header.size) > maxPackage) throw Error();
    const compressed = entry.getCompressedData();
    const data = entry.header.method === 0 ? compressed : entry.header.method === 8
      ? inflateRawSync(compressed, { maxOutputLength: maxPart }) : undefined;
    if (data?.length !== entry.header.size) throw Error();
    contents.set(name, data);
    return data;
  }
  const trees = new Map<string, Element>();
  function xml(name: string) {
    const cached = trees.get(name);
    if (cached) return cached;
    const parser = new SaxesParser({ xmlns: true });
    let document: Element | undefined;
    const stack: Element[] = [];
    let nodeCount = 0;
    parser.on('doctype', () => { throw Error(); });
    parser.on('opentag', ({ local, uri, attributes }) => {
      if (++nodeCount > 100000 || stack.length > 80) throw Error();
      const attrs = new Map(Object.values(attributes).map(({ uri, local, value }) => [`${uri} ${local}`, value]));
      const element = { local, uri, attrs, children: [], text: '' };
      document ??= element;
      stack.at(-1)?.children.push(element);
      stack.push(element);
    });
    parser.on('text', text => { const element = stack.at(-1); if (element) element.text += text; });
    parser.on('closetag', () => stack.pop());
    parser.write(new TextDecoder('utf-8', { fatal: true }).decode(part(name))).close();
    if (!document) throw Error();
    trees.set(name, document);
    return document;
  }
  const lists = new Map<string, Map<string, Relation>>();
  function relations(source: string) {
    const known = lists.get(source);
    if (known) return known;
    const folder = path.posix.dirname(source);
    const name = path.posix.join(folder, '_rels', path.posix.basename(source) + '.rels');
    const found = new Map<string, Relation>();
    if (files.has(name)) {
      const root = xml(name);
      if (root.uri !== packageRelations || root.local !== 'Relationships') throw Error();
      const ids = new Set<string>();
      for (const relation of children(root, packageRelations, 'Relationship')) {
        const id = attr(relation, 'Id'), target = attr(relation, 'Target'), type = attr(relation, 'Type');
        if (!id || ids.has(id) || !target || !type) throw Error();
        ids.add(id);
        if (attr(relation, 'TargetMode') === 'External') continue;
        if (/[\\#%?:\0]/u.test(target)) throw Error();
        const part = target.startsWith('/') ? path.posix.normalize(target.slice(1)) : path.posix.join(folder, target);
        found.set(id, { type, part });
      }
    }
    lists.set(source, found);
    return found;
  }
  function destination(source: string, target: string, id?: string) {
    const expected = officeRelations + '/' + target;
    const links = relations(source);
    const linked = id ? links.get(id) : [...links.values()].find(link => link.type === expected);
    if (!linked || linked.type !== expected || !files.has(linked.part)) throw Error();
    return linked.part;
  }
  function root(name: string, uri: string, local: string) {
    const value = xml(name);
    if (value.uri !== uri || value.local !== local) throw Error();
    return value;
  }
  return { destination, part, root };
}

function ownRelationship(element: Element) {
  const value = attr(element, 'id', officeRelations);
  if (!value) throw Error();
  return value;
}

function presentationParts(bytes: Buffer) {
  const pack = readOfficePackage(bytes);
  const document = 'ppt/presentation.xml';
  const deck = pack.root(document, ppt, 'presentation');
  const masters = new Map<string, Buffer>();
  const layouts = new Map<string, string>();
  const size = children(deck, ppt, 'sldSz')[0];
  for (const id of descendants(deck, ppt, 'sldMasterId')) {
    const master = pack.destination(document, 'slideMaster', ownRelationship(id));
    const masterXml = pack.root(master, ppt, 'sldMaster');
    const theme = pack.destination(master, 'theme');
    pack.root(theme, 'http://schemas.openxmlformats.org/drawingml/2006/main', 'theme');
    masters.set(master, pack.part(master));
    masters.set(theme, pack.part(theme));
    for (const layoutId of descendants(masterXml, ppt, 'sldLayoutId')) {
      const layout = pack.destination(master, 'slideLayout', ownRelationship(layoutId));
      pack.root(layout, ppt, 'sldLayout');
      if (layouts.has(layout) || pack.destination(layout, 'slideMaster') !== master) throw Error();
      layouts.set(layout, master);
      masters.set(layout, pack.part(layout));
    }
  }
  const slideLayouts: string[] = [];
  for (const id of descendants(deck, ppt, 'sldId')) {
    const slide = pack.destination(document, 'slide', ownRelationship(id));
    pack.root(slide, ppt, 'sld');
    const layout = pack.destination(slide, 'slideLayout');
    if (!layouts.has(layout)) throw Error();
    slideLayouts.push(layout);
  }
  if (!slideLayouts.length || !layouts.size) throw Error();
  return { masters, slideLayouts, layouts, size: size && [attr(size, 'cx'), attr(size, 'cy'), attr(size, 'type')] };
}

export function reviewWorkbenchPresentation(bytes: Buffer, original?: Buffer): WorkbenchFormatReview {
  const unchecked = ['幻灯片实际呈现'];
  const comparison = '与指定原母版的样式对照';
  let deck: ReturnType<typeof presentationParts>;
  try { deck = presentationParts(bytes); }
  catch { return { checked: [], unchecked: [...unchecked, comparison], issues: ['PPT 页、版式、母版或主题引用无效'] }; }
  const checked = [`${deck.slideLayouts.length} 页幻灯片的版式、母版与主题引用`];
  const issues: string[] = [];
  if (!original) unchecked.push('原母版对照（本次没有指定原件）');
  else try {
    const source = presentationParts(original);
    if (source.masters.size !== deck.masters.size || [...source.masters].some(([part, content]) => !deck.masters.get(part)?.equals(content)) ||
      [...source.layouts].some(([layout, master]) => deck.layouts.get(layout) !== master) ||
      source.slideLayouts.length !== deck.slideLayouts.length || source.slideLayouts.some((layout, i) => deck.slideLayouts[i] !== layout) ||
      String(source.size) !== String(deck.size))
      issues.push('PPT 母版、主题或版式与指定原件存在差异');
    else checked.push(comparison);
  } catch {
    unchecked.push(`${comparison}（原件无法读取）`);
    issues.push('无法读取指定的 PPT 原母版');
  }
  return { checked, unchecked, issues };
}

const brokenReference = (expression: string) => /#REF!/iu.test(expression.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/gu, ''));

export function reviewWorkbenchSpreadsheet(bytes: Buffer): WorkbenchFormatReview {
  const checked: string[] = [];
  const unchecked: string[] = [];
  const issues: string[] = [];
  let formulas = 0, charts = 0, chartRanges = 0;
  try {
    const pack = readOfficePackage(bytes);
    const document = 'xl/workbook.xml';
    const book = pack.root(document, xlsx, 'workbook');
    const sheets = descendants(book, xlsx, 'sheet');
    if (!sheets.length) throw Error();
    for (const sheet of sheets) {
      const part = pack.destination(document, 'worksheet', ownRelationship(sheet));
      const page = pack.root(part, xlsx, 'worksheet');
      for (const cell of descendants(page, xlsx, 'c')) {
        const expressions = children(cell, xlsx, 'f');
        if (!expressions.length) continue;
        formulas++;
        const location = `${attr(sheet, 'name') ?? ''}!${attr(cell, 'r') ?? ''}`;
        if (issues.length < 5) {
          if (expressions.some(expression => brokenReference(expression.text))) issues.push(`Excel 公式单元格 ${location} 存在无效引用`);
          else if (attr(cell, 't') === 'e') issues.push(`Excel 公式单元格 ${location} 已保存错误值`);
        }
      }
      for (const item of children(page, xlsx, 'drawing')) {
        const partName = pack.destination(part, 'drawing', ownRelationship(item));
        const layout = pack.root(partName, drawing, 'wsDr');
        for (const item of descendants(layout, chart, 'chart')) {
          const chartPart = pack.destination(partName, 'chart', ownRelationship(item));
          const definition = pack.root(chartPart, chart, 'chartSpace');
          if (!children(definition, chart, 'chart').length) throw Error();
          const references = descendants(definition, chart, 'f').filter(ref => ref.text.trim());
          if (references.some(reference => brokenReference(reference.text)) && issues.length < 5)
            issues.push(`Excel 工作表 ${attr(sheet, 'name') ?? ''} 的图表存在无效数据引用`);
          chartRanges += references.length;
          charts++;
        }
      }
    }
    checked.push(`${sheets.length} 个工作表，${formulas} 个公式单元格，${charts} 张原生图表，${chartRanges} 处图表数据引用`);
  } catch { issues.push('Excel 工作表、图表或所属关系无法读取'); }
  if (formulas) unchecked.push('Excel 公式重新计算与结果正确性');
  if (charts) unchecked.push('图表数据区域与本次数据对照、实际呈现');
  return { checked, unchecked, issues };
}

/** Validate a generated, escaped workbench TeX document using the paper plugin's Tectonic engine. */
export async function reviewWorkbenchTex(bytes: Buffer, engine: string): Promise<WorkbenchFormatReview> {
  const checked = ['LaTeX 源文件格式'];
  const unchecked = ['编译后页面的实际呈现'];
  const issues: string[] = [];
  const directory = await mkdtemp(path.join(tmpdir(), 'deepchat-tex-review-')).catch(() => undefined);
  if (!directory) return { checked, unchecked: [...unchecked, 'LaTeX 编译（本机临时目录不可用）'], issues };
  try {
    await writeFile(path.join(directory, 'main.tex'), bytes, { flag: 'wx', mode: 0o600 });
    const allowedEnvironment = /^(?:path|systemroot|windir|temp|tmp|home|userprofile|appdata|localappdata|xdg_cache_home|tectonic_cache_dir)$/iu;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowedEnvironment.test(key)));
    await run(engine, ['--untrusted', '--only-cached', 'main.tex'], { cwd: directory, timeout: 12000, maxBuffer: 256 * 1024,
      windowsHide: true, env });
    const pdf = await open(path.join(directory, 'main.pdf'), 'r').catch(() => { throw Error(); });
    try {
      const header = Buffer.alloc(5);
      const { bytesRead } = await pdf.read(header, 0, header.length, 0);
      if (bytesRead !== 5 || header.toString('ascii') !== '%PDF-') throw Error();
    } finally { await pdf.close(); }
    checked.push('Tectonic 编译并生成 PDF');
  } catch (error) {
    const cause = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
    if (cause.code === 'ENOENT') unchecked.push('LaTeX 编译（Tectonic 或 PDF 输出不可用）');
    else if (cause.killed) unchecked.push('LaTeX 编译（超过本次检查时限）');
    else if (/not cached|cached (?:file|resource|bundle)|default bundle|bundle .*unavailable|could not fetch|ctexart\.cls[^\r\n]*not found/iu.test(cause.stderr ?? ''))
      unchecked.push('LaTeX 编译（本机宏包缓存或编译资源不可用）');
    else issues.push('LaTeX 编译未生成有效的 PDF');
  } finally { await rm(directory, { recursive: true, force: true }).catch(() => {}); }
  return { checked, unchecked, issues };
}
