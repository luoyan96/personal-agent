import path from 'node:path';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

const wordNs = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const mathNs = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const relationNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const mainPart = 'word/document.xml';
const relationPart = 'word/_rels/document.xml.rels';
const typePart = '[Content_Types].xml';
const xmlLimit = 3 * 1024 * 1024;
const templateLimit = 20 * 1024 * 1024;
const templateError = '无法安全地将内容写入这份 Word 原始模板。请使用可编辑的 .docx 原件。';
const mismatchError = 'Word 稿件的一级组成部分与原始模板的实际分节无法逐一对应。';
const encode = (text: string) => text.replace(/[<>&"']/gu, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]!);
const key = (text: string) => text.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();

type Node = { name: string; attributes: Record<string, string>; start: number; open: number; end: number; children: Node[]; text: string };
type ZipEntry = { entryName: string; isDirectory: boolean; header: { size: number; compressedSize: number; method: number }; getCompressedData(): Buffer };
type Zip = { getEntries(): ZipEntry[]; addFile(name: string, data: Buffer): void; toBuffer(): Buffer };

function xmlTree(xml: string): Node {
  const { SaxesParser } = require('saxes') as typeof import('saxes');
  const parser = new SaxesParser();
  const stack: Node[] = [];
  let root: Node | undefined, start = 0, count = 0;
  parser.on('doctype', () => { throw Error(templateError); });
  parser.on('opentagstart', () => { start = xml.lastIndexOf('<', parser.position - 1); });
  parser.on('opentag', ({ name, attributes }) => {
    if (++count > 80000 || stack.length > 80) throw Error(templateError);
    const node = { name, attributes, start, open: parser.position, end: 0, children: [], text: '' };
    stack[stack.length - 1]?.children.push(node);
    root ??= node;
    stack.push(node);
  });
  const text = (value: string) => { if (stack.length) stack[stack.length - 1].text += value; };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => { stack.pop()!.end = parser.position; });
  parser.write(xml).close();
  if (!root) throw Error(templateError);
  return root;
}

const child = (node: Node | undefined, name: string) => node?.children.find(element => element.name === name);
function descendants(node: Node, name: string): Node[] {
  return node.children.flatMap(element => element.name === name ? [element] : descendants(element, name));
}
const textOf = (node: Node) => descendants(node, 'w:t').map(element => element.text).join('').trim();
const span = (xml: string, node: Node | undefined) => node ? xml.slice(node.start, node.end) : '';

function replaceNodes(xml: string, nodes: Node[], value: (node: Node) => string = () => '') {
  let result = '', position = 0;
  for (const node of nodes.sort((a, b) => a.start - b.start)) {
    if (node.start < position) continue;
    result += xml.slice(position, node.start) + value(node);
    position = node.end;
  }
  return result + xml.slice(position);
}

function readPart(entry: ZipEntry, limit: number) {
  const { size, compressedSize, method } = entry.header;
  if (size > limit || compressedSize > templateLimit || ![0, 8].includes(method)) throw Error(templateError);
  const compressed = entry.getCompressedData();
  const bytes = method === 0 ? compressed : inflateRawSync(compressed, { maxOutputLength: limit });
  if (bytes.length !== size) throw Error(templateError);
  return bytes;
}

// Never carry macros, linked resources, comments, custom properties, or embedded documents into a deliverable.
const activePart = /(?:vba|activeX|embeddings\/|webextensions\/|_xmlsignatures\/)/iu;
const omittedPart = /^(?:customXml\/|docProps\/custom\.xml$|word\/(?:comments[^/]*|people|footnotes|endnotes)\.xml$)/iu;
const assetPart = /^word\/(?:media\/[\w.-]+\.(?:png|jpe?g|gif|tiff?|bmp)|fonts\/[\w.-]+\.odttf)$/iu;
const officePart = /^(?:\[Content_Types\]\.xml|_rels\/\.rels|docProps\/(?:core|app)\.xml|word\/(?:document|styles|stylesWithEffects|settings|webSettings|numbering|fontTable|header\d+|footer\d+)\.xml|word\/theme\/theme\d+\.xml|word\/_rels\/(?:document|fontTable|numbering|settings|header\d+|footer\d+)\.xml\.rels)$/u;
const safeRelation = /^(?:officeDocument|metadata\/core-properties|extended-properties|styles|stylesWithEffects|settings|webSettings|numbering|fontTable|theme|header|footer|image|font)$/u;

function templatePackage(bytes: Buffer) {
  if (!Buffer.isBuffer(bytes) || bytes.length > templateLimit || bytes.readUInt32LE(0) !== 0x04034b50) throw Error(templateError);
  const AdmZip = require('adm-zip') as new (input?: object) => Zip;
  const input = new AdmZip({ input: bytes, readEntries: true });
  const entries = input.getEntries();
  if (entries.length > 500) throw Error(templateError);
  const used = new Set<string>();
  const xml = new Map<string, string>();
  const assets = new Map<string, Buffer>();
  let total = 0;
  for (const entry of entries) {
    const name = entry.entryName;
    if (activePart.test(name) || /(?:^\/|\\|(?:^|\/)\.{1,2}(?:\/|$))/u.test(name)) throw Error(templateError);
    if (entry.isDirectory || omittedPart.test(name)) continue;
    const folded = name.toLowerCase();
    if (used.has(folded) || (total += entry.header.size) > 32 * 1024 * 1024) throw Error(templateError);
    used.add(folded);
    if (assetPart.test(name)) assets.set(name, readPart(entry, 8 * 1024 * 1024));
    else if (officePart.test(name)) xml.set(name, new TextDecoder('utf-8', { fatal: true }).decode(readPart(entry, xmlLimit)));
    else throw Error(templateError);
  }
  for (const [name, source] of xml) {
    const root = xmlTree(source);
    if (name.endsWith('.rels')) {
      const folder = name === '_rels/.rels' ? '' : path.posix.dirname(path.posix.dirname(name));
      const ids = new Set<string>();
      const removed: Node[] = [];
      if (root.name.replace(/^.*:/u, '') !== 'Relationships') throw Error(templateError);
      for (const relation of root.children) {
        const { Id, Target, TargetMode, Type } = relation.attributes;
        if (relation.name.replace(/^.*:/u, '') !== 'Relationship' || !Id || ids.has(Id) || !Target ||
          !Type || /^(?![\w/])|[\\%:#?]/u.test(Target) || (TargetMode && TargetMode !== 'Internal')) throw Error(templateError);
        ids.add(Id);
        const target = Target.startsWith('/') ? path.posix.normalize(Target.slice(1)) : path.posix.join(folder, Target);
        if (omittedPart.test(target)) { removed.push(relation); continue; }
        const kind = Type.replace(/^https?:\/\/schemas\.(?:openxmlformats\.org\/(?:officeDocument|package)\/2006|microsoft\.com\/office\/2007)\/relationships\//u, '');
        if (!safeRelation.test(kind) || (!xml.has(target) && !assets.has(target))) throw Error(templateError);
      }
      if (removed.length) xml.set(name, replaceNodes(source, removed));
    } else if (name === typePart) {
      if (root.name.replace(/^.*:/u, '') !== 'Types' || !root.children.some(node => node.attributes.PartName === '/word/document.xml' &&
        node.attributes.ContentType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml')) throw Error(templateError);
      if (root.children.some(node => /macroEnabled|activeX|javascript/iu.test(node.attributes.ContentType ?? ''))) throw Error(templateError);
      xml.set(name, replaceNodes(source, root.children.filter(node => omittedPart.test(node.attributes.PartName?.slice(1) ?? ''))));
    } else if (name === 'word/settings.xml' && ['w:writeProtection', 'w:documentProtection'].some(tag =>
      descendants(root, tag).some(node => !['0', 'off', 'false'].includes(node.attributes['w:enforcement'])))) throw Error(templateError);
  }
  if (!xml.has('_rels/.rels') || !xml.has(typePart) || !xml.has(mainPart)) throw Error(templateError);
  return { xml, assets, AdmZip };
}

function usableProperties(xml: string) {
  // Highlighting, hidden text, and tracked property changes on the placeholder are editing marks.
  return xml.replace(/<w:highlight\b[^>]*\bw:val=["']yellow["'][^>]*\/>|<w:(?:vanish|webHidden)\b[^>]*\/>|<w:(?:pPrChange|rPrChange|sectPrChange)\b[^>]*>[\s\S]*?<\/w:(?:pPrChange|rPrChange|sectPrChange)>/gu, '');
}

const placeholder = /(?:\{\{[^{}]*\}\}|\[\[[^\]]*\]\]|\b[xX]{3,}\b|[XＸxｘ]{4,}|\.{3,}|…{1,})/u;
const genericTitle = /^(?:title|documenttitle|doctitle|标题|文档标题|题名)$/iu;
const titleMarker = /^(?:\{\{\s*(?:title|document[ _-]*title|标题|题名)\s*\}\}|\[\[\s*(?:title|标题|题名)\s*\]\])$/iu;
const bodyMarker = /^(?:\{\{\s*(?:body|content|document[ _-]*body|正文|内容)\s*\}\}|\[\[\s*(?:body|content|正文|内容)\s*\]\])$/iu;
const headingStyle = /(?:heading|标题|^h)[ _-]*[1-9]/iu;
const headingText = (text: string) => Boolean(text && text.length <= 90 && !/[。；;!?！？\r\n]/u.test(text) && !placeholder.test(text));

type Paragraph = { text: string; properties: string; run: string; centered: boolean; strong: boolean; styledTitle: boolean; styledHeading: boolean; numbered: boolean; drawing: boolean; caption: boolean };
type PhysicalSection = { header?: string; bodyHeading?: string; paragraphs: Paragraph[]; properties: string; breakParagraph?: Paragraph; width: number; height: number; table?: string; figureSlot: boolean; continuous: boolean };
type TemplateDocument = ReturnType<typeof templatePackage> & { sections: PhysicalSection[]; main: string; root: Node; body: Node;
  figureRelationships: Set<string> };
type DraftSection = { title: string; group?: string };

function profile(xml: string, paragraph: Node, styles: Map<string, string>): Paragraph {
  const properties = child(paragraph, 'w:pPr');
  const markRun = child(properties, 'w:rPr');
  const style = child(properties, 'w:pStyle')?.attributes['w:val'] ?? '';
  const styleName = styles.get(style) ?? style;
  const run = descendants(paragraph, 'w:r').find(node => textOf(node)) ?? child(paragraph, 'w:r');
  const runProperties = child(run, 'w:rPr') ?? markRun;
  const directStrong = child(runProperties, 'w:b');
  return {
    text: textOf(paragraph),
    properties: properties ? usableProperties(properties.children.filter(node => node.name !== 'w:sectPr').map(node => span(xml, node)).join('')) : '',
    run: usableProperties(span(xml, runProperties)),
    centered: child(properties, 'w:jc')?.attributes['w:val'] === 'center',
    strong: Boolean(directStrong && !['0', 'false', 'off'].includes(directStrong.attributes['w:val'])),
    styledTitle: genericTitle.test(key(styleName)),
    styledHeading: headingStyle.test(styleName) || Boolean(child(properties, 'w:outlineLvl')),
    numbered: Boolean(child(properties, 'w:numPr')),
    drawing: Boolean(descendants(paragraph, 'w:drawing').length || descendants(paragraph, 'w:pict').length),
    caption: /^(?:caption|图注|题注)$/iu.test(styleName),
  };
}

function sectionMeasure(section: Node, prefix: 'w:w' | 'w:h', first: string, last: string) {
  const size = Number(child(section, 'w:pgSz')?.attributes[prefix]);
  const margins = child(section, 'w:pgMar')?.attributes ?? {};
  const usable = size - Number(margins[first] ?? 0) - Number(margins[last] ?? 0);
  return Number.isFinite(usable) && usable > 0 ? usable : Infinity;
}

export function readAssistantWordTemplate(bytes: Buffer): TemplateDocument {
  try {
    const pkg = templatePackage(bytes);
    const main = pkg.xml.get(mainPart)!;
    const root = xmlTree(main);
    const body = child(root, 'w:body');
    if (root.name !== 'w:document' || root.attributes['xmlns:w'] !== wordNs || !body) throw Error(templateError);
    const styles = new Map<string, string>();
    const stylesXml = pkg.xml.get('word/styles.xml');
    if (stylesXml) for (const style of descendants(xmlTree(stylesXml), 'w:style'))
      styles.set(style.attributes['w:styleId'], child(style, 'w:name')?.attributes['w:val'] ?? style.attributes['w:styleId']);
    const relationXml = pkg.xml.get(relationPart);
    const links = new Map(relationXml ? xmlTree(relationXml).children.map(node =>
      [node.attributes.Id, node.attributes.Target.startsWith('/') ? node.attributes.Target.slice(1) : path.posix.join('word', node.attributes.Target)]) : []);
    const sections: PhysicalSection[] = [];
    let paragraphs: Paragraph[] = [], table: string | undefined;
    const addParagraph = (node: Node) => paragraphs.push(profile(main, node, styles));
    const addSection = (section: Node, last?: Paragraph) => {
      const heads = section.children.filter(node => node.name === 'w:headerReference');
      const feet = section.children.filter(node => node.name === 'w:footerReference');
      if ([...heads, ...feet].some(node => !pkg.xml.has(links.get(node.attributes['r:id']) ?? ''))) throw Error(templateError);
      const ref = heads.find(node => node.attributes['w:type'] === 'default') ?? heads[0];
      const headerXml = ref && pkg.xml.get(links.get(ref.attributes['r:id']) ?? '');
      if (ref && !headerXml) throw Error(templateError);
      const header = headerXml && descendants(xmlTree(headerXml), 'w:p').map(textOf).filter(headingText)[0];
      const bodyHeading = paragraphs.find(paragraph => paragraph.styledHeading && headingText(paragraph.text))?.text;
      sections.push({ header, bodyHeading, paragraphs, table, breakParagraph: last?.text ? undefined : last,
        properties: usableProperties(span(main, section)), width: sectionMeasure(section, 'w:w', 'w:left', 'w:right'),
        height: sectionMeasure(section, 'w:h', 'w:top', 'w:bottom'),
        figureSlot: !table && paragraphs.every(paragraph => !paragraph.text || paragraph.caption || paragraph.drawing),
        continuous: ['continuous', 'nextColumn'].includes(child(section, 'w:type')?.attributes['w:val'] ?? '') });
      paragraphs = [];
      table = undefined;
    };
    for (const node of body.children) {
      if (node.name === 'w:p') {
        addParagraph(node);
        const section = child(child(node, 'w:pPr'), 'w:sectPr');
        if (section) addSection(section, paragraphs[paragraphs.length - 1]);
      } else if (node.name === 'w:sectPr') addSection(node);
      else if (node.name === 'w:tbl') table ??= span(main, child(node, 'w:tblPr'));
      else if (node.name === 'w:sdt' || node.name === 'w:customXml') {
        for (const paragraph of descendants(node, 'w:p')) addParagraph(paragraph);
      }
    }
    if (!sections.length) addSection({ name: 'w:sectPr', start: 0, open: 0, end: 0, children: [], attributes: {}, text: '' });
    if (paragraphs.length || sections.length > 30) throw Error(templateError);
    return { ...pkg, main, root, body, sections, figureRelationships: new Set() };
  } catch { throw Error(templateError); }
}

export function inspectAssistantWordDraft(bytes: Buffer) {
  const { body, sections, xml, assets } = readAssistantWordTemplate(bytes);
  const relations = xml.get(relationPart);
  const imageIds = new Map(relations ? xmlTree(relations).children.filter(node => /\/image$/u.test(node.attributes.Type ?? ''))
    .map(({ attributes: { Id, Target } }) => [Id, Target.startsWith('/') ? Target.slice(1) : path.posix.join('word', Target)]) : []);
  const imageDigests = new Map<string, string>();
  const figures: { caption: string; paragraph: number; pageBreakBefore: boolean; widthEmu?: number; heightEmu?: number; imageSha256?: string }[] = [];
  const paragraphs: string[] = [];
  const paragraphSections: number[] = [];
  const paragraphHeadings: number[] = [];
  let sectionIndex = 0;
  const paragraphText = (node: Node): string => {
    if (node.name === 'w:t' || node.name === 'm:t') return node.text;
    if (node.name === 'w:tab') return '\t';
    if (node.name === 'w:br') return '\n';
    return node.children.map(paragraphText).join('');
  };
  for (const paragraph of descendants(body, 'w:p')) {
    const properties = child(paragraph, 'w:pPr');
    const currentSection = sectionIndex;
    if (child(properties, 'w:sectPr')) sectionIndex++;
    const text = paragraphText(paragraph).trim();
    const drawings = descendants(paragraph, 'w:drawing');
    if (!text && !drawings.length) continue;
    paragraphs.push(text);
    paragraphSections.push(currentSection);
    if (headingStyle.test(child(properties, 'w:pStyle')?.attributes['w:val'] ?? '') || child(properties, 'w:outlineLvl'))
      paragraphHeadings.push(paragraphs.length - 1);
    const pageBreak = child(child(paragraph, 'w:pPr'), 'w:pageBreakBefore');
    for (const drawing of drawings) {
      const refs = descendants(drawing, 'a:blip');
      if (refs.some(ref => !imageIds.has(ref.attributes['r:embed']))) throw Error(templateError);
      const target = refs.length === 1 ? imageIds.get(refs[0].attributes['r:embed']) : undefined;
      const asset = target ? assets.get(target) : undefined;
      if (target && !imageDigests.has(target) && asset) imageDigests.set(target, createHash('sha256').update(asset).digest('hex'));
      const extent = descendants(drawing, 'wp:extent')[0]?.attributes;
      const widthEmu = Number(extent?.cx), heightEmu = Number(extent?.cy);
      figures.push({ caption: descendants(drawing, 'wp:docPr')[0]?.attributes.descr ?? '', paragraph: paragraphs.length,
        ...(Number.isSafeInteger(widthEmu) && Number.isSafeInteger(heightEmu) && widthEmu > 0 && heightEmu > 0 ? { widthEmu, heightEmu } : {}),
        ...(target && imageDigests.has(target) ? { imageSha256: imageDigests.get(target) } : {}),
        pageBreakBefore: Boolean(pageBreak && !['off', 'false', '0'].includes(pageBreak.attributes['w:val'])) });
    }
  }
  if (!paragraphs.some(Boolean)) throw Error(templateError);
  return { paragraphs, paragraphSections, paragraphHeadings, sectionHeaders: sections.map(({ header, bodyHeading }) => header ?? bodyHeading ?? ''), sectionCount: sections.length,
    figures, figureCount: figures.length, formulaCount: descendants(body, 'm:oMath').length };
}

/** Compare the completed package with the original independently of the writer. */
export function inspectAssistantWordTemplateFidelity(original: Buffer, draft: Buffer, title: string) {
  const template = readAssistantWordTemplate(original);
  const result = readAssistantWordTemplate(draft);
  const mismatch = (part: string) => Error(`Word 草稿未保留原始模板的${part}。`);
  if (template.sections.length !== result.sections.length || template.sections.some((section, index) =>
    section.properties !== result.sections[index].properties)) throw mismatch('分节与页面设置');

  const styles = /^word\/(?:styles(?:WithEffects)?\.xml|numbering\.xml|fontTable\.xml|theme\/theme\d+\.xml)$/u;
  const headerFooter = /^word\/(?:header|footer)\d+\.xml$/u;
  const parts = [...template.xml].filter(([name]) => styles.test(name) || headerFooter.test(name));
  const roots = ['word/_rels/document.xml.rels', ...parts.map(([name]) => {
    const base = path.posix.basename(name);
    return path.posix.join(path.posix.dirname(name), '_rels', base + '.rels');
  })];
  const exact = new Set(parts.map(([name]) => name));
  for (const [name, xml] of parts) {
    const expected = headerFooter.test(name) ? safeDisplay(xml, text => placeholder.test(text), title) : xml;
    if (result.xml.get(name) !== expected) throw mismatch(headerFooter.test(name) ? '页眉页脚' : '样式资源');
  }
  for (const name of roots) {
    const templateRels = template.xml.get(name);
    if (!templateRels) continue;
    const actualRels = result.xml.get(name);
    const actual = new Map(actualRels ? xmlTree(actualRels).children.map(node => [node.attributes.Id, node.attributes]) : []);
    const folder = path.posix.dirname(path.posix.dirname(name));
    for (const { attributes } of xmlTree(templateRels).children) {
      const { Id, Target, Type } = attributes;
      const part = Target.startsWith('/') ? path.posix.normalize(Target.slice(1)) : path.posix.join(folder, Target);
      const asset = template.assets.get(part);
      if (!exact.has(part) && !(asset && name !== relationPart)) continue;
      if (actual.get(Id)?.Target !== Target || actual.get(Id)?.Type !== Type || (asset && !result.assets.get(part)?.equals(asset)))
        throw mismatch('资源引用');
    }
  }
  return { sections: result.sections.length, styleParts: parts.filter(([name]) => styles.test(name)).length,
    headerFooterParts: parts.filter(([name]) => headerFooter.test(name)).length };
}

export function assistantWordTemplateLayout(template: TemplateDocument, sections: DraftSection[], expected?: readonly string[]) {
  const originals = template.sections;
  const groups = sections.map(section => key(section.group ?? section.title));
  const titles = originals.map(section => {
    const header = key(section.header ?? '');
    const body = key(section.bodyHeading ?? '');
    return section.bodyHeading && groups.includes(body) && (!groups.includes(header) ||
      originals.filter(other => key(other.header ?? '') === header).length > 1) ? section.bodyHeading : section.header || section.bodyHeading || '';
  });
  if (expected?.length && (expected.length !== titles.length || expected.some((name, index) => key(name) !== key(titles[index]))))
    throw Error(mismatchError);
  if (originals.length === 1) return { titles, targets: sections.map(() => 0) };
  const keys = titles.map(key);
  if (keys.some(name => !name) || new Set(keys).size !== keys.length || !groups.length || groups[0] !== keys[0]) throw Error(mismatchError);
  let next = 0;
  const targets = groups.map(group => {
    if (group === keys[next + 1]) next++;
    else if (group !== keys[next] && keys.includes(group)) throw Error(mismatchError);
    return next;
  });
  if (next !== originals.length - 1) throw Error(mismatchError);
  return { titles, targets };
}

const decimalMarker = /^\s*(?:(\d+)[.．、)）]|[（(](\d+)[)）])(?!\d)\s*(?=\S)/u;
const listMarker = /^\s*(?:(?:\d+[.．、)）]|[（(]\d+[)）])(?!\d)\s*|[-+*]\s+)(?=\S)/u;
const propertyOrder = ['pStyle', 'keepNext', 'keepLines', 'pageBreakBefore', 'framePr', 'widowControl', 'numPr',
  'suppressLineNumbers', 'pBdr', 'shd', 'tabs', 'suppressAutoHyphens', 'kinsoku', 'wordWrap', 'overflowPunct',
  'topLinePunct', 'autoSpaceDE', 'autoSpaceDN', 'bidi', 'adjustRightInd', 'snapToGrid', 'spacing', 'ind',
  'contextualSpacing', 'mirrorIndents', 'suppressOverlap', 'jc', 'textDirection', 'textAlignment',
  'textboxTightWrap', 'outlineLvl', 'divId', 'cnfStyle', 'rPr', 'sectPr'];

function childrenXml(xml: string) {
  const parent = xmlTree(`<root>${xml}</root>`);
  const source = `<root>${xml}</root>`;
  return new Map(parent.children.map(node => [node.name, span(source, node)]));
}

const emptyParagraph: Paragraph = { text: '', properties: '', run: '', centered: false, strong: false,
  styledTitle: false, styledHeading: false, numbered: false, drawing: false, caption: false };
const originalHeading = (paragraph: Paragraph) => headingText(paragraph.text) &&
  (paragraph.styledHeading || paragraph.strong && !paragraph.numbered);

function originalTitle(section: PhysicalSection) {
  const first = section.paragraphs.find(paragraph => paragraph.text);
  return section.paragraphs.find(paragraph => paragraph.styledTitle || titleMarker.test(paragraph.text)) ??
    (first?.centered && first.strong && (placeholder.test(first.text) || first.text.length <= 150 && !first.styledHeading) ? first : undefined);
}

function formatParagraph(source: string, node: Node, prototype: Paragraph, mode: 'body' | 'heading' | 'table' | 'figure',
  pageBreak = false) {
  const generatedProperties = child(node, 'w:pPr');
  const properties = childrenXml(prototype.properties);
  const generated = generatedProperties?.children ?? [];
  const displayEquation = Boolean(child(node, 'm:oMathPara'));
  const center = mode === 'figure' || displayEquation;
  for (const name of ['w:keepNext', 'w:keepLines']) {
    const addition = generated.find(element => element.name === name);
    if (addition && !properties.has(name)) properties.set(name, span(source, addition));
  }
  const numbered = mode === 'body' && prototype.numbered && listMarker.test(textOf(node));
  if (!numbered) properties.delete('w:numPr');
  if (mode !== 'heading') properties.delete('w:pageBreakBefore');
  if (center) {
    properties.set('w:jc', '<w:jc w:val="center"/>');
    properties.set('w:keepLines', '<w:keepLines/>');
  }
  if (mode === 'figure') properties.set('w:keepNext', '<w:keepNext w:val="0"/>');
  if (center || mode === 'table') properties.delete('w:ind');
  if (pageBreak) properties.set('w:pageBreakBefore', '<w:pageBreakBefore/>');
  const ordered = [...properties].sort(([left], [right]) => propertyOrder.indexOf(left.slice(2)) - propertyOrder.indexOf(right.slice(2)));
  const pPr = ordered.length ? `<w:pPr>${ordered.map(([, xml]) => xml).join('')}</w:pPr>` : '';
  const firstText = descendants(node, 'w:t')[0];
  const content = node.children.filter(element => element !== generatedProperties).map(element => {
    if (element.name !== 'w:r') return span(source, element);
    const runPr = child(element, 'w:rPr');
    const bold = mode === 'table' && child(runPr, 'w:b') && !prototype.run.includes('<w:b');
    const styledRun = bold ? (prototype.run ? prototype.run.replace('</w:rPr>', '<w:b/></w:rPr>') : '<w:rPr><w:b/></w:rPr>') : prototype.run;
    const parts = element.children.filter(part => part !== runPr).map(part => numbered && part === firstText
      ? `<w:t xml:space="preserve">${encode(part.text.replace(listMarker, ''))}</w:t>` : span(source, part)).join('');
    // The drawing run does not use typeface formatting. Its caption does.
    return `<w:r>${child(element, 'w:drawing') ? '' : styledRun}${parts}</w:r>`;
  }).join('');
  return `<w:p>${pPr}${content}</w:p>`;
}

function makeHeading(text: string, profile: Paragraph) {
  const xml = `<w:p><w:pPr><w:keepNext/></w:pPr><w:r><w:t xml:space="preserve">${encode(text)}</w:t></w:r></w:p>`;
  return formatParagraph(xml, xmlTree(xml), profile, 'heading');
}

function formatTable(source: string, table: Node, layout: PhysicalSection, prototype: Paragraph) {
  const local = span(source, table);
  const tree = xmlTree(local);
  const existing = child(tree, 'w:tblPr');
  if (!existing) throw Error(templateError);
  const replaced = replaceNodes(local, [existing, ...descendants(tree, 'w:p'), ...descendants(tree, 'w:shd')], node =>
    node === existing ? layout.table ?? '<w:tblPr><w:tblW w:w="5000" w:type="pct"/></w:tblPr>' :
      node.name === 'w:p' ? formatParagraph(local, node, prototype, 'table') : '');
  const columns = descendants(tree, 'w:gridCol').length;
  const width = Number.isFinite(layout.width) && columns ? Math.floor(layout.width / columns) : undefined;
  return width ? replaced.replace(/(<w:(?:gridCol|tcW) w:w=")\d+/gu, `$1${width}`) : replaced;
}

export type AssistantWordTemplateDraft = DraftSection & { contents: string; figurePage?: boolean; literalBody?: boolean };

function sectionContents(section: PhysicalSection, drafts: AssistantWordTemplateDraft[], title: string, titleProfile?: Paragraph,
  bodyProfile?: Paragraph) {
  const candidates = section.paragraphs;
  const named = (text: string) => candidates.find(paragraph => paragraph !== titleProfile &&
    originalHeading(paragraph) && key(paragraph.text) === key(text));
  const headings = candidates.filter(paragraph => paragraph !== titleProfile && (originalHeading(paragraph) || paragraph.styledHeading));
  const normal = (paragraph: Paragraph) => paragraph !== titleProfile && !headings.includes(paragraph) && !paragraph.caption && !paragraph.drawing;
  const body = bodyProfile ?? candidates.find(paragraph => normal(paragraph) && paragraph.text && !paragraph.numbered) ??
    candidates.find(paragraph => normal(paragraph) && !paragraph.numbered) ?? emptyParagraph;
  const number = candidates.find(paragraph => paragraph.numbered);
  const literalNumbers = new Map<number, Paragraph>();
  for (const paragraph of candidates) {
    const match = decimalMarker.exec(paragraph.text);
    if (match) literalNumbers.set(Number(match[1] ?? match[2]), paragraph);
  }
  const literalSequence = literalNumbers.has(1) && literalNumbers.has(2);
  const first = candidates.find(paragraph => paragraph !== titleProfile && paragraph.text);
  const numberedSection = !headings.length && (first?.numbered || literalSequence && decimalMarker.test(first?.text ?? ''));
  const caption = candidates.find(paragraph => paragraph.caption) ?? candidates.find(paragraph => paragraph.centered && normal(paragraph)) ?? body;
  const labelKeys = (text: string) => text.split(/[;；]/u).map(key);
  const plannedLabels = new Set(drafts.flatMap(draft => labelKeys(draft.title)));
  const renderedLabels = new Set<string>();
  let output = titleProfile ? makeHeading(title, titleProfile) : '';
  let prior = '', priorGroup = '', figures = 0;
  const addHeading = (text: string, groupKey = '') => {
    const normalized = key(text);
    if (![prior, groupKey, key(title), key(section.header ?? '')].includes(normalized)) {
      const exact = named(text);
      const location = exact ? candidates.indexOf(exact) : -1;
      const blankBefore = location > 0 && !candidates[location - 1].text && !candidates[location - 1].drawing;
      if (output && blankBefore) {
        const id = location - 1;
        const blank = '<w:p/>';
        output += formatParagraph(blank, xmlTree(blank), candidates[id], 'body');
      }
      output += makeHeading(text, exact ?? headings[0] ?? body);
      renderedLabels.add(normalized);
    }
    prior = normalized;
  };
  for (const draft of drafts) {
    const groupKey = key(draft.group ?? '');
    if (groupKey !== priorGroup) renderedLabels.clear();
    if (draft.group && groupKey !== priorGroup && !numberedSection && !draft.figurePage) addHeading(draft.group);
    priorGroup = groupKey;
    // A writing batch may name sections that its preceding batch already wrote.
    // Keep authored body headings and omit only the redundant structural label.
    const original = named(draft.title);
    const redundantLabel = groupKey && (renderedLabels.has(key(draft.title)) ||
      !original && labelKeys(draft.title).every(label => renderedLabels.has(label)));
    if (!draft.figurePage && !numberedSection && !draft.literalBody && !redundantLabel)
      addHeading(draft.title, draft.title !== draft.group ? '' : groupKey);
    const following = original && candidates.slice(candidates.indexOf(original) + 1);
    const localBody = following?.[0] && normal(following[0]) ? following[0] : body;
    const fragments = `<root>${draft.contents}</root>`;
    const draftTree = xmlTree(fragments);
    for (const node of draftTree.children) {
      if (node.name === 'w:tbl') { output += formatTable(fragments, node, section, localBody); continue; }
      if (node.name !== 'w:p') throw Error(templateError);
      if (descendants(node, 'w:drawing').length) {
        const pageBreak = Boolean(draft.figurePage && (figures > 0 || section.continuous || output));
        output += formatParagraph(fragments, node, caption, 'figure', pageBreak);
        figures++;
      } else {
        const generatedHeading = /^Heading\d$/u.test(child(child(node, 'w:pPr'), 'w:pStyle')?.attributes['w:val'] ?? '');
        const text = textOf(node);
        const label = key(text);
        const templateHeading = named(text);
        const hasEquation = descendants(node, 'm:oMath').length > 0;
        // An authored heading can arrive as a plain paragraph, including in literal
        // content. Use its matching template paragraph's direct formatting.
        const useHeading = !numberedSection && (generatedHeading || Boolean(templateHeading && !hasEquation));
        if (!draft.literalBody && (generatedHeading || (plannedLabels.has(label) || templateHeading) && !hasEquation))
          renderedLabels.add(label);
        const marker = literalSequence && decimalMarker.exec(text);
        const literalNumber = marker ? literalNumbers.get(Number(marker[1] ?? marker[2])) ?? literalNumbers.get(2) : undefined;
        const source = useHeading ? templateHeading ?? headings[0] ?? localBody :
          number && listMarker.test(text) ? number : literalNumber ?? localBody;
        output += formatParagraph(fragments, node, source, useHeading ? 'heading' : 'body');
      }
    }
  }
  return output;
}

function appendSection(body: string, layout: PhysicalSection) {
  if (layout.breakParagraph) return body + `<w:p><w:pPr>${layout.breakParagraph.properties}${layout.properties}</w:pPr></w:p>`;
  const wrapped = `<root>${body}</root>`;
  const last = xmlTree(wrapped).children.pop();
  const pPr = last?.name === 'w:p' && child(last, 'w:pPr');
  if (!last || last.name !== 'w:p') return body + `<w:p><w:pPr>${layout.properties}</w:pPr></w:p>`;
  if (!pPr) return body.slice(0, last.open - '<root>'.length) + `<w:pPr>${layout.properties}</w:pPr>` + body.slice(last.open - '<root>'.length);
  const at = pPr.end - '</w:pPr>'.length - '<root>'.length;
  return body.slice(0, at) + layout.properties + body.slice(at);
}

function safeDisplay(xml: string, replacePlaceholders?: (text: string) => boolean, title = '') {
  const root = xmlTree(xml);
  const fields = [...descendants(root, 'w:instrText').map(node => node.text),
    ...descendants(root, 'w:fldSimple').map(node => node.attributes['w:instr'] ?? '')];
  if ([fields.join(''), fields.join(' ')].some(instructions =>
    /\b(?:DDE(?:AUTO)?|INCLUDEPICTURE|INCLUDETEXT|LINK|IMPORT|DATABASE|HYPERLINK|MACROBUTTON|EMBED|RD|AUTOTEXTLIST)\b/iu.test(instructions)))
    throw Error(templateError);
  const drop = ['w:commentRangeStart', 'w:commentRangeEnd', 'w:commentReference', 'w:del', 'w:moveFrom'].flatMap(name => descendants(root, name));
  if (['w:footnoteReference', 'w:endnoteReference'].some(name => descendants(root, name).length)) throw Error(templateError);
  const placeholders = replacePlaceholders ? descendants(root, 'w:p').filter(node => replacePlaceholders(textOf(node))) : [];
  const sanitized = replaceNodes(xml, [...drop, ...placeholders], node => {
    if (!placeholders.includes(node)) return '';
    const original = textOf(node);
    const hasTitle = titleMarker.test(original);
    const text = hasTitle ? `<w:r>${span(xml, child(child(node, 'w:r'), 'w:rPr'))}<w:t xml:space="preserve">${encode(title)}</w:t></w:r>` : '';
    return `<w:p>${span(xml, child(node, 'w:pPr'))}${text}</w:p>`;
  });
  const display = replacePlaceholders ? usableProperties(sanitized) : sanitized;
  return display.replace(/<\/?w:(?:ins|moveTo)\b[^>]*>/gu, '');
}

function fillBodySlots(template: TemplateDocument, title: string, drafts: AssistantWordTemplateDraft[]) {
  const all = descendants(template.body, 'w:p');
  const body = all.filter(node => bodyMarker.test(textOf(node)));
  if (!body.length) return;
  const titles = all.filter(node => titleMarker.test(textOf(node)));
  if (body.length !== 1 || titles.length > 1 ||
    [...body, ...titles].some(node => !template.body.children.includes(node))) throw Error(templateError);
  const styles = new Map<string, string>();
  const replacements = new Map<Node, string>([
    [body[0], sectionContents(template.sections[0], drafts, title, undefined, profile(template.main, body[0], styles))],
    ...titles.map(node => [node, makeHeading(title, profile(template.main, node, styles))] as const),
  ]);
  const source = safeDisplay(replaceNodes(template.main, [...replacements.keys()], node => {
    const content = replacements.get(node)!;
    return child(child(node, 'w:pPr'), 'w:sectPr') ? appendSection(content, template.sections[0]) : content;
  }));
  const document = child(xmlTree(source), 'w:body')!;
  return source.slice(document.open, document.end - '</w:body>'.length);
}

function appendToPart(xml: string, content: string) {
  const root = xmlTree(xml);
  if (root.open === root.end) {
    const at = root.end - 2;
    return xml.slice(0, at) + `>${content}</${root.name}>` + xml.slice(root.end);
  }
  const at = xml.lastIndexOf('</', root.end);
  return xml.slice(0, at) + content + xml.slice(at);
}

export function addAssistantWordTemplateImages(template: TemplateDocument, images: { png: Buffer; ratio: number }[]) {
  if (!images.length) return [];
  const rels = template.xml.get(relationPart) ??
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>';
  const relsRoot = xmlTree(rels);
  const ids = new Set(relsRoot.children.map(node => node.attributes.Id));
  const prefix = relsRoot.name.includes(':') ? relsRoot.name.split(':')[0] + ':' : '';
  let next = 1, links = '';
  const result = images.map(({ png, ratio }) => {
    while (ids.has(`rIdAssistantFigure${next}`) || template.assets.has(`word/media/assistant-figure-${next}.png`)) next++;
    const id = `rIdAssistantFigure${next}`, file = `assistant-figure-${next++}.png`;
    template.figureRelationships.add(id);
    template.assets.set(`word/media/${file}`, png);
    links += `<${prefix}Relationship Id="${id}" Type="${relationNs}/image" Target="media/${file}"/>`;
    return { id, file, ratio };
  });
  template.xml.set(relationPart, appendToPart(rels, links));
  const types = template.xml.get(typePart)!;
  const typesRoot = xmlTree(types);
  const typePrefix = typesRoot.name.includes(':') ? typesRoot.name.split(':')[0] + ':' : '';
  const pngType = typesRoot.children.find(node => node.attributes.Extension?.toLowerCase() === 'png');
  if (pngType && pngType.attributes.ContentType !== 'image/png') throw Error(templateError);
  if (!pngType) template.xml.set(typePart, appendToPart(types, `<${typePrefix}Default Extension="png" ContentType="image/png"/>`));
  return result;
}

export function writeAssistantWordTemplate(template: TemplateDocument, title: string, drafts: AssistantWordTemplateDraft[][]) {
  if (drafts.length !== template.sections.length || drafts.some(sections => !sections.length)) throw Error(mismatchError);
  const titles = template.sections.map(originalTitle);
  const titleAt = titles.findIndex(Boolean);
  const filled = drafts.length === 1 ? fillBodySlots(template, title, drafts[0]) : undefined;
  const body = filled ?? template.sections.map((layout, index) => {
    const content = sectionContents(layout, drafts[index], title, index === titleAt ? titles[index] : undefined);
    return index + 1 === drafts.length ? content + layout.properties : appendSection(content, layout);
  }).join('');
  const prefix = template.main.slice(0, template.root.open - 1) + (template.root.attributes['xmlns:m'] ? '' : ` xmlns:m="${mathNs}"`);
  const main = template.body.open === template.body.end
    ? prefix + template.main.slice(template.root.open - 1, template.body.open - 2) + `>${body}</w:body>` + template.main.slice(template.body.end)
    : prefix + template.main.slice(template.root.open - 1, template.body.open) + body + template.main.slice(template.body.end - '</w:body>'.length);
  const validated = child(xmlTree(main), 'w:body')!;
  const actualSections = validated.children.flatMap(node => {
    const section = node.name === 'w:sectPr' ? node : child(child(node, 'w:pPr'), 'w:sectPr');
    return section ? [usableProperties(span(main, section))] : [];
  });
  const expectedSections = template.sections.map(section => section.properties).filter(Boolean);
  if (actualSections.length !== expectedSections.length || actualSections.some((section, index) => section !== expectedSections[index]))
    throw Error(templateError);
  let physicalIndex = 0, drawingsInSection = 0;
  const writtenFigures = new Set<string>();
  for (const paragraph of validated.children) {
    if (paragraph.name !== 'w:p') continue;
    const drawings = descendants(paragraph, 'w:drawing');
    const generated = drawings.flatMap(drawing => {
      const id = descendants(drawing, 'a:blip')[0]?.attributes['r:embed'];
      return id && template.figureRelationships.has(id) ? [{ drawing, id }] : [];
    });
    const pPr = child(paragraph, 'w:pPr');
    if (generated.length) {
      const { drawing, id } = generated[0];
      const caption = descendants(drawing, 'wp:docPr')[0]?.attributes.descr;
      if (generated.length !== 1 || !caption || !descendants(paragraph, 'w:t').some(node => node.text === caption) || !child(pPr, 'w:keepLines') ||
        (template.sections[physicalIndex]?.figureSlot && drawingsInSection > 0 && !child(pPr, 'w:pageBreakBefore')))
        throw Error(templateError);
      drawingsInSection++;
      writtenFigures.add(id);
    }
    if (child(pPr, 'w:sectPr')) { physicalIndex++; drawingsInSection = 0; }
  }
  if (writtenFigures.size !== template.figureRelationships.size) throw Error(templateError);
  template.xml.set(mainPart, main);
  for (const [name, source] of template.xml) {
    if (/^word\/(?:header|footer)\d+\.xml$/u.test(name)) template.xml.set(name, safeDisplay(source, text => placeholder.test(text), title));
    else if (name === 'docProps/core.xml') template.xml.set(name,
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${encode(title)}</dc:title></cp:coreProperties>`);
    else if (name === 'docProps/app.xml') template.xml.set(name,
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"/>');
    else if (name === 'word/settings.xml') {
      const root = xmlTree(source);
      const drops = ['w:trackRevisions', 'w:mailMerge'].flatMap(tag => descendants(root, tag));
      template.xml.set(name, replaceNodes(source, drops));
    }
  }
  const referenced = new Set<string>();
  const documentLinks = new Set<string>();
  const documentReferences = new Set<string>();
  function collectRefs(node: Node) {
    for (const name of ['r:id', 'r:embed']) if (node.attributes[name]) documentReferences.add(node.attributes[name]);
    node.children.forEach(collectRefs);
  }
  collectRefs(validated);
  for (const [name, source] of template.xml) {
    if (!name.endsWith('.rels')) continue;
    const folder = name === '_rels/.rels' ? '' : path.posix.dirname(path.posix.dirname(name));
    const remove: Node[] = [];
    for (const node of xmlTree(source).children) {
      const target = node.attributes.Target.startsWith('/') ? node.attributes.Target.slice(1) : path.posix.join(folder, node.attributes.Target);
      if (name === relationPart && (template.xml.has(target) || template.assets.has(target))) documentLinks.add(node.attributes.Id);
      if (!template.assets.has(target)) continue;
      if (name === relationPart && !documentReferences.has(node.attributes.Id))
        remove.push(node);
      else referenced.add(target);
    }
    if (remove.length) template.xml.set(name, replaceNodes(source, remove));
  }
  if ([...documentReferences].some(id => !documentLinks.has(id))) throw Error(templateError);
  const types = template.xml.get(typePart)!;
  const detached = xmlTree(types).children.filter(node => {
    const part = node.attributes.PartName?.slice(1);
    return part && template.assets.has(part) && !referenced.has(part);
  });
  if (detached.length) template.xml.set(typePart, replaceNodes(types, detached));
  const zip = new template.AdmZip();
  for (const [name, source] of template.xml) zip.addFile(name, Buffer.from(source));
  for (const [name, source] of template.assets) if (referenced.has(name)) zip.addFile(name, source);
  return zip.toBuffer();
}
