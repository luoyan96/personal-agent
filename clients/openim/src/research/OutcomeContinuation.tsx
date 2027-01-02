import type { ArchivedOutcome, OutcomeFollowUpKind, RequestFor } from '@research-agent-platform/contracts';
import { Alert, Button, Input, Modal, Select, Space } from 'antd';
import { useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { researchApi } from './api';
import { ArchivedOriginalDownload } from './ArchivedOriginalDownload';
import { TaskArtifactDownload } from './TaskArtifactDownload';
import { usePersonalOperation } from './usePersonalOperation';
import { useResearchRead } from './useResearchRead';
import { useWorkspaceAvailability } from './useWorkspaceAvailability';
import { workbenchTaskPath } from './workbench-links';

const labels: Record<OutcomeFollowUpKind, string> = {
  peer_revision: '投稿返修', resubmission: '改投', derivative: '衍生成果',
};
type Mode = 'submission' | 'follow-up';
type ExperimentRef = RequestFor<'createOutcomeFollowUp'>['body']['experiments'][number];
type ManuscriptRef = RequestFor<'recordOutcomeSubmission'>['body']['manuscript'];
const archivePath = (id: string) => `/library?${new URLSearchParams({ panel: 'outcomes', archive: id })}`;
const refKey = (ref: ExperimentRef | ManuscriptRef) => JSON.stringify([ref.kind, ref.id, ref.version, 'sha256' in ref ? ref.sha256 : null]);
const requiresSubmission = (kind: OutcomeFollowUpKind) => kind === 'peer_revision' || kind === 'resubmission';

function FrozenInput({ label, children }: { label: string; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>{label}</summary>
    {expanded && children}
  </details>;
}

export function OutcomeContinuation({ archive }: { archive: ArchivedOutcome }) {
  const params = { id: archive.id };
  const operation = usePersonalOperation(true, `outcome-continuation:${archive.id}:${archive.source.version}`);
  const read = useResearchRead(signal => researchApi('getOutcomeContinuation', { params, signal }),
    `outcome-continuation:${archive.id}:${archive.source.version}`);
  const [mode, setMode] = useState<Mode>();
  const [kind, setKind] = useState<OutcomeFollowUpKind>('peer_revision');
  const [manuscriptKey, setManuscriptKey] = useState<string>();
  const [submissionId, setSubmissionId] = useState<string>();
  const [experimentKeys, setExperimentKeys] = useState<string[]>([]);
  const [venue, setVenue] = useState('');
  const [date, setDate] = useState('');
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [busy, setBusy] = useState(false);
  const retry = useRef<{ fingerprint: string; key: string }>();
  const data = read.data?.data;
  const submission = data?.submissions.find(item => item.id === submissionId);
  const selectedManuscript = submission?.manuscript ?? data?.manuscripts.find(item => refKey(item) === manuscriptKey);
  const selectedExperiments = data?.experiments.filter(item => experimentKeys.includes(refKey(item))) ?? [];
  const canSave = selectedManuscript && (mode === 'submission' ? venue.trim() && date :
    title.trim() && instructions.trim() && (!requiresSubmission(kind) || submission));

  const begin = (next: Mode) => {
    const defaultKind = data?.submissions.length ? 'peer_revision' : 'derivative';
    setMode(next);
    setKind(defaultKind);
    setManuscriptKey(data?.manuscripts.length === 1 ? refKey(data.manuscripts[0]!) : undefined);
    setSubmissionId(next === 'follow-up' && data?.submissions.length === 1 ? data.submissions[0]!.id : undefined);
    setExperimentKeys([]);
    setVenue('');
    setDate('');
    setTitle('');
    setInstructions('');
    setError('');
    setSuccess('');
  };

  const save = async () => {
    if (!canSave || !selectedManuscript || busy) return;
    const { isCurrent } = operation.capture();
    const { kind: fileKind, id, version, sha256 } = selectedManuscript;
    const shared = { sourceVersion: archive.source.version, manuscript: { kind: fileKind, id, version, sha256 }, confirm: true as const };
    const submissionBody = { ...shared, venue: venue.trim(), submittedOn: date };
    const followUpBody = { ...shared, kind, title: title.trim(), instructions: instructions.trim(), submissionId,
      experiments: selectedExperiments.map(({ title: _title, ...ref }) => ref) };
    const fingerprint = JSON.stringify([mode, mode === 'submission' ? submissionBody : followUpBody]);
    const key = retry.current?.fingerprint === fingerprint ? retry.current.key : crypto.randomUUID();
    retry.current = { fingerprint, key };
    setBusy(true);
    setError('');
    try {
      if (mode === 'submission') await researchApi('recordOutcomeSubmission', { params, body: submissionBody, idempotencyKey: key });
      else await researchApi('createOutcomeFollowUp', { params, body: followUpBody, idempotencyKey: key });
      if (!isCurrent()) return;
      setSuccess(mode === 'submission' ? '投稿已记录。' : '后续任务已创建。');
      setMode(undefined);
      retry.current = undefined;
      await read.refresh();
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : '保存未完成。');
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };

  return <section aria-label="投稿与后续任务">
    <h3>投稿与后续任务</h3>
    {read.error && <Alert type="warning" message={read.error} action={<Button onClick={() => void read.refresh()}>重试</Button>} />}
    {success && <p role="status">{success}</p>}
    {data && <>
      <Space wrap>
        <Button disabled={!data.manuscripts.length} onClick={() => begin('submission')}>记录实际投稿</Button>
        <Button disabled={!data.manuscripts.length} onClick={() => begin('follow-up')}>新建后续任务</Button>
      </Space>
      {!data.manuscripts.length && <p>这份归档需要有已验收的稿件文件才能接续。</p>}
      {data.submissions.map(item => <p key={item.id}>
        {item.submittedOn} · {item.venue} · {item.manuscript.filename} v{item.manuscript.version}
      </p>)}
      {data.followUps.map(item => <p key={item.taskId}>
        {labels[item.kind]} · <Link to={workbenchTaskPath(item.taskId)}>{item.title}</Link>
      </p>)}
    </>}
    <Modal title={mode === 'submission' ? '记录实际投稿' : '新建后续任务'} open={!!mode}
      onOk={() => void save()} okText={mode === 'submission' ? '确认已经投稿' : '创建个人任务'} cancelText="取消"
      confirmLoading={busy} okButtonProps={{ disabled: !canSave }} maskClosable={!busy} closable={!busy}
      onCancel={() => !busy && setMode(undefined)}>
      {mode && data && <div className="research-library-form">
        {mode === 'follow-up' && <>
          <label>任务类型<Select aria-label="任务类型" value={kind} disabled={busy} onChange={next => { setKind(next); setSubmissionId(undefined); }}
            options={Object.entries(labels).map(([value, label]) => ({ value, label, disabled: requiresSubmission(value as OutcomeFollowUpKind) && !data.submissions.length }))} /></label>
          {!data.submissions.length && <p>投稿返修和改投需要先记录实际投稿。</p>}
          {(requiresSubmission(kind) || data.submissions.length > 0) && <label>原投稿<Select aria-label="原投稿" value={submissionId} disabled={busy}
            allowClear={!requiresSubmission(kind)} onChange={setSubmissionId} options={data.submissions.map(item => ({
              value: item.id, label: `${item.submittedOn} · ${item.venue} · ${item.manuscript.filename} v${item.manuscript.version}`,
            }))} /></label>}
        </>}
        {submission ? <p>冻结稿件 · {submission.manuscript.filename} v{submission.manuscript.version}</p> :
          <label>稿件版本<Select aria-label="稿件版本" value={manuscriptKey} disabled={busy} onChange={setManuscriptKey}
            options={data.manuscripts.map(item => ({ value: refKey(item), label: `${item.filename} v${item.version}` }))} /></label>}
        {mode === 'submission' ? <>
          <label>投稿刊物或会议<Input value={venue} disabled={busy} maxLength={200} onChange={event => setVenue(event.target.value)} /></label>
          <label>实际投稿日期<Input type="date" value={date} disabled={busy} onChange={event => setDate(event.target.value)} /></label>
        </> : <>
          <label>任务标题<Input aria-label="任务标题" value={title} disabled={busy} maxLength={200} placeholder={kind === 'derivative' ? '如改写为专利或研究报告' : undefined}
            onChange={event => setTitle(event.target.value)} /></label>
          <label>{kind === 'peer_revision' ? '外部审稿意见与返修要求' : '任务说明'}<Input.TextArea rows={5} value={instructions} disabled={busy}
            maxLength={8000} onChange={event => setInstructions(event.target.value)} /></label>
          <label>关联实验和数据<Select aria-label="关联实验和数据" mode="multiple" value={experimentKeys} disabled={busy}
            onChange={setExperimentKeys} options={data.experiments.map(item => ({ value: refKey(item), label: `${item.title} v${item.version}`,
              disabled: experimentKeys.length >= 25 && !experimentKeys.includes(refKey(item)) }))} /></label>
        </>}
        {error && <Alert type="error" message={error} />}
      </div>}
    </Modal>
  </section>;
}

export function OutcomeFollowUpSource({ taskId, known }: { taskId: string; known?: boolean }) {
  const service = useWorkspaceAvailability(true);
  const params = { id: taskId };
  const read = useResearchRead(signal => researchApi('getOutcomeFollowUpSource', { params, signal }),
    `outcome-follow-up-source:${taskId}`, Boolean(known) || (service.supports(88) && !service.supports(89)), { poll: value => value?.data !== null });
  const detail = read.data?.data;
  if (!detail) return known ? <section className="personal-todo-source" aria-label="科研任务来源">
    <h3>冻结来源</h3>
    {read.error ? <Alert type="warning" message="暂时无法读取冻结来源" description={read.error}
      action={<Button size="small" onClick={() => void read.refresh()}>重试</Button>} />
      : <p role="status">{read.loading ? '正在核对冻结来源…' : '冻结来源当前不可读取。'}</p>}
  </section> : null;
  const { source } = detail;
  const authorize = async (ref: ExperimentRef | ManuscriptRef, signal: AbortSignal) => {
    const latest = await researchApi('getOutcomeFollowUpSource', { params, signal });
    const current = latest.data?.source;
    if (!current || ![current.manuscript, ...current.experiments].some(item => refKey(item) === refKey(ref)))
      throw new Error('当前无法读取此项冻结依据。');
  };
  const manuscript = source?.manuscript;
  return <section className="personal-todo-source" aria-label="科研任务来源">
    <h3>{labels[detail.kind]}依据</h3>
    {source && manuscript ? <>
      <p><Link to={archivePath(source.archiveId)}>{source.title}</Link> · 归档版本 v{source.sourceVersion}</p>
      {source.submission && <p>原投稿 · {source.submission.venue} · {source.submission.submittedOn}</p>}
      <FrozenInput label={`稿件 · ${manuscript.filename} v${manuscript.version}`}>
        {manuscript.artifact
          ? <TaskArtifactDownload artifact={manuscript.artifact} authorize={signal => authorize(manuscript, signal)} />
          : <ArchivedOriginalDownload id={manuscript.id} version={manuscript.version} hash={manuscript.sha256} authorize={signal => authorize(manuscript, signal)} />}
      </FrozenInput>
      {source.experiments.map(item => item.kind === 'outcome'
        ? <p key={refKey(item)}><Link to={archivePath(item.id)}>{item.title} · v{item.version}</Link></p>
        : <FrozenInput key={refKey(item)} label={`${item.title} · v${item.version}`}>
          <ArchivedOriginalDownload id={item.id} version={item.version} hash={item.sha256} authorize={signal => authorize(item, signal)} />
        </FrozenInput>)}
      {source.unavailableExperiments > 0 && <p role="status">{source.unavailableExperiments} 项实验依据当前不可读取。</p>}
    </> : <p role="status">冻结来源当前不可读取。</p>}
  </section>;
}
