import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assistantWordGalleryNumbers, verifiedAssistantWordSectionHeaders, verifiedAssistantWordSectionSequence } from '../../../integrations/deepseek-harness/desktop/assistant-word-layout.ts';
import { buildLocalDshRuntime } from '../../../integrations/deepseek-harness/desktop/build.mjs';

const require = createRequire(import.meta.url);
const client = fileURLToPath(new URL('../', import.meta.url));
const archive = path.join(client, 'tools/plugins/dsh-research-workbench-0.7.2-deepchat-cordis.tgz');
const available = await stat(archive).then(value => value.isFile(), () => false);

test('Word layout uses source-backed complete reviewed sequences and explicit gallery headings', () => {
  const reference = { summary: 'Overview → Methods → Figures.', sources: [{ sourceRole: 'template', excerpt: 'Overview\nMethods' }] };
  const selected = [{ sourceRole: 'template', references: [reference] }];
  assert.deepEqual(verifiedAssistantWordSectionSequence(selected, ['methods', 'Overview', 'FIGURES']), ['Overview', 'Methods', 'Figures']);
  assert.equal(verifiedAssistantWordSectionSequence(selected, ['Overview', 'Methods']), undefined);
  assert.equal(verifiedAssistantWordSectionSequence([{ ...selected[0], sourceRole: 'instructions' }], ['Overview', 'Methods', 'Figures']), undefined);
  assert.equal(verifiedAssistantWordSectionSequence([{ ...selected[0], references: [{ ...reference, sources: [] }] }],
    ['Overview', 'Methods', 'Figures']), undefined);
  const physical = [{ ...selected[0], wordSectionHeaders: ['Overview', 'Methods', 'Figures'] }];
  assert.deepEqual(verifiedAssistantWordSectionHeaders(physical, ['Overview', 'Methods', 'Figures']), physical[0].wordSectionHeaders);
  assert.equal(verifiedAssistantWordSectionHeaders(physical, ['Overview', 'Methods']), undefined);
  assert.deepEqual(verifiedAssistantWordSectionHeaders([{ ...physical[0], wordSectionHeadersRequired: true }], []),
    physical[0].wordSectionHeaders);
  assert.equal(verifiedAssistantWordSectionHeaders(selected, ['Overview', 'Methods', 'Figures']), undefined);
  assert.equal(verifiedAssistantWordSectionHeaders([{ ...physical[0], wordSectionHeaders: ['Methods', 'Overview', 'Figures'] }],
    ['Overview', 'Methods', 'Figures']), undefined);
  assert.deepEqual(assistantWordGalleryNumbers('图１—图３'), ['1', '2', '3']);
  assert.deepEqual(assistantWordGalleryNumbers('Figures 2 through 3'), ['2', '3']);
  assert.deepEqual(assistantWordGalleryNumbers('Fig. 3 to 2'), []);
  assert.equal(assistantWordGalleryNumbers('Figure 1-3'), undefined);
  assert.equal(assistantWordGalleryNumbers('Figure 2 as referenced above'), undefined);
});

