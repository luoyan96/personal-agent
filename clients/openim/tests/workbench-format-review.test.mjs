import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { constants, runInNewContext } from 'node:vm';
import { buildLocalDshRuntime } from '../../../integrations/deepseek-harness/desktop/build.mjs';

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve('vite'))('esbuild');
const AdmZip = require('adm-zip');
const client = fileURLToPath(new URL('../', import.meta.url));
const archive = path.join(client, 'tools/plugins/dsh-research-workbench-0.7.2-deepchat-cordis.tgz');
const engine = path.join(client, 'tools/tectonic/tectonic.exe');
const installed = file => stat(file).then(info => info.isFile(), () => false);

async function load(name) {
  const { outputFiles } = await esbuild.build({ entryPoints: [path.join(client, `electron/main/${name}.ts`)], write: false,
    bundle: true, platform: 'node', format: 'cjs', external: ['electron', './localDshRuntime', 'adm-zip', 'saxes'] });
  const module = { exports: {} };
  let runtime;
  const loadModule = specifier => {
    if (specifier === 'electron') return {};
    if (specifier !== './localDshRuntime') return require(specifier);
    if (!runtime) {
      runtime = { exports: {} };
      runInNewContext(buildLocalDshRuntime(client).outputFiles[0].text,
        { module: runtime, exports: runtime.exports, require, process, Buffer, URL, setTimeout, clearTimeout });
    }
    return runtime.exports;
  };
  runInNewContext(outputFiles[0].text, { module, exports: module.exports, require: loadModule, process, Buffer, TextDecoder },
    { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER });
  return module.exports;
}

const formats = await load('workbenchFormatReview');
const plain = value => JSON.parse(JSON.stringify(value));
const digest = value => createHash('sha256').update(value).digest('hex');
const edition = 'http://schemas.openxmlformats.org';
const officeRel = `${edition}/officeDocument/2006/relationships`;
const packageRel = `${edition}/package/2006/relationships`;

test('PPT copy uses the installed importer and retains the custom master, theme, page layout, and original bytes', { skip: !await installed(archive) }, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'deepchat-ppt-template-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plugin = path.join(home, 'profiles/web/node_modules/dsh-research-workbench');
  await mkdir(path.join(plugin, 'lib/workbench'), { recursive: true });
  for (const file of ['package.json', 'lib/workbench/office.js', 'lib/workbench/office-import.js']) {
    const bytes = execFileSync('tar', ['-xOf', archive, `package/${file}`], { windowsHide: true });
    await writeFile(path.join(plugin, file), bytes);
  }
  const { renderAssistantWorkbenchOutput, inspectWorkbenchPresentationTemplate } = await load('assistantWorkbenchOutput');
  const base = await renderAssistantWorkbenchOutput('pptx', { title: 'Lab Brief', sections: [
    { title: 'Original title', body: 'Original observation' }, { title: 'Other title', body: 'Two lines in the plan' },
  ] }, home);
  const template = new AdmZip(base);
  const theme = 'ppt/theme/theme1.xml';
  template.updateFile(theme, Buffer.from(template.readAsText(theme).replace(/<a:accent1>[\s\S]*?<\/a:accent1>/u,
    '<a:accent1><a:srgbClr val="329268"/></a:accent1>')));
  const templateBytes = template.toBuffer();
  const original = path.join(home, 'source.pptx');
  await writeFile(original, templateBytes, { flag: 'wx' });
  assert.match(template.readAsText(theme), /329268/);
  const sourceLayouts = await inspectWorkbenchPresentationTemplate(home, await readFile(original));
  const sections = sourceLayouts.map((slide, index) => ({ title: `New title ${index + 1}`,
    body: slide.paragraphsByBodyBox.map(lines => Array.from({ length: lines }, () => 'Verified observation 19').join('\n')).join('\n\n') }));
  const output = await renderAssistantWorkbenchOutput('pptx', { title: 'Output', sections }, home, { templatePptx: await readFile(original) });
  assert.deepEqual(plain(formats.reviewWorkbenchPresentation(output, templateBytes)), {
    checked: ['2 页幻灯片的版式、母版与主题引用', '与指定原母版的样式对照'], unchecked: ['幻灯片实际呈现'], issues: [],
  });
  assert.match(new AdmZip(output).readAsText('ppt/slides/slide1.xml'), /Verified observation 19/);
  assert.equal(digest(await readFile(original)), digest(templateBytes));
  assert.match(formats.reviewWorkbenchPresentation(base, templateBytes).issues.join(' '), /原件存在差异/);
  await assert.rejects(renderAssistantWorkbenchOutput('pptx', { title: 'Output', sections: sections.slice(1) }, home,
    { templatePptx: await readFile(original) }), /页数和页序/);
  const broken = new AdmZip(output);
  broken.deleteFile('ppt/slideLayouts/_rels/slideLayout1.xml.rels');
  assert.match(formats.reviewWorkbenchPresentation(broken.toBuffer()).issues.join(' '), /母版或主题引用无效/);
});

