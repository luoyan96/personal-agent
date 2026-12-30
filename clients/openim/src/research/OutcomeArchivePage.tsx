import type { ArchivedOutcome, ArchivedOutcomeReuseInput } from '@research-agent-platform/contracts';
import { Alert, Button, Input, Modal, Popconfirm, Select, Space } from 'antd';
import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { researchApi } from './api';
import { ResearchFileDownload } from './ResearchFileDownload';
import { TaskArtifactDownload } from './TaskArtifactDownload';
import { deliveryDisplaySummary } from './task-delivery-command';
import { usePersonalOperation } from './usePersonalOperation';
import { useResearchRead } from './useResearchRead';
import { workbenchTaskPath } from './workbench-links';

const scopeLabel = { owner_private: '仅自己', task_scoped: '有权查看本任务的成员' } as const;
const reuseLabel = { method: '方法', template: '模板' } as const;
const archiveUrl = '/library?panel=outcomes';
const archiveLink = (id: string) => `/library?${new URLSearchParams({ panel: 'outcomes', archive: id })}`;
const sourceLabel = ({ taskKind, source }: ArchivedOutcome) => taskKind === 'research'
  ? `交付第 ${source.revision} 版` : `已验收个人交付 · 任务 v${source.version}`;
const failed = (error: unknown) => error instanceof Error ? error.message : '操作未完成，请重试。';

function ArchivedOriginal({ id, version, hash, authorize }: { id: string; version: number; hash: string; authorize: (signal: AbortSignal) => Promise<void> }) {
  const read = useResearchRead(async signal => {
    await authorize(signal);
    return researchApi('researchFile', { params: { id }, signal });
  }, `archived-original:${id}:${version}`);
  const metadata = read.data?.data.versions.find(item => item.version === version && item.sha256 === hash);
  if (metadata) return <ResearchFileDownload id={id} version={metadata} disabled={false} authorize={authorize} />;
  if (read.loading) return <p role="status">正在核对原件版本…</p>;
  return <p role="status">当前无法读取此版原件。</p>;
}

function ArchiveDetail({ id }: { id: string }) {
  const read = useResearchRead(signal => researchApi('archivedOutcome', { params: { id }, signal }), `archived-outcome:${id}`);
  const current = read.data?.data;
  const operation = usePersonalOperation(Boolean(current), `archived-outcome:${id}`);
  const [draft, setDraft] = useState<ArchivedOutcomeReuseInput>();
  const [openOriginal, setOpenOriginal] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const retry = useRef<{ fingerprint: string; key: string }>();
  const authorizeDownload = async (signal: AbortSignal) => {
    await researchApi('archivedOutcome', { params: { id }, signal });
  };

  const mutate = async (write: () => Promise<unknown>, done?: () => void) => {
    if (busy) return;
    const { isCurrent } = operation.capture();
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await write();
      if (!isCurrent()) return;
      done?.();
      await read.refresh();
    } catch (failure) {
      if (isCurrent()) {
        setError(failed(failure));
        await read.refresh();
      }
    } finally {
      setBusy(false);
    }
  };

  const copy = async (reuseId: string) => {
    if (busy) return;
    const { isCurrent } = operation.capture();
    setError('');
    setNotice('');
    try {
      const fresh = await researchApi('archivedOutcome', { params: { id } });
      if (!isCurrent()) return;
      const reuse = fresh.data.reuses.find(item => item.id === reuseId);
      if (!reuse) throw new Error('此条提炼已撤回。');
      await navigator.clipboard.writeText(reuse.content);
      if (isCurrent()) setNotice('已复制正文。');
    } catch (failure) {
      if (isCurrent()) { setError(failed(failure)); await read.refresh(); }
    }
  };

  const saveReuse = async () => {
    if (!draft) return;
    const fingerprint = JSON.stringify([id, draft]);
    const key = retry.current?.fingerprint === fingerprint ? retry.current.key : crypto.randomUUID();
    retry.current = { fingerprint, key };
    await mutate(
      () => researchApi('createArchivedOutcomeReuse', { params: { id }, body: { ...draft, confirm: true }, idempotencyKey: key }),
      () => { retry.current = undefined; setDraft(undefined); },
    );
  };

  return <>
    <Link to={archiveUrl}>返回成果档案</Link>
    {read.error && <Alert type="warning" message="档案不可读取" description={read.error}
      action={<Button onClick={() => void read.refresh()}>重新读取</Button>} />}
    {notice && <p role="status">{notice}</p>}
    {read.loading && !current && <p role="status">正在读取档案…</p>}
    {current && <>
      <header className="outcome-archive-heading">
        <h2>{current.title}</h2>
        <p>{sourceLabel(current)} · {scopeLabel[current.scope]}</p>
      </header>
      <p className="outcome-archive-text">{deliveryDisplaySummary(current.summary)}</p>
      <Space wrap>
        <Link to={workbenchTaskPath(current.taskId, current.taskKind)}>查看来源任务</Link>
        {current.canWithdraw && <Popconfirm title="撤回这份档案？" description="此档案和关联的提炼将停止提供。来源任务中的交付保持原权限。"
          okText="撤回" cancelText="取消" onConfirm={() => mutate(
            () => researchApi('withdrawArchivedOutcome', { params: { id }, body: {} }),
            () => setNotice('档案已撤回。'),
          )}><Button danger disabled={busy}>撤回档案</Button></Popconfirm>}
      </Space>
      {(current.artifacts.length > 0 || current.originals.length > 0) && <section aria-label="验收附件与原件">
        <h3>验收附件与原件</h3>
        {current.artifacts.map(artifact => <TaskArtifactDownload key={artifact.id} artifact={artifact} authorize={authorizeDownload} />)}
        {current.originals.map((item, index) => {
          const [, file, version, hash] = item.locator.split(':');
          const key = `${item.locator}:${index}`;
          return <div className="outcome-archive-original" key={key}>
            <Button type="link" aria-expanded={openOriginal === key} onClick={() => setOpenOriginal(openOriginal === key ? undefined : key)}>
              {item.label} · {version}
            </Button>
            {openOriginal === key && <ArchivedOriginal id={file!} version={Number(version!.slice(1))} hash={hash!} authorize={authorizeDownload} />}
          </div>;
        })}
      </section>}
      <section aria-label="人工提炼">
        <div className="outcome-archive-controls">
          <h3>人工提炼</h3>
          <Button onClick={() => { setError(''); setDraft({ kind: 'method', title: '', content: '' }); }}>提炼方法或模板…</Button>
        </div>
        {error && !draft && <Alert type="error" message={error} />}
        {!current.reuses.length && <p>这份成果还没有人工提炼的方法或模板。</p>}
        {current.reuses.map(item => <article className="outcome-archive-card" key={item.id}>
          <h4>{reuseLabel[item.kind]} · {item.title}</h4>
          <p className="outcome-archive-text">{item.content}</p>
          <Space wrap>
            <Button onClick={() => void copy(item.id)} disabled={busy}>复制正文</Button>
            {item.canWithdraw && <Popconfirm title="撤回这条提炼？" okText="撤回" cancelText="取消"
              onConfirm={() => mutate(() => researchApi('withdrawArchivedOutcomeReuse', { params: { id, reuseId: item.id }, body: {} }))}>
              <Button danger disabled={busy}>撤回提炼</Button>
            </Popconfirm>}
          </Space>
        </article>)}
      </section>
      <Modal title="从已入藏成果提炼" open={!!draft} okText="保存提炼" cancelText="取消" confirmLoading={busy}
        closable={!busy} maskClosable={!busy} okButtonProps={{ disabled: !draft?.title.trim() || !draft?.content.trim() }}
        onCancel={() => !busy && setDraft(undefined)} onOk={() => void saveReuse()}>
        {draft && <div className="research-library-form">
          <p>可见范围为{scopeLabel[current.scope]}。写下可复用的步骤或模板，正文从空白开始。</p>
          <label>类型<Select aria-label="提炼类型" disabled={busy} value={draft.kind}
            options={[{ value: 'method', label: '方法' }, { value: 'template', label: '模板' }]}
            onChange={kind => setDraft({ ...draft, kind })} /></label>
          <label>标题<Input aria-label="提炼标题" maxLength={200} disabled={busy} value={draft.title}
            onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
          <label>正文<Input.TextArea aria-label="提炼正文" maxLength={8000} rows={6} disabled={busy} value={draft.content}
            onChange={event => setDraft({ ...draft, content: event.target.value })} /></label>
          {error && <Alert type="error" message={error} />}
        </div>}
      </Modal>
    </>}
  </>;
}

