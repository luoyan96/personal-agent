import type { ArchivedOutcome, OutcomeRevisionLearning, RequestFor } from '@research-agent-platform/contracts';
import { Alert, Button, Checkbox, Input, InputNumber, Modal, Popconfirm, Select, Space } from 'antd';
import { useRef, useState } from 'react';
import { researchApi } from './api';
import { usePersonalOperation } from './usePersonalOperation';

type Evidence = NonNullable<ArchivedOutcome['evidence']>;
type RecordBody = RequestFor<'recordOutcomeRevision'>['body'];
type Adoption = Omit<RequestFor<'adoptOutcomeRevisionMethod'>['body'], 'confirm'>;
const originLabels = { human: '人工修改', model: '模型修改', mixed: '人机共同修改', unknown: '修改者未确认' };
const fileKey = ({ id, version }: { id: string; version: number }) => `${id}:${version}`;
const errorText = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试。';
const cleanDraft = { title: '', appliesWhen: '', method: '', rationale: '' };

export function OutcomeRevisionReview({ archive, evidence, refresh }: {
  archive: ArchivedOutcome;
  evidence: Evidence;
  refresh: () => Promise<unknown>;
}) {
  const operation = usePersonalOperation(true, `outcome-revision:${archive.id}`);
  const [recordOpen, setRecordOpen] = useState(false);
  const [before, setBefore] = useState({ file: '', pageNumber: 1, quote: '' });
  const [after, setAfter] = useState({ file: '', pageNumber: 1, quote: '' });
  const [origin, setOrigin] = useState<RecordBody['origin']>('unknown');
  const [personallyEdited, setPersonallyEdited] = useState(false);
  const [selected, setSelected] = useState<OutcomeRevisionLearning>();
  const [draft, setDraft] = useState<Adoption>(cleanDraft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [previewFeedback, setPreviewFeedback] = useState('');
  const [compareFeedback, setCompareFeedback] = useState('');
  const retry = useRef<{ signature: string; key: string }>();
  const options = new Map<string, { id: string; version: number; sha256: string; label: string }>();
  for (const source of archive.originals) {
    const [, id, version, sha256] = source.locator.split(':');
    const ref = { id: id!, version: Number(version!.slice(1)), sha256: sha256!, label: `${source.label} · ${version}` };
    options.set(fileKey(ref), ref);
  }
  for (const link of evidence.links) {
    if ('sha256' in link) options.set(fileKey(link), { ...link, label: `${link.title} · v${link.version}` });
  }
  const optionList = [...options].map(([value, item]) => ({ value, label: item.label }));
  const beforeFile = options.get(before.file);
  const afterFile = options.get(after.file);
  const comparable = !!beforeFile && !!afterFile && before.file !== after.file;
  const canRecord = comparable &&
    before.quote.trim().length > 1 && after.quote.trim().length > 1 && (origin !== 'human' || personallyEdited);

  const keyFor = (command: string, body: unknown) => {
    const signature = JSON.stringify([command, body]);
    const key = retry.current?.signature === signature ? retry.current.key : crypto.randomUUID();
    retry.current = { signature, key };
    return key;
  };
  const doAction = async (send: () => Promise<void>, recheck = true) => {
    if (busy) return;
    const { isCurrent } = operation.capture();
    setBusy(true);
    setError('');
    try {
      await send();
      if (recheck && isCurrent()) await refresh();
    } catch (failure) {
      if (isCurrent()) {
        setError(errorText(failure));
        if (recheck) await refresh();
      }
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };
  const saveRecord = () => {
    if (!canRecord) return;
    const exact = ({ id, version, sha256 }: NonNullable<typeof beforeFile>, { pageNumber, quote }: typeof before) =>
      ({ id, version, sha256, pageNumber, quote: quote.trim() });
    const body: RecordBody = { before: exact(beforeFile, before), after: exact(afterFile, after), origin,
      ...(origin === 'human' ? { personallyEdited: true } : {}), confirm: true };
    const { isCurrent } = operation.capture();
    return doAction(async () => {
      await researchApi('recordOutcomeRevision', { params: { id: archive.id }, body, idempotencyKey: keyFor('record', body) });
      if (isCurrent()) { setRecordOpen(false); retry.current = undefined; }
    });
  };
  const suggestExcerpts = () => {
    if (!comparable) return;
    const { isCurrent } = operation.capture();
    setCompareFeedback('');
    const exact = ({ id, version, sha256 }: NonNullable<typeof beforeFile>) => ({ id, version, sha256 });
    return doAction(async () => {
      const result = await researchApi('compareOutcomeRevisionVersions', {
        params: { id: archive.id }, body: { before: exact(beforeFile), after: exact(afterFile) },
      });
      if (!isCurrent()) return;
      if (result.data) {
        setBefore({ ...before, pageNumber: result.data.before.pageNumber, quote: result.data.before.quote });
        setAfter({ ...after, pageNumber: result.data.after.pageNumber, quote: result.data.after.quote });
        setCompareFeedback('已填入一处文字差异，可核对或调整摘录。');
      } else setCompareFeedback('没有找到可核对的文字差异。');
    }, false);
  };
  const suggest = () => {
    if (!selected) return;
    const { isCurrent } = operation.capture();
    return doAction(async () => {
      const result = await researchApi('previewOutcomeRevisionMethod', { params: { id: archive.id, revisionId: selected.id }, body: { confirm: true } });
      if (isCurrent()) {
        if (result.data.draft) setDraft({ ...result.data.draft, rationale: draft.rationale });
        setPreviewFeedback(result.data.draft ? '已生成草案，请核对适用范围和内容。' : '这处差异未生成可复用的方法。');
      }
    }, false);
  };
  const adopt = () => {
    if (!selected) return;
    const body = { ...draft, confirm: true as const };
    const { isCurrent } = operation.capture();
    return doAction(async () => {
      await researchApi('adoptOutcomeRevisionMethod', { params: { id: archive.id, revisionId: selected.id }, body,
        idempotencyKey: keyFor(selected.id, body) });
      if (isCurrent()) { setSelected(undefined); retry.current = undefined; }
    });
  };
  const editExcerpt = (label: string, value: typeof before, update: (next: typeof before) => void) => <fieldset>
    <legend>{label}</legend>
    <Select aria-label={`${label}版本`} value={value.file || undefined} placeholder="选择已关联的原件版本"
      disabled={busy} options={optionList} onChange={file => update({ ...value, file })} />
    <label>提取页码<InputNumber min={1} max={200} value={value.pageNumber} disabled={busy}
      onChange={pageNumber => update({ ...value, pageNumber: pageNumber ?? 1 })} /></label>
    <label>原文摘录<Input.TextArea aria-label={`${label}原文摘录`} maxLength={450} rows={3} value={value.quote} disabled={busy}
      onChange={event => update({ ...value, quote: event.target.value })} /></label>
  </fieldset>;

  return <section aria-label="修订学习">
    <div className="outcome-archive-controls">
      <h3>修订学习</h3>
      <Button disabled={optionList.length < 2} onClick={() => {
        setBefore({ file: '', pageNumber: 1, quote: '' }); setAfter({ file: '', pageNumber: 1, quote: '' });
        setOrigin('unknown'); setPersonallyEdited(false); setError(''); setCompareFeedback(''); setRecordOpen(true);
      }}>记录修改前后…</Button>
    </div>
    {optionList.length < 2 && <p>记录修改需要两份可读取的原件版本。</p>}
    {error && !recordOpen && !selected && <Alert type="error" message={error} />}
    {evidence.revisions?.map(revision => <article className="outcome-archive-card" key={revision.id}>
      <h4>{originLabels[revision.origin]} · {new Date(revision.createdAt).toLocaleDateString('zh-CN')}</h4>
      {revision.actorName && <p>记录人 · {revision.actorName}</p>}
      <p>修改前 · {options.get(fileKey(revision.before))?.label ?? `v${revision.before.version}`} · {revision.before.quote}</p>
      <p>修改后 · {options.get(fileKey(revision.after))?.label ?? `v${revision.after.version}`} · {revision.after.quote}</p>
      {revision.adoption && <>
        <p>已采纳为个人方法 · {revision.adoption.title} · {revision.adoption.appliesWhen}</p>
        <p>{revision.adoption.method}</p>
        <p>采纳依据 · {revision.adoption.rationale}</p>
      </>}
      <Space wrap>
        {evidence.canAdopt && revision.origin === 'human' && !revision.adoption &&
          <Button onClick={() => { setSelected(revision); setDraft(cleanDraft); setError(''); setPreviewFeedback(''); }}>提炼并采纳方法…</Button>}
        <Popconfirm title="撤回修订记录及由此采纳的方法？" okText="撤回" cancelText="取消"
          onConfirm={() => doAction(async () => {
            await researchApi('withdrawOutcomeRevision', { params: { id: archive.id, revisionId: revision.id }, body: {} });
          })}><Button danger disabled={busy}>撤回修订记录</Button></Popconfirm>
      </Space>
    </article>)}
    <Modal title="记录修订对照" open={recordOpen} confirmLoading={busy} okText="保存对照" cancelText="取消"
      closable={!busy} maskClosable={!busy} okButtonProps={{ disabled: !canRecord }}
      onOk={() => void saveRecord()} onCancel={() => !busy && setRecordOpen(false)}>
      <div className="research-library-form">
        {editExcerpt('修改前', before, setBefore)}
        {editExcerpt('修改后', after, setAfter)}
        <Button disabled={!comparable || busy} onClick={() => void suggestExcerpts()}>提取文字差异</Button>
        {compareFeedback && <p role="status">{compareFeedback}</p>}
        <label>修改来源<Select aria-label="修改来源" value={origin} disabled={busy} onChange={setOrigin}
          options={Object.entries(originLabels).map(([value, label]) => ({ value, label }))} /></label>
        {origin === 'human' && <Checkbox checked={personallyEdited} disabled={busy}
          onChange={event => setPersonallyEdited(event.target.checked)}>我亲自完成这处修改，并授权档案所有者从这处差异提炼方法</Checkbox>}
        <p>在原件中选取对应文字。Word 正文按提取页码填写。</p>
        {error && <Alert type="error" message={error} />}
      </div>
    </Modal>
    <Modal title="采纳人工修订方法" open={!!selected} confirmLoading={busy} okText="采纳为个人方法" cancelText="取消"
      closable={!busy} maskClosable={!busy} okButtonProps={{ disabled: !Object.values(draft).every(value => value.trim().length > 1) }}
      onOk={() => void adopt()} onCancel={() => !busy && setSelected(undefined)}>
      <div className="research-library-form">
        <Button disabled={busy} onClick={() => void suggest()}>用个人模型生成方法草案</Button>
        {previewFeedback && <p role="status">{previewFeedback}</p>}
        <label>方法名称<Input value={draft.title} maxLength={100} disabled={busy}
          onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
        <label>适用交付类型<Input placeholder="例如：实验报告" value={draft.appliesWhen} maxLength={120} disabled={busy}
          onChange={event => setDraft({ ...draft, appliesWhen: event.target.value })} /></label>
        <label>可复用做法<Input.TextArea value={draft.method} maxLength={450} disabled={busy}
          onChange={event => setDraft({ ...draft, method: event.target.value })} /></label>
        <label>采纳依据<Input.TextArea value={draft.rationale} maxLength={800} disabled={busy}
          onChange={event => setDraft({ ...draft, rationale: event.target.value })} /></label>
        <p>个人方法只保留做法和适用范围，原文摘录和具体数值留在修订记录中。</p>
        {error && <Alert type="error" message={error} />}
      </div>
    </Modal>
  </section>;
}
