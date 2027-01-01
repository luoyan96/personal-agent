import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const nodes = entry => Array.isArray(entry) ? entry.flatMap(nodes)
  : entry && typeof entry === 'object' ? [entry, ...nodes(entry.props?.children)] : [];
const find = (tree, type, predicate = () => true) => nodes(tree).find(node => node.type === type && predicate(node.props));
const settle = () => new Promise(resolve => setImmediate(resolve));

async function fixture(file) {
  const calls = [], slots = [];
  let hook = 0, writes = 0, keys = 0;
  const f = { calls, loseFirstReply: false };
  const jsx = (type, props, key) => ({ type, props, key });
  const dependencies = {
    react: {
      useState(initial) {
        const index = hook++;
        if (!(index in slots)) slots[index] = initial;
        return [slots[index], value => { slots[index] = value; }];
      },
      useRef(initial) { return slots[hook++] ??= { current: initial }; },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
    antd: { Alert: 'Alert', Button: 'Button', Checkbox: 'Checkbox', Input: { TextArea: 'TextArea', Search: 'Search' },
      Modal: 'Modal', Popconfirm: 'Popconfirm', Select: 'Select', Space: 'Space' },
    'react-router-dom': { Link: 'Link' },
    './api': { researchApi: async (name, request) => {
      calls.push({ name, request });
      if (++writes === 1 && f.loseFirstReply) throw new Error('Response lost');
      return { data: { id: 'saved_archive' } };
    } },
    './usePersonalOperation': { usePersonalOperation: () => ({ scope: 'same_viewer', capture: () => ({ isCurrent: () => true }) }) },
    './useWorkspaceAvailability': { useWorkspaceAvailability: () => ({ supports: () => true }) },
    './useResearchRead': { useResearchRead: (_read, scope) => ({
      data: { data: f.continuation ?? { id: scope.split(':').at(-1), title: '合成成果', taskId: 'task_a', taskKind: 'research',
        source: { id: 'delivery_a', version: 2, revision: 1 }, scope: 'task_scoped', summary: '验收内容',
        artifacts: [], originals: [], reuses: [] } }, refresh: async () => {},
    }) },
    './task-delivery-command': { deliveryDisplaySummary: value => value },
    './workbench-links': { workbenchTaskPath: id => `/workbench?task=${id}` },
    './ResearchFileDownload': { ResearchFileDownload: 'Download' },
    './ArchivedOriginalDownload': { ArchivedOriginalDownload: 'Download' },
    './OutcomeContinuation': { OutcomeContinuation: 'OutcomeContinuation' },
    './OutcomeArchiveLinkPicker': { OutcomeArchiveLinkPicker: 'LinkPicker', archiveFileRoles: { code: '代码' } },
    './OutcomeRevisionReview': { OutcomeRevisionReview: 'RevisionReview' },
    './research-library.scss': {},
    './TaskArtifactDownload': { TaskArtifactDownload: 'Artifact' },
  };
  const source = await readFile(new URL(`../src/research/${file}.tsx`, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022,
  } }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, URLSearchParams,
    crypto: { randomUUID: () => `synthetic_key_${++keys}` }, require: name => {
      assert(Object.hasOwn(dependencies, name), name);
      return dependencies[name];
    } });
  f.component = module.exports[file];
  f.components = module.exports;
  f.render = (component, props) => { hook = 0; return component(props); };
  return f;
}

test('requires a version and audience choice before sending an archive request', async () => {
  const f = await fixture('TaskOutcomeArchive');
  f.loseFirstReply = true;
  const props = { taskId: 'task_a', kind: 'research', taskVersion: 9, candidates: [
    { id: 'first', version: 2, revision: 1, summary: '较早的合成结果' },
    { id: 'second', version: 3, revision: 2, summary: '新合成结果' },
  ] };
  const render = () => f.render(f.component, props);
  find(render(), 'Button', props => props.children === '将已验收成果入藏…').props.onClick();
  let dialog = find(render(), 'Modal');
  assert(dialog.props.okButtonProps.disabled);
  dialog.props.onOk();
  assert.equal(f.calls.length, 0);
  find(dialog, 'Select', props => props['aria-label'] === '已验收版本').props.onChange('first');
  dialog = find(render(), 'Modal');
  assert(dialog.props.okButtonProps.disabled);
  find(dialog, 'Select', props => props['aria-label'] === '档案可见范围').props.onChange('owner_private');
  dialog = find(render(), 'Modal');
  assert.equal(dialog.props.okButtonProps.disabled, false);
  dialog.props.onOk();
  await settle();
  find(render(), 'Modal').props.onOk();
  await settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].name, 'archiveTaskOutcome');
  assert.equal(JSON.stringify(f.calls[0].request.body), JSON.stringify({ expectedTaskVersion: 9,
    source: { id: 'first', version: 2 }, scope: 'owner_private', confirm: true }));
  assert.equal(f.calls[0].request.idempotencyKey, f.calls[1].request.idempotencyKey);
  assert.equal(find(render(), 'Link').props.to, '/library?panel=outcomes&archive=saved_archive');
});