async function runElectronWordTest(t, source, useExporter = false) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'acceptcat-word-figures-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (useExporter) {
    const plugin = path.join(root, 'profiles/web/node_modules/dsh-research-workbench');
    await mkdir(path.join(plugin, 'lib/workbench'), { recursive: true });
    for (const name of ['package.json', 'lib/workbench/office.js']) {
      const bytes = execFileSync('tar', ['-xOf', archive, `package/${name}`], { windowsHide: true });
      await writeFile(path.join(plugin, name), bytes);
    }
  }
  const esbuild = createRequire(require.resolve('vite'))('esbuild');
  await esbuild.build({
    absWorkingDir: path.join(client, 'electron'),
    entryPoints: ['main/assistantWorkbenchOutput.ts', 'main/assistantWordMath.ts', 'main/assistantWordTemplate.ts', 'main/taskDshManage.ts', 'utils/dshPlugin.ts'],
    outbase: '.', outdir: root, platform: 'node', format: 'cjs', target: 'node16',
  });
  const bridge = await readFile(path.join(root, 'main/taskDshManage.js'), 'utf8');
  assert.doesNotMatch(bridge, /require\(["'](?:\.\.\/)+integrations\//u);
  buildLocalDshRuntime(client, path.join(root, 'main/localDshRuntime.js'));
  await cp(path.dirname(require.resolve('adm-zip/package.json')), path.join(root, 'node_modules/adm-zip'), { recursive: true });
  const saxesPackage = require.resolve('saxes/package.json');
  await cp(path.dirname(saxesPackage), path.join(root, 'node_modules/saxes'), { recursive: true });
  await cp(path.dirname(createRequire(saxesPackage).resolve('xmlchars/package.json')), path.join(root, 'node_modules/xmlchars'), { recursive: true });
  const runner = path.join(root, 'runner.cjs');
  await writeFile(runner, `
const { app, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { assistantWordFigurePlacementProblem, renderAssistantWorkbenchOutput } = require('./main/assistantWorkbenchOutput.js');
const { inspectAssistantWordDraft } = require('./main/assistantWordTemplate.js');
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
app.setPath('userData', path.join(__dirname, 'electron-data'));
app.whenReady().then(async () => {
${source}
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = execFileSync(require('electron'), [runner], { cwd: root, env, windowsHide: true, timeout: 60000, encoding: 'utf8' });
  if (result.trim()) t.diagnostic(result.trim());
}

test('real Electron produces Word figures, tables and section hierarchy from approved structure', {
  skip: !available && 'Pinned Office exporter bundle has not been prepared',
}, t => runElectronWordTest(t, `
  const value = {
    title: '图文核对',
    sections: [
      { group: '处理步骤', title: '校验', body: '图文核对\\n检查输入。见图1。\\n另行登记输入。' },
      { group: '处理步骤', title: '记录', body: '交回成果。见图2。' },
    ],
    figures: [
      { caption: '资料处理流程', nodes: ['读取原件', '核对版本', '确认使用范围'], sectionIndex: 1 },
      { caption: '结果确认流程', nodes: ['检查数据', '写出摘要'], sectionIndex: 2 },
    ],
  };
  const output = await renderAssistantWorkbenchOutput('docx', value, __dirname);
  const checked = inspectAssistantWordDraft(output);
  assert.equal(checked.sectionCount, 1);
  assert.equal(checked.figureCount, 2);
  assert.equal(checked.figureCount, checked.figures.length);
  assert.ok(checked.figures.every(({ widthEmu, heightEmu, imageSha256 }) => widthEmu > 0 && heightEmu > 0 && /^[a-f0-9]{64}$/.test(imageSha256)));
  assert.match(checked.paragraphs[checked.figures[0].paragraph - 1], /资料处理流程/);
  const plates = { title: 'Verification record', sections: [{ title: 'Figure plates', body: '' }],
    figures: [{ caption: 'Figure 1 Workflow', nodes: ['Review the inputs', 'Verify the result'], sectionIndex: 1 }] };
  const pictureOnly = inspectAssistantWordDraft(await renderAssistantWorkbenchOutput('docx', plates, __dirname));
  assert.deepEqual(pictureOnly.paragraphs, ['Verification record', 'Figure plates', 'Figure 1 Workflow']);
  await assert.rejects(renderAssistantWorkbenchOutput('docx', { ...plates, figures: [] }, __dirname), /有效成果内容/);
  const zip = new AdmZip(output);
  const xml = zip.readAsText('word/document.xml');
  assert.equal([...xml.matchAll(/图文核对/g)].length, 1);
  assert.equal([...xml.matchAll(/w:val="Heading1"/g)].length, 1);
  assert.equal([...xml.matchAll(/w:val="Heading2"/g)].length, 2);
  assert.match(zip.readAsText('word/styles.xml'), /w:styleId="Heading2"/);
  assert.match(xml, /图1　资料处理流程/);
  assert.match(xml, /图2　结果确认流程/);
  assert.doesNotMatch(xml, /工作台生成的结构示意/);
  assert.ok(xml.indexOf('图1　') < xml.indexOf('交回成果'));
  assert.ok(xml.indexOf('检查输入。见图1。') < xml.indexOf('图1　') && xml.indexOf('图1　') < xml.indexOf('另行登记输入。'));
  for (const block of xml.split('<w:p>').filter(block => block.includes('<wp:inline'))) {
    const paragraph = block.split('</w:p>')[0];
    assert.match(paragraph, /<w:keepLines\\/>/);
    assert.match(paragraph, /<\\/w:drawing>.*<w:br\\/>.*<w:t xml:space="preserve">图[12]　/);
  }
  const relationships = zip.readAsText('word/_rels/document.xml.rels');
  assert.match(zip.readAsText('[Content_Types].xml'), /Extension="png"/);
  assert.doesNotMatch(relationships, /TargetMode="External"/);
  for (const number of [1, 2]) {
    assert.ok(relationships.includes('media/assistant-figure-' + number + '.png'));
    const image = nativeImage.createFromBuffer(zip.readFile('word/media/assistant-figure-' + number + '.png'));
    const size = image.getSize(), bitmap = image.toBitmap();
    assert.ok(size.width >= 440);
    const x = Math.round(48 * size.width / 880), y = Math.round(36 * size.width / 880);
    assert.deepEqual([...bitmap.subarray((y * size.width + x) * 4, (y * size.width + x) * 4 + 3)], [250, 245, 231 + number * 3]);
  }
  const single = await renderAssistantWorkbenchOutput('docx', {
    title: '单图', body: '核对其中的步骤。', figures: [{ caption: '两步核对', nodes: ['读取', '确认'] }],
  }, __dirname);
  const singleZip = new AdmZip(single);
  assert.equal(singleZip.getEntries().filter(entry => /word\\/media\\/.+\\.png$/u.test(entry.entryName)).length, 1);
  const singleImage = nativeImage.createFromBuffer(singleZip.readFile('word/media/assistant-figure-1.png'));
  assert.deepEqual(singleImage.getSize(), { width: 880, height: 166 });
  assert.match(singleZip.readAsText('word/document.xml'), /图1　两步核对/);
  const maximum = {
    title: '八幅图验证',
    sections: Array.from({ length: 3 }, (_, index) => ({ title: '章节 ' + (index + 1), body: '对应的图示段落 ' + (index + 1) })),
    figures: Array.from({ length: 8 }, (_, index) => ({
      caption: '长节点示意 ' + (index + 1), sectionIndex: Math.floor(index / 3) + 1,
      nodes: Array.from({ length: 7 }, (_, row) => '步骤' + (row + 1) + '说明。'.repeat(16) + '终'),
    })),
  };
  const eightFigures = await renderAssistantWorkbenchOutput('docx', maximum, __dirname);
  const eightZip = new AdmZip(eightFigures);
  const eightXml = eightZip.readAsText('word/document.xml');
  const eightRelationships = eightZip.readAsText('word/_rels/document.xml.rels');
  assert.equal(eightZip.getEntries().filter(entry => entry.entryName.startsWith('word/media/')).length, 8);
  assert.ok(eightFigures.length < 10 * 1024 * 1024, 'the eight-figure result fits the existing direct archive upload limit');
  assert.doesNotMatch(eightRelationships, /TargetMode="External"/);
  let previousFigure = -1, pngBytes = 0;
  for (const [index, { caption, sectionIndex }] of maximum.figures.entries()) {
    const number = index + 1;
    const imageName = 'assistant-figure-' + number + '.png';
    assert.ok(eightRelationships.includes('Id="rIdAssistantFigure' + number + '"'));
    assert.ok(eightRelationships.includes('Target="media/' + imageName + '"'));
    const png = eightZip.readFile('word/media/' + imageName);
    assert.ok(png.length <= 2 * 1024 * 1024);
    assert.deepEqual(nativeImage.createFromBuffer(png).getSize(), { width: 880, height: 586 });
    pngBytes += png.length;
    const reference = eightXml.indexOf('r:embed="rIdAssistantFigure' + number + '"');
    assert.ok(reference > previousFigure && reference > eightXml.indexOf('对应的图示段落 ' + sectionIndex));
    assert.ok(sectionIndex === 3 || reference < eightXml.indexOf('对应的图示段落 ' + (sectionIndex + 1)));
    assert.ok(eightXml.indexOf('图' + number + '　' + caption, reference) > reference);
    previousFigure = reference;
  }
  console.log('8 figures at 880 × 586: PNG bytes ' + pngBytes + ', DOCX bytes ' + eightFigures.length);
  await assert.rejects(renderAssistantWorkbenchOutput('docx', {
    ...maximum, figures: [...maximum.figures, maximum.figures[7]],
  }, __dirname), /最多可插入 8 张/);
  await assert.rejects(renderAssistantWorkbenchOutput('docx', {
    ...maximum, figures: maximum.figures.slice().reverse(),
  }, __dirname), /按正文顺序/);
  const numbered = await renderAssistantWorkbenchOutput('docx', {
    title: '原图号核对', sections: maximum.sections,
    figures: [
      { caption: '未编号的入口示意', nodes: ['读取', '整理'], sectionIndex: 1 },
      { caption: '图 １　原始流程', nodes: ['建立记录', '保存'], sectionIndex: 1 },
      { caption: 'Fig.1 — Same workflow', nodes: ['建立　记录', '保存'], sectionIndex: 2 },
      { caption: '附图1　另一流程', nodes: ['核验数据', '对照'], sectionIndex: 2 },
      { caption: '图二：义项复核', nodes: ['读取', '核对'], sectionIndex: 3 },
      { caption: '图2　重复引用', nodes: ['读取', '核对'], sectionIndex: 3 },
      { caption: '未编号的尾部示意', nodes: ['汇总', '确认'], sectionIndex: 3 },
    ],
  }, __dirname);
  const numberedZip = new AdmZip(numbered);
  const numberedXML = numberedZip.readAsText('word/document.xml');
  assert.equal(numberedZip.getEntries().filter(entry => entry.entryName.startsWith('word/media/')).length, 5);
  const numberedCaptions = [
    '图3　未编号的入口示意',
    '图 １　原始流程（同号不同示意，第1幅）',
    'Fig.1 — Same workflow（同号不同示意，第1幅）',
    '附图1　另一流程（同号不同示意，第2幅）',
    '图二：义项复核',
    '图2　重复引用',
    '图4　未编号的尾部示意',
  ];
  const imageNumbers = [1, 2, 2, 3, 4, 4, 5];
  let priorCaption = -1;
  for (const [index, caption] of numberedCaptions.entries()) {
    const drawing = numberedXML.indexOf('r:embed="rIdAssistantFigure' + imageNumbers[index] + '"', priorCaption + 1);
    const position = numberedXML.indexOf(caption + '</w:t>', drawing);
    assert.ok(drawing > priorCaption && position > drawing, caption);
    priorCaption = position;
  }
  assert.doesNotMatch(numberedXML, /图[1-7]　(?:图|附图|Fig)/);
  const paged = {
    title: '综合项目文件',
    sections: [
      { group: '摘要', title: 'Figure 1', body: 'The first diagram is also included in the figure collection.' },
      { group: '工作说明', title: '设计方法', body: '方法总述。\\n### 实施阶段\\n\\n先完成校验。' },
      { group: '工作说明', title: '结果记录', body: '记录核对过程中遇到的情况以及处理方法。\\n来源记录\\n[1] 原始材料以及后续核对使用的相关文档。' },
      { group: '图示汇总', title: 'Figures 1 through 3', body: 'Examples for the three steps.' },
    ],
    figures: [
      { caption: 'Figure 1 Intake & assessment', nodes: ['收集', '核验'], sectionIndex: 1 },
      { caption: 'Figure 2 Adjustment', nodes: ['筛选', '调整'], sectionIndex: 4 },
      { caption: 'Figure 3 Verification', nodes: ['对照', '记录'], sectionIndex: 4 },
    ],
  };
  const layout = { templateSections: ['摘要', '工作说明', '图示汇总'], validateFigureSections: true };
  const pagedZip = new AdmZip(await renderAssistantWorkbenchOutput('docx', paged, __dirname, layout));
  const pagedXml = pagedZip.readAsText('word/document.xml');
  const pages = [''];
  for (const block of pagedXml.split('<w:p>').slice(1)) {
    const paragraph = block.split('</w:p>')[0];
    pages[pages.length - 1] += paragraph;
    if (paragraph.includes('<w:sectPr>')) pages.push('');
  }
  assert.equal(pages.length, 3);
  assert.equal(pagedXml.split('<w:type w:val="nextPage"/>').length - 1, 3);
  assert.doesNotMatch(pagedXml, /<w:headerReference|工作台生成的结构示意/);
  assert.equal(pagedZip.getEntries().filter(entry => entry.entryName.startsWith('word/media/')).length, 3);
  assert.match(pages[0], /摘要.*rIdAssistantFigure1/);
  assert.match(pages[1], /工作说明.*设计方法.*结果记录/);
  assert.ok(pages[1].includes('<w:keepNext/></w:pPr><w:r><w:t xml:space="preserve">实施阶段</w:t>'));
  assert.ok(pages[1].includes('<w:keepNext/></w:pPr><w:r><w:t xml:space="preserve"></w:t>'));
  assert.ok(pages[1].includes('<w:keepNext/></w:pPr><w:r><w:t xml:space="preserve">来源记录</w:t>'));
  assert.doesNotMatch(pages[1], /rIdAssistantFigure/);
  assert.match(pages[2], /图示汇总.*rIdAssistantFigure1.*rIdAssistantFigure2.*rIdAssistantFigure3/);
  assert.equal([...pagedXml.matchAll(/r:embed="rIdAssistantFigure1"/g)].length, 2);
  assert.equal(new Set([...pagedXml.matchAll(/<wp:docPr id="([0-9]+)"/g)].map(match => match[1])).size, 4);
  const physicalZip = new AdmZip(await renderAssistantWorkbenchOutput('docx', paged, __dirname,
    { ...layout, templateHeaders: layout.templateSections }));
  const physicalXml = physicalZip.readAsText('word/document.xml');
  assert.deepEqual([...physicalXml.matchAll(/<w:headerReference [^>]+r:id="([^"]+)"/g)].map(match => match[1]),
    ['rIdAssistantHeader1', 'rIdAssistantHeader2', 'rIdAssistantHeader3']);
  const physicalRels = physicalZip.readAsText('word/_rels/document.xml.rels');
  for (const [index, heading] of layout.templateSections.entries()) {
    const file = 'header-assistant-' + (index + 1) + '.xml';
    assert.ok(physicalRels.includes('Target="' + file + '"'));
    assert.ok(physicalZip.readAsText('[Content_Types].xml').includes('PartName="/word/' + file + '"'));
    assert.ok(physicalZip.readAsText('word/' + file).includes('>' + heading + '</w:t>'));
    assert.ok(!physicalXml.includes('>' + heading + '</w:t>'));
  }
  assert.equal([...physicalXml.matchAll(/r:embed="rIdAssistantFigure1"/g)].length, 2);
  const unpaged = new AdmZip(await renderAssistantWorkbenchOutput('docx', paged, __dirname));
  assert.equal([...unpaged.readAsText('word/document.xml').matchAll(/<w:sectPr>/g)].length, 1);
  await assert.rejects(renderAssistantWorkbenchOutput('docx', paged, __dirname,
    { ...layout, templateSections: ['工作说明', '摘要', '图示汇总'] }), /模板顺序不一致/);
  const missingFigure = { ...paged, figures: paged.figures.slice(0, 2) };
  assert.deepEqual(assistantWordFigurePlacementProblem(missingFigure), { sectionIndex: 4, message: '章节「Figures 1 through 3」未找到可唯一对应的图 3。' });
  await assert.rejects(renderAssistantWorkbenchOutput('docx', missingFigure, __dirname, layout), /唯一对应的图 3/);
  for (const figure of [
    { caption: 'file:///outside', nodes: ['a', 'b'] },
    { caption: '图示', nodes: ['a', 'b'], sectionIndex: 3 },
    { caption: '图示', nodes: ['a', 'b'], url: 'https://example.invalid' },
    { caption: '<w:p/>', nodes: ['a', 'b'] },
  ]) await assert.rejects(renderAssistantWorkbenchOutput('docx', { ...value, figures: [figure] }, __dirname));
  const literal = await renderAssistantWorkbenchOutput('docx', { title: '逐字保留', body: '逐字保留\\n原始正文' }, __dirname);
  assert.equal([...new AdmZip(literal).readAsText('word/document.xml').matchAll(/逐字保留/g)].length, 2);
  const pipeRows = [
    '|来源|模型|结果|',
    '|甲|拟合|通过|',
    '|乙||保留空单元格|',
    '|丙|A' + String.fromCharCode(92) + '|B|转义竖线|',
    '|丁|&值|确认|',
  ];
  const formula = '偏差幅值等于 |x| + |y|。';
  const standalone = '|x| + |y|';
  const mismatch = ['|一|二|', '|三|', '|四|五|'];
  const twoRows = ['|短|甲|', '|短|乙|'];
  const codeFence = String.fromCharCode(96).repeat(3);
  const section = [formula, '', standalone, '', ...pipeRows, '', ...mismatch, '', ...twoRows, '',
    codeFence, '', ...pipeRows, '', codeFence].join('\\r\\n');
  const tableDoc = await renderAssistantWorkbenchOutput('docx', {
    title: '表格核对', sections: [{ title: '数据', body: section }, { title: '结论', body: '完成核对。' }],
  }, __dirname);
  const tableXML = new AdmZip(tableDoc).readAsText('word/document.xml');
  const tables = tableXML.split('<w:tbl>').slice(1);
  assert.equal(tables.length, 1);
  const table = tables[0].split('</w:tbl>')[0];
  assert.equal([...table.matchAll(/<w:tr>/g)].length, 5);
  assert.equal([...table.matchAll(/<w:tc>/g)].length, 15);
  assert.ok(table.includes('<w:t xml:space="preserve"></w:t>'));
  assert.ok(table.includes('A|B'));
  assert.ok(table.includes('&amp;值'));
  for (const raw of [formula, standalone, ...mismatch, ...twoRows, pipeRows[0]]) assert.ok(tableXML.includes(raw), raw);
  const literalTable = await renderAssistantWorkbenchOutput('docx', { title: '逐字保留', body: pipeRows.join('\\n') }, __dirname);
  const literalTableXML = new AdmZip(literalTable).readAsText('word/document.xml');
  assert.ok(!literalTableXML.includes('<w:tbl>'));
  for (const raw of pipeRows.slice(0, 4)) assert.ok(literalTableXML.includes(raw), raw);
  const slash = String.fromCharCode(92);
  const unsupported = '$$' + slash + 'unsupported{x}$$';
  const equationDoc = await renderAssistantWorkbenchOutput('docx', {
    title: '结构核对', sections: [{ group: '一级说明', title: '二级说明', body: [
      '### 3.1 统计', '以下有 $x_i^2$，并按原输入保留 $12 到 $18。',
      '$$', slash + 'frac{a_i}{b^2} = ' + slash + 'sqrt{c}', '$$', unsupported,
      '$$' + slash + 'left(' + slash + 'sqrt[3]{x}' + slash + 'right)$$',
      '条件 | 结果', ':--- | ---:', '条件 A | $x^2$', '表格结束。',
    ].join('\\n') }],
  }, __dirname);
  const equationZip = new AdmZip(equationDoc);
  assert.ok(inspectAssistantWordDraft(equationDoc).formulaCount >= 4);
  const equationXML = equationZip.readAsText('word/document.xml');
  assert.match(equationXML, /w:val="Heading3".*>3\\.1 统计</);
  assert.match(equationXML, /<m:sSubSup>/);
  assert.match(equationXML, /<m:oMathPara><m:oMathParaPr><m:jc m:val="centerGroup".*<m:oMath><m:f><m:num>.*<m:den>.*<m:rad>/);
  assert.match(equationXML, /<m:d><m:dPr>.*<m:rad><m:deg>.*>3<.*<\\/m:deg>/);
  assert.ok(equationXML.includes(unsupported) && equationXML.includes('$12 到 $18'));
  assert.match(equationXML, /<w:tbl>.*<w:insideV w:val="single".*<w:tblHeader\\/>.*条件 A.*<m:sSup>.*<\\/w:tbl>/);
  assert.doesNotMatch(equationXML, /条件 \\| 结果|:--- \\| ---:/);
  const editable = await renderAssistantWorkbenchOutput('docx', {
    title: 'Technical expression rendering',
    sections: [{ title: 'Definitions', body: [
      '$$z_j=' + slash + 'sum_{' + slash + 'ell}' + slash + 'left[x_{j' + slash + 'ell}/R_' + slash + 'ell-1' + slash + 'right]_+$$',
      '$$H=A(P' + slash + 'setminus M),' + slash + 'quad ' + slash + 'bar y_b=0.$$',
      '$$' + slash + 'mathcal W=' + slash + '{w' + slash + 'geq0:' + slash + '|w-p' + slash + '|_1' + slash + 'leq' + slash + 'varepsilon' + slash + '}.$$',
      'The estimate ' + slash + 'bar y is compared with the baseline.',
    ].join('\\n') }],
  }, __dirname);
  const editableXML = new AdmZip(editable).readAsText('word/document.xml');
  assert.equal(editableXML.split('<m:oMathPara>').length - 1, 3);
  assert.equal(editableXML.split('<m:bar>').length - 1, 2);
  assert.match(editableXML, /<m:scr m:val="script"/);
  assert.ok(editableXML.includes('ℓ') && editableXML.includes('∖'));
  for (const literal of ['$$', slash + 'bar', slash + 'quad', slash + 'mathcal']) assert.ok(!editableXML.includes(literal));
  const literalFormula = await renderAssistantWorkbenchOutput('docx', { title: '逐字保留', body: '$x_i^2$' }, __dirname);
  assert.match(new AdmZip(literalFormula).readAsText('word/document.xml'), />\\$x_i\\^2\\$</);

`, true));

test('real Electron fills and checks the original Word template without an exporter plug-in', t => runElectronWordTest(t, `
  const original = new AdmZip();
  const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const heads = ['Overview', 'Procedure', 'Appendix'];
  const part = (name, content) => original.addFile(name, Buffer.from(content));
  part('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  part('_rels/.rels', '<Relationships xmlns="' + pkg + '"><Relationship Id="rDoc" Type="' + rel + '/officeDocument" Target="word/document.xml"/></Relationships>');
  const section = index => '<w:sectPr><w:headerReference w:type="default" r:id="rHeader' + index + '"/>' +
    (index === 0 ? '<w:footerReference w:type="default" r:id="rFooter"/>' : '<w:pgNumType w:start="' + (index + 2) + '"/>') +
    '<w:pgSz w:w="10000" w:h="15000"/><w:pgMar w:left="1100" w:right="1000" w:top="1300" w:bottom="900"/></w:sectPr>';
  const paragraph = (value, pPr = '', rPr = '') => '<w:p><w:pPr>' + pPr + '</w:pPr><w:r><w:rPr><w:rFonts w:ascii="Source Serif"/>' + rPr +
    '</w:rPr><w:t>' + value + '</w:t></w:r></w:p>';
  const numberPr = '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr>';
  part('word/document.xml', '<w:document xmlns:w="' + word + '" xmlns:r="' + rel + '"><w:body>' +
    paragraph('OLD CASE XXXX', '<w:ind w:firstLine="410"/>' + section(0)) +
    paragraph('{{title}}', '<w:jc w:val="center"/>', '<w:b/><w:highlight w:val="yellow"/>') +
    paragraph('Steps', '<w:spacing w:before="123"/>', '<w:b/>') + paragraph('OLD NUMBERED EXAMPLE', numberPr) +
    '<w:p><w:pPr>' + section(1) + '</w:pPr></w:p>' +
    '<w:p><w:pPr><w:jc w:val="center"/></w:pPr></w:p>' + section(2) + '</w:body></w:document>');
  const sampleStyles = '<w:styles xmlns:w="' + word + '"><w:style w:type="paragraph" w:styleId="Source"><w:name w:val="Source"/></w:style></w:styles>';
  const numbering = '<w:numbering xmlns:w="' + word + '"><w:num w:numId="7"><w:abstractNumId w:val="1"/></w:num></w:numbering>';
  part('word/styles.xml', sampleStyles);
  part('word/numbering.xml', numbering);
  heads.forEach((name, index) => part('word/header' + index + '.xml', '<w:hdr xmlns:w="' + word + '">' +
    paragraph(name, '<w:jc w:val="right"/>', '<w:highlight w:val="yellow"/>') + '</w:hdr>'));
  part('word/footer1.xml', '<w:ftr xmlns:w="' + word + '"><w:p><w:fldSimple w:instr="PAGE"/></w:p></w:ftr>');
  const relationships = '<Relationships xmlns="' + pkg + '">' +
    heads.map((_, index) => '<Relationship Id="rHeader' + index + '" Type="' + rel + '/header" Target="header' + index + '.xml"/>').join('') +
    '<Relationship Id="rFooter" Type="' + rel + '/footer" Target="footer1.xml"/>' +
    '<Relationship Id="rStyles" Type="' + rel + '/styles" Target="styles.xml"/>' +
    '<Relationship Id="rNumber" Type="' + rel + '/numbering" Target="numbering.xml"/></Relationships>';
  part('word/_rels/document.xml.rels', relationships);
  const draft = { title: 'Verification from original', sections: [
    { title: 'Overview', body: 'Compare $x_i^2$ values with ' + String.fromCharCode(92) + 'rho and ' +
      String.fromCharCode(92) + '(1+' + String.fromCharCode(92) + 'frac12' + String.fromCharCode(92) + '). See Figure 1.' },
    { title: 'Steps', group: 'Procedure', body: '1. Compare versions.' },
    { title: 'Figures 1 to 2', group: 'Appendix', body: 'Figure 1\\nFigure 1: Version comparison\\nSee Figure 1 below.\\n' +
      'See Figure 1: The versions are compared before signing.\\nFigure 2\\nRefer to Figure 2: Store a signed version.' },
  ], figures: [
    { caption: 'Figure 1 Version comparison', nodes: ['Read', 'Compare'], sectionIndex: 1 },
    { caption: 'Figure 2 Record storage', nodes: ['Write', 'Save'], sectionIndex: 3 },
  ] };
  const templateOptions = { templateDocx: original.toBuffer(), templateDocxSections: heads, validateFigureSections: true };
  const document = await renderAssistantWorkbenchOutput('docx', draft, path.join(__dirname, 'no-plugin'), templateOptions);
  const inspected = inspectAssistantWordDraft(document);
  assert.deepEqual(inspected.sectionHeaders, heads);
  assert.equal(inspected.sectionCount, 3);
  assert.equal(inspected.figures[0].imageSha256, inspected.figures[1].imageSha256);
  assert.notEqual(inspected.figures[1].imageSha256, inspected.figures[2].imageSha256);
  assert.equal(inspected.figures[2].pageBreakBefore, true);
  const fromOriginal = new AdmZip(document);
  const originalXml = fromOriginal.readAsText('word/document.xml');
  assert.equal((originalXml.match(/<w:sectPr>/g) ?? []).length, 3);
  assert.equal((originalXml.match(/w:left="1100"/g) ?? []).length, 3);
  assert.equal((originalXml.match(/r:embed="rIdAssistantFigure1"/g) ?? []).length, 2);
  assert.equal((originalXml.match(/<w:drawing>/g) ?? []).length, 3);
  assert.match(originalXml, /w:start="3"/);
  assert.match(originalXml, /w:ascii="Source Serif"/);
  assert.match(originalXml, /w:firstLine="410"/);
  assert.match(originalXml, /w:before="123"/);
  assert.match(originalXml, /w:numId w:val="7"/);
  assert.match(originalXml, /<w:pageBreakBefore\\/>/);
  assert.match(originalXml, /<m:sSubSup>/);
  assert.match(originalXml, /<m:t xml:space="preserve">ρ<\\/m:t>/);
  assert.match(originalXml, /<m:f><m:num>.*>1<\\/m:t>.*<m:den>.*>2<\\/m:t>/);
  assert.doesNotMatch(originalXml, /See Figure 1 below|>Figure [12]<|Figure 1: Version comparison/);
  const figures = [...originalXml.matchAll(/<w:p>[\\s\\S]*?<\\/w:p>/g)].map(match => match[0]).filter(xml => xml.includes('<w:drawing>'));
  assert.equal(figures.length, 3);
  assert.match(figures[1], /Figure 1 Version comparison.*The versions are compared before signing/);
  assert.doesNotMatch(figures[1], /<w:pageBreakBefore\\/>/);
  assert.match(figures[2], /<w:pageBreakBefore\\/>.*Figure 2 Record storage.*Store a signed version/);
  assert.match(originalXml, /Verification from original/);
  assert.doesNotMatch(originalXml, /OLD CASE|OLD NUMBERED|\\{\\{title\\}\\}|Heading[1-6]|w:highlight|>1\\. Compare/);
  assert.equal(fromOriginal.readAsText('word/styles.xml'), sampleStyles);
  assert.equal(fromOriginal.readAsText('word/numbering.xml'), numbering);
  assert.match(fromOriginal.readAsText('word/header0.xml'), /w:val="right".*Source Serif.*>Overview</);
  assert.doesNotMatch(fromOriginal.readAsText('word/header0.xml'), /w:highlight/);
  assert.match(fromOriginal.readAsText('word/footer1.xml'), /w:instr="PAGE"/);
  const drawing = nativeImage.createFromBuffer(fromOriginal.readFile('word/media/assistant-figure-1.png')).toBitmap();
  assert.deepEqual([...drawing.subarray(0, 3)], [255, 255, 255]);
  let neutralPixels = 0, blackPixels = 0;
  for (let offset = 0; offset < drawing.length; offset += 4) {
    const blue = drawing[offset], green = drawing[offset + 1], red = drawing[offset + 2];
    if (blue === green && green === red) neutralPixels++;
    if (Math.max(blue, green, red) < 60) blackPixels++;
  }
  // Windows fonts can add colored subpixel antialiasing on glyph edges.
  assert.ok(neutralPixels > drawing.length / 4 * 0.95 && blackPixels > 100);
  await assert.rejects(renderAssistantWorkbenchOutput('docx', draft, __dirname,
    { ...templateOptions, templateDocxSections: ['Procedure', 'Overview', 'Appendix'] }), /分节/);
  const continuation = await renderAssistantWorkbenchOutput('docx', {
    title: 'Equipment inspection', sections: [
      { title: 'Overview', group: 'Overview', body: ['Initial checks', 'Read the equipment record before inspection.', 'Risk review', 'Record any unresolved risks.'].join(String.fromCharCode(10)) },
      { title: 'Initial checks；Risk review', group: 'Overview', body: ['## Procedure details', 'Inspect the equipment during the planned window.'].join(String.fromCharCode(10)) },
      { title: 'Procedure details', group: 'Overview', body: ['## Validation', 'Use the results from Procedure details to verify the inspection.'].join(String.fromCharCode(10)) },
      { title: 'Risk review; Approval', group: 'Overview', body: 'Obtain the approval recorded for this inspection.' },
      { title: 'Risk review', group: 'Procedure', body: 'Check whether any risks remain before starting the procedure.' },
      { title: 'Appendix', body: 'Record the final review date.' },
    ],
  }, __dirname, templateOptions);
  const continuationText = inspectAssistantWordDraft(continuation).paragraphs;
  assert.equal(continuationText.includes('Initial checks；Risk review'), false);
  assert.equal(continuationText.filter(text => text === 'Procedure details').length, 1);
  assert.equal(continuationText.filter(text => text === 'Risk review').length, 2);
  assert.ok(continuationText.includes('Risk review; Approval'));
  assert.deepEqual(continuationText.filter(text => text.endsWith('.')), [
    'Read the equipment record before inspection.', 'Record any unresolved risks.',
    'Inspect the equipment during the planned window.', 'Use the results from Procedure details to verify the inspection.',
    'Obtain the approval recorded for this inspection.', 'Check whether any risks remain before starting the procedure.',
    'Record the final review date.',
  ]);
  const originalMain = original.readAsText('word/document.xml');
  part('word/document.xml', originalMain.replace(
    paragraph('Steps', '<w:spacing w:before="123"/>', '<w:b/>') + paragraph('OLD NUMBERED EXAMPLE', numberPr),
    paragraph('1. First example.', '<w:spacing w:before="324"/>') + paragraph('2. Second example.', '<w:spacing w:before="165"/>')));
  const typedDraft = { ...draft, sections: draft.sections.map((section, index) =>
    index === 1 ? { ...section, body: '1. Compare versions.\\n2. Store the compared document.' } : section) };
  const typed = new AdmZip(await renderAssistantWorkbenchOutput('docx', typedDraft, __dirname,
    { ...templateOptions, templateDocx: original.toBuffer() })).readAsText('word/document.xml');
  assert.match(typed, /w:before="324".*w:before="165"/);
  assert.match(typed, />1\\. Compare versions\\.<.*>2\\. Store the compared document\\.</);
  assert.doesNotMatch(typed, />Steps<|First example|Second example/);

  const mainStart = '<w:document xmlns:w="' + word + '" xmlns:r="' + rel + '"><w:body>';
  const mainEnd = section(0) + '</w:body></w:document>';
  const normalStyle = '<w:pStyle w:val="Normal"/>';
  const sourceHeadings = [['Initial checks', '24', '231'], ['Approval record', '28', '374']];
  part('word/document.xml', mainStart + paragraph('{{title}}', '<w:jc w:val="center"/>', '<w:b/>') +
    sourceHeadings.map(([heading, size, before]) =>
      paragraph(heading, normalStyle + '<w:spacing w:before="' + before + '"/>', '<w:b/><w:sz w:val="' + size + '"/>') +
      paragraph('Old body example.', normalStyle, '<w:sz w:val="20"/>')).join('') + mainEnd);
  const authored = ['Initial checks', 'Read the notes before starting.', 'Approval record', 'Record approval before proceeding.'];
  const literalBody = authored.join(String.fromCharCode(10));
  for (const input of [{ body: literalBody }, { sections: [{ title: 'Overview', body: literalBody }] }]) {
    const formatted = await renderAssistantWorkbenchOutput('docx', { title: 'Equipment record', ...input }, __dirname,
      { templateDocx: original.toBuffer() });
    assert.deepEqual(inspectAssistantWordDraft(formatted).paragraphs, ['Equipment record', ...authored]);
    const xml = new AdmZip(formatted).readAsText('word/document.xml');
    const paragraphs = [...xml.matchAll(/<w:p>[\\s\\S]*?<\\/w:p>/g)].map(match => match[0]);
    for (const [heading, size, before] of sourceHeadings) {
      const [matching] = paragraphs.filter(value => value.includes('>' + heading + '</w:t>'));
      assert.ok(matching.includes(normalStyle) && matching.includes('<w:b/>'));
      assert.ok(matching.includes('<w:sz w:val="' + size + '"/>') && matching.includes('w:before="' + before + '"'));
    }
    const bodyParagraphs = paragraphs.filter(value => authored.filter(text => text.endsWith('.')).some(text => value.includes('>' + text + '</w:t>')));
    assert.equal(bodyParagraphs.length, 2);
    assert.ok(bodyParagraphs.every(value => !value.includes('<w:b/>') && value.includes('<w:sz w:val="20"/>')));
  }

  const fixedTable = '<w:tbl><w:tblPr/><w:tr><w:tc>' + paragraph('Table cell stores a fixed label') + '</w:tc></w:tr></w:tbl>';
  const fixedIntro = paragraph('Read before signing', '', '<w:highlight w:val="yellow"/>');
  const slot = paragraph('[[正文]]', '<w:ind w:firstLine="415"/>');
  part('word/document.xml', mainStart + fixedIntro + paragraph('{{title}}', '<w:jc w:val="center"/>') +
    fixedTable + slot + paragraph('Controlled copy') + mainEnd);
  const filled = new AdmZip(await renderAssistantWorkbenchOutput('docx', {
    title: 'New title', body: 'First filled paragraph\\nSecond filled paragraph',
  }, __dirname, { templateDocx: original.toBuffer() })).readAsText('word/document.xml');
  const expectedOrder = ['Read before signing', 'New title', 'Table cell stores a fixed label', 'First filled paragraph',
    'Second filled paragraph', 'Controlled copy'];
  assert.deepEqual(expectedOrder.map(text => filled.indexOf(text)).sort((a, b) => a - b),
    expectedOrder.map(text => filled.indexOf(text)));
  assert.ok(filled.includes(fixedIntro) && filled.includes(fixedTable));
  assert.equal((filled.match(/w:firstLine="415"/g) ?? []).length, 2);
  assert.doesNotMatch(filled, /\\{\\{title\\}\\}|\\[\\[正文\\]\\]/);
  part('word/document.xml', mainStart + '<w:tbl><w:tr><w:tc>' + slot + '</w:tc></w:tr></w:tbl>' + mainEnd);
  await assert.rejects(renderAssistantWorkbenchOutput('docx', { title: 'New title', body: 'Text' }, __dirname,
    { templateDocx: original.toBuffer() }), /原始模板/);
  part('word/document.xml', originalMain);
  part('word/settings.xml', '<w:settings xmlns="' + word + '"><w:documentProtection w:enforcement="1"/></w:settings>');
  await assert.rejects(renderAssistantWorkbenchOutput('docx', draft, __dirname,
    { ...templateOptions, templateDocx: original.toBuffer() }), /原始模板/);
  original.deleteFile('word/settings.xml');
  part('word/_rels/document.xml.rels', relationships.replace('</Relationships>',
    '<Relationship Id="rExternal" Type="' + rel + '/image" Target="https://example.invalid/" TargetMode="External"/></Relationships>'));
  await assert.rejects(renderAssistantWorkbenchOutput('docx', draft, __dirname,
    { ...templateOptions, templateDocx: original.toBuffer() }), /原始模板/);
`));