function spreadsheet({ formula = 'SUM(B2:B3)', type = '', source = 'Data!$B$2:$B$3', includeChart = true } = {}) {
  const sheet = `${edition}/spreadsheetml/2006/main`;
  const chart = `${edition}/drawingml/2006/chart`;
  const drawing = `${edition}/drawingml/2006/spreadsheetDrawing`;
  const xml = (name, body) => zip.addFile(name, Buffer.from(body));
  const links = (name, type, target) => xml(name,
    `<Relationships xmlns="${packageRel}"><Relationship Id="rId1" Type="${officeRel}/${type}" Target="${target}"/></Relationships>`);
  const zip = new AdmZip();
  xml('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  xml('xl/workbook.xml', `<workbook xmlns="${sheet}" xmlns:r="${officeRel}"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  links('xl/_rels/workbook.xml.rels', 'worksheet', 'worksheets/sheet1.xml');
  xml('xl/worksheets/sheet1.xml', `<worksheet xmlns="${sheet}" xmlns:r="${officeRel}"><sheetData><row r="2"><c r="B2"><v>8</v></c></row><row r="3"><c r="B3"><v>11</v></c><c r="C3" ${type}><f>${formula}</f><v>19</v></c><c r="D3" t="inlineStr"><is><t>=SUM(#REF!)</t></is></c></row></sheetData><drawing r:id="rId1"/></worksheet>`);
  links('xl/worksheets/_rels/sheet1.xml.rels', 'drawing', '../drawings/drawing1.xml');
  xml('xl/drawings/drawing1.xml', `<wsDr xmlns="${drawing}" xmlns:c="${chart}" xmlns:r="${officeRel}"><oneCellAnchor><graphicFrame><c:chart r:id="rId1"/></graphicFrame></oneCellAnchor></wsDr>`);
  links('xl/drawings/_rels/drawing1.xml.rels', 'chart', '../charts/chart1.xml');
  if (includeChart) xml('xl/charts/chart1.xml', `<chartSpace xmlns="${chart}"><chart><plotArea><barChart><ser><val><numRef><f>${source}</f></numRef></val></ser></barChart></plotArea></chart></chartSpace>`);
  return zip.toBuffer();
}

test('Excel checks saved native formulas, error cells, and chart data references while leaving recalculation and rendering unverified', () => {
  const original = spreadsheet();
  const expected = digest(original);
  const reviewed = plain(formats.reviewWorkbenchSpreadsheet(original));
  assert.deepEqual(reviewed, { checked: ['1 个工作表，1 个公式单元格，1 张原生图表，1 处图表数据引用'],
    unchecked: ['Excel 公式重新计算与结果正确性', '图表数据区域与本次数据对照、实际呈现'], issues: [] });
  assert.deepEqual(plain(formats.reviewWorkbenchSpreadsheet(spreadsheet({ formula: 'IF(TRUE,"literal #REF!",\'Sheet #REF!\'!B2)' })).issues), []);
  assert.match(formats.reviewWorkbenchSpreadsheet(spreadsheet({ formula: 'SUM(#REF!)' })).issues.join(' '), /Data!C3 存在无效引用/);
  assert.match(formats.reviewWorkbenchSpreadsheet(spreadsheet({ type: 't="e"' })).issues.join(' '), /Data!C3 已保存错误值/);
  assert.match(formats.reviewWorkbenchSpreadsheet(spreadsheet({ source: 'Data!#REF!' })).issues.join(' '), /图表存在无效数据引用/);
  assert.match(formats.reviewWorkbenchSpreadsheet(spreadsheet({ includeChart: false })).issues.join(' '), /所属关系无法读取/);
  assert.equal(digest(original), expected);
});

const tex = Buffer.from('\\documentclass{article}\n\\begin{document}\nRecorded sample: 19 units.\n\\end{document}\n');

test('TeX states the unverified compile when the installed engine cannot be located', async t => {
  const temp = await mkdtemp(path.join(tmpdir(), 'deepchat-no-engine-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const original = path.join(temp, 'original.tex');
  await writeFile(original, tex, { flag: 'wx' });
  const report = plain(await formats.reviewWorkbenchTex(await readFile(original), path.join(temp, 'missing-engine')));
  assert.deepEqual(report.checked, ['LaTeX 源文件格式']);
  assert.match(report.unchecked.join(' '), /编译.*Tectonic/);
  assert.deepEqual(report.issues, []);
  assert.equal(digest(await readFile(original)), digest(tex));
});

test('TeX compile status comes from the real bundled Tectonic engine', { skip: !await installed(engine) }, async t => {
  const report = await formats.reviewWorkbenchTex(tex, engine);
  if (!report.checked.includes('Tectonic 编译并生成 PDF')) {
    assert.match(report.unchecked.join(' '), /本机宏包缓存或编译资源不可用|超过本次检查时限/);
    assert.equal(report.issues.length, 0);
    t.diagnostic(report.unchecked.join('、'));
    return;
  }
  const invalid = Buffer.from(tex.toString().replace('Recorded sample:', '\\definitelynotalatexmacro'));
  const failed = await formats.reviewWorkbenchTex(invalid, engine);
  assert.equal(failed.checked.includes('Tectonic 编译并生成 PDF'), false);
  assert.match(failed.issues.join(' '), /未生成有效的 PDF/);
});

test('the workbench TeX exporter produces reviewable escaped source and reports real compiler availability', { skip: !await installed(engine) }, async t => {
  const { renderAssistantWorkbenchOutput } = await load('assistantWorkbenchOutput');
  const latin = await renderAssistantWorkbenchOutput('tex', { title: 'Lab report', sections: [
    { title: 'Observations', body: 'Series_2 contained 19 usable records (95%).' },
  ] }, '');
  assert.match(latin.toString(), /\\documentclass\{article\}/);
  const latinReport = await formats.reviewWorkbenchTex(latin, engine);
  assert.deepEqual(plain(latinReport.issues), []);
  assert.match([...latinReport.checked, ...latinReport.unchecked].join(' '), /Tectonic 编译并生成 PDF|LaTeX 编译/);
  const source = await renderAssistantWorkbenchOutput('tex', { title: '组会记录', sections: [
    { title: '摘要', body: '本次合计 19 项，原始文件名为 series_2，比例为 95%。' },
  ] }, '');
  assert.match(source.toString(), /series\\_2/);
  const report = await formats.reviewWorkbenchTex(source, engine);
  assert.deepEqual(plain(report.issues), []);
  if (!report.checked.includes('Tectonic 编译并生成 PDF')) {
    assert.match(report.unchecked.join(' '), /LaTeX 编译/);
    t.diagnostic(report.unchecked.join('、'));
  }
});
