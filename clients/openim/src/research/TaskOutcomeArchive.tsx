import type { ArchivedOutcomeLinkInput, RequestFor } from '@research-agent-platform/contracts';
import { Alert, Button, Checkbox, Modal, Select } from 'antd';
import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { researchApi } from './api';
import { OutcomeArchiveLinkPicker } from './OutcomeArchiveLinkPicker';
import { deliveryDisplaySummary } from './task-delivery-command';
import { usePersonalOperation } from './usePersonalOperation';
import { useWorkspaceAvailability } from './useWorkspaceAvailability';
import './research-library.scss';

export type ArchiveCandidate = { id: string; version: number; revision?: number; summary: string };
type Scope = RequestFor<'archiveTaskOutcome'>['body']['scope'];

export function TaskOutcomeArchive({ taskId, kind, taskVersion, candidates }: {
  taskId: string;
  kind: 'personal' | 'research';
  taskVersion: number;
  candidates: ArchiveCandidate[];
}) {
  const service = useWorkspaceAvailability(candidates.length > 0);
  const operation = usePersonalOperation(true, `archive-outcome:${kind}:${taskId}:${taskVersion}`);
  const [dialog, setDialog] = useState<string>();
  const [sourceId, setSourceId] = useState<string>();
  const [scope, setScope] = useState<Scope>();
  const [links, setLinks] = useState<(ArchivedOutcomeLinkInput & { title: string })[]>([]);
  const [allowLearning, setAllowLearning] = useState(false);
  const [receipt, setReceipt] = useState<{ id: string; scope: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const retry = useRef<{ fingerprint: string; key: string }>();
  const open = dialog === operation.scope;
  const source = candidates.find(item => item.id === sourceId);
  if (!service.supports(80) || !candidates.length) return null;

  const begin = () => {
    setSourceId(undefined);
    setScope(undefined);
    setLinks([]);
    setAllowLearning(false);
    setError('');
    setBusy(false);
    setDialog(operation.scope);
  };

  const save = async () => {
    if (!open || busy || !source || !scope) return;
    const { isCurrent } = operation.capture();
    const body = { expectedTaskVersion: taskVersion, source: { id: source.id, version: source.version }, scope, confirm: true as const,
      ...(links.length ? { links: links.map(({ title: _, ...link }) => link) } : {}),
      ...(allowLearning ? { allowRevisionLearning: true } : {}) };
    const fingerprint = JSON.stringify([operation.scope, body]);
    const key = retry.current?.fingerprint === fingerprint ? retry.current.key : crypto.randomUUID();
    retry.current = { fingerprint, key };
    setBusy(true);
    setError('');
    try {
      const result = await researchApi('archiveTaskOutcome', { params: { kind, id: taskId }, body, idempotencyKey: key });
      if (!isCurrent()) return;
      setReceipt({ id: result.data.id, scope: operation.scope });
      setDialog(undefined);
      retry.current = undefined;
    } catch (failure) {
      if (isCurrent()) setError(failure instanceof Error ? failure.message : '入藏未完成，请重试。');
    } finally {
      if (isCurrent()) setBusy(false);
    }
  };

  return <section aria-label="成果入藏" className="task-outcome-archive">
    <Button onClick={begin}>将已验收成果入藏…</Button>
    {receipt?.scope === operation.scope && <p role="status">
      已入藏。<Link to={`/library?${new URLSearchParams({ panel: 'outcomes', archive: receipt.id })}`}>查看入藏成果</Link>
    </p>}
    <Modal title="入藏已验收成果" open={open} okText="确认入藏" cancelText="取消"
      okButtonProps={{ disabled: !source || !scope }} confirmLoading={busy} closable={!busy}
      maskClosable={!busy} onCancel={() => !busy && setDialog(undefined)} onOk={() => void save()}>
      <div className="research-library-form">
        <label>已验收版本<Select aria-label="已验收版本" placeholder="选择版本" value={sourceId} disabled={busy}
          onChange={setSourceId} options={candidates.map(item => ({ value: item.id,
            label: item.revision ? `交付第 ${item.revision} 版` : `已验收个人交付 · 任务 v${item.version}` }))} /></label>
        {source && <p className="whitespace-pre-wrap break-words">{deliveryDisplaySummary(source.summary)}</p>}
        <label>档案可见范围<Select aria-label="档案可见范围" placeholder="选择可见范围" value={scope}
          disabled={busy} onChange={setScope} options={[
            { value: 'owner_private', label: '仅自己' },
            ...(kind === 'research' ? [{ value: 'task_scoped', label: '有权查看本任务的成员' }] : []),
          ]} /></label>
        <p>档案指向选定版本，附件和原件按来源授权读取。</p>
        {open && service.supports(87) && <>
          <OutcomeArchiveLinkPicker links={links} onChange={setLinks} disabled={busy} />
          <Checkbox checked={allowLearning} disabled={busy}
            onChange={event => setAllowLearning(event.target.checked)}>允许记录人工修订并由我采纳为个人方法</Checkbox>
        </>}
        {error && <Alert type="error" message={error} />}
      </div>
    </Modal>
  </section>;
}