test('research continuation sends the frozen submission and experiment and renders unavailable input', async () => {
  const f = await fixture('OutcomeContinuation');
  const manuscript = { kind: 'original', id: 'draft', version: 2, sha256: 'a'.repeat(64) };
  const paper = { ...manuscript, filename: '稿件.pdf' };
  const experiment = { kind: 'data', id: 'data', version: 1, sha256: 'b'.repeat(64) };
  const submission = { id: 'original_submission', venue: '合成期刊', submittedOn: '2026-09-21', manuscript: paper };
  f.continuation = { manuscripts: [paper], experiments: [{ ...experiment, title: '合成数据.csv' }], submissions: [submission], followUps: [] };
  const render = () => f.render(f.component, { archive: { id: 'archive_a', source: { version: 7 } } });
  find(render(), 'Button', props => props.children === '新建后续任务').props.onClick();
  let modal = find(render(), 'Modal');
  assert(modal.props.okButtonProps.disabled);
  nodes(modal).find(node => node.props?.['aria-label'] === '任务标题').props.onChange({ target: { value: '投稿返修一' } });
  find(render(), 'TextArea').props.onChange({ target: { value: '核对实验方法。' } });
  const picker = find(render(), 'Select', props => props['aria-label'] === '关联实验和数据');
  picker.props.onChange([picker.props.options[0].value]);
  modal = find(render(), 'Modal');
  assert.equal(modal.props.okButtonProps.disabled, false);
  modal.props.onOk();
  await settle();
  const [saved] = f.calls;
  assert.equal(saved.name, 'createOutcomeFollowUp');
  assert.deepEqual(JSON.parse(JSON.stringify(saved.request.body)), { sourceVersion: 7, manuscript, confirm: true,
    kind: 'peer_revision', title: '投稿返修一', instructions: '核对实验方法。', submissionId: submission.id, experiments: [experiment] });
  const source = () => f.render(f.components.OutcomeFollowUpSource, { taskId: 'associated' });
  f.continuation = { kind: 'peer_revision', source: { archiveId: 'archive_a', title: '合成论文', sourceVersion: 7, manuscript: paper,
    submission, experiments: [], unavailableExperiments: 1 } };
  const frozen = nodes(source()).find(node => node.type?.name === 'FrozenInput');
  const expandedInput = () => f.render(frozen.type, frozen.props);
  assert.equal(find(expandedInput(), 'Download'), undefined);
  expandedInput().props.onToggle({ currentTarget: { open: true } });
  assert.equal(find(expandedInput(), 'Download').props.hash, manuscript.sha256);
  expandedInput().props.onToggle({ currentTarget: { open: false } });
  assert.equal(find(expandedInput(), 'Download'), undefined);
  assert.equal(find(source(), 'Link').props.to, '/library?panel=outcomes&archive=archive_a');
  f.continuation = { kind: 'peer_revision', source: null };
  assert.equal(find(source(), 'p', props => props.children === '冻结来源当前不可读取。').props.role, 'status');
  assert.equal(find(source(), 'Download'), undefined);
});

test('sends only linked version references and separately confirmed learning permission', async () => {
  const f = await fixture('TaskOutcomeArchive');
  const props = { taskId: 'task_a', kind: 'research', taskVersion: 9,
    candidates: [{ id: 'approved', version: 2, revision: 1, summary: '合成结果' }] };
  const render = () => f.render(f.component, props);
  find(render(), 'Button', props => props.children === '将已验收成果入藏…').props.onClick();
  find(render(), 'Select', props => props['aria-label'] === '已验收版本').props.onChange('approved');
  find(render(), 'Select', props => props['aria-label'] === '档案可见范围').props.onChange('task_scoped');
  assert.equal(find(render(), 'Checkbox').props.checked, false);
  find(render(), 'LinkPicker').props.onChange([{ kind: 'code', id: 'file_a', version: 3, sha256: 'a'.repeat(64), title: 'synthetic-script.txt' }]);
  find(render(), 'Checkbox').props.onChange({ target: { checked: true } });
  find(render(), 'Modal').props.onOk();
  await settle();
  const { links, allowRevisionLearning, scope } = f.calls[0].request.body;
  assert.equal(JSON.stringify(links), JSON.stringify([{ kind: 'code', id: 'file_a', version: 3, sha256: 'a'.repeat(64) }]));
  assert.equal(allowRevisionLearning, true);
  assert.equal(scope, 'task_scoped');
});

test('keeps archive detail forms distinct and retries a manual draft using the same key', async () => {
  const f = await fixture('OutcomeArchivePage');
  f.loseFirstReply = true;
  const leaf = id => f.render(f.component, { archiveId: id }).props.children;
  const first = leaf('archive_a'), second = leaf('archive_b');
  assert.notEqual(first.key, second.key);
  const render = () => f.render(first.type, first.props);
  find(render(), 'Button', props => props.children === '提炼方法或模板…').props.onClick();
  let dialog = find(render(), 'Modal');
  assert(dialog.props.okButtonProps.disabled);
  assert.equal(find(dialog, 'TextArea').props.value, '');
  nodes(dialog).find(node => node.props?.['aria-label'] === '提炼标题').props.onChange({ target: { value: '合成步骤' } });
  dialog = find(render(), 'Modal');
  find(dialog, 'TextArea').props.onChange({ target: { value: '先检查样本，再核对原件。' } });
  dialog = find(render(), 'Modal');
  assert.equal(dialog.props.okButtonProps.disabled, false);
  dialog.props.onOk();
  await settle();
  find(render(), 'Modal').props.onOk();
  await settle();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].name, 'createArchivedOutcomeReuse');
  assert.equal(f.calls[0].request.params.id, 'archive_a');
  assert.equal(f.calls[0].request.idempotencyKey, f.calls[1].request.idempotencyKey);
  assert.equal(find(render(), 'Modal').props.open, false);
});