function ArchiveList() {
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState<'all' | 'method' | 'template'>('all');
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const read = useResearchRead(
    signal => researchApi('archivedOutcomes', { query: { search, kind, cursor }, signal }),
    JSON.stringify(['archive-list', search, kind, cursor]),
  );
  return <>
    <header className="outcome-archive-heading"><h2>成果档案</h2></header>
    <div className="outcome-archive-controls">
      <Input.Search aria-label="检索成果、方法和模板" placeholder="检索成果、方法和模板" maxLength={200} allowClear
        onSearch={value => { setSearch(value.trim()); setPages([]); }} />
      <Select aria-label="档案类型" value={kind} onChange={value => { setKind(value); setPages([]); }}
        options={[{ value: 'all', label: '全部' }, { value: 'method', label: '方法' }, { value: 'template', label: '模板' }]} />
    </div>
    {read.error && <Alert type="warning" message="档案暂不可读取" description={read.error} action={<Button
      onClick={() => pages.length ? setPages([]) : void read.refresh()}>重新读取</Button>} />}
    {read.loading && !read.data && <p role="status">正在读取档案…</p>}
    {read.data?.data.length === 0 && <p>{search || kind !== 'all' ? '没有找到匹配的成果。' : '在任务验收后，可以主动将交付版本入藏。'}</p>}
    {read.data?.data.map(item => <article className="outcome-archive-card" key={item.id}>
      <h3><Link to={archiveLink(item.id)}>{item.title}</Link></h3>
      <p>{sourceLabel(item)} · {scopeLabel[item.scope]}</p>
      {item.reuses.length > 0 && <ul>{item.reuses.map(reuse => <li key={reuse.id}>{reuseLabel[reuse.kind]} · {reuse.title}</li>)}</ul>}
    </article>)}
    <Space>
      {pages.length > 0 && <Button onClick={() => setPages(pages.slice(0, -1))}>上一页</Button>}
      {read.data?.nextCursor && <Button onClick={() => setPages([...pages, read.data!.nextCursor!])}>下一页</Button>}
    </Space>
  </>;
}

export function OutcomeArchivePage({ archiveId }: { archiveId: string | null }) {
  const operation = usePersonalOperation(true, 'outcome-archive-page');
  return <section className="outcome-archive-page" aria-label="成果档案">
    {archiveId ? <ArchiveDetail key={`${operation.scope}:${archiveId}`} id={archiveId} /> : <ArchiveList key={operation.scope} />}
  </section>;
}
