import type { ArchivedOutcomeLinkInput } from '@research-agent-platform/contracts';
import { Alert, Button, Select, Space } from 'antd';
import { useState } from 'react';
import { researchApi } from './api';
import { useResearchRead } from './useResearchRead';

export const archiveFileRoles = { data: '数据', code: '代码', result: '成果', revision: '修订证据' } as const;
const roles = { ...archiveFileRoles, outcome: '相关成果档案' } as const;
type Kind = keyof typeof roles;

export function OutcomeArchiveLinkPicker({ links, onChange, disabled }: {
  links: (ArchivedOutcomeLinkInput & { title: string })[];
  onChange: (links: (ArchivedOutcomeLinkInput & { title: string })[]) => void;
  disabled: boolean;
}) {
  const [kind, setKind] = useState<Kind>('data');
  const [collection, setCollection] = useState<string>();
  const [file, setFile] = useState<string>();
  const [version, setVersion] = useState<number>();
  const [outcome, setOutcome] = useState<string>();
  const collections = useResearchRead(signal => researchApi('researchCollections', { query: { limit: 100 }, signal }),
    'outcome-link-collections', kind !== 'outcome', { poll: false });
  const files = useResearchRead(signal => researchApi('researchFiles', { params: { id: collection! }, query: { limit: 100 }, signal }),
    `outcome-link-files:${collection}`, !!collection && kind !== 'outcome', { poll: false });
  const versions = useResearchRead(signal => researchApi('researchFile', { params: { id: file! }, signal }),
    `outcome-link-versions:${file}`, !!file && kind !== 'outcome', { poll: false });
  const outcomes = useResearchRead(signal => researchApi('archivedOutcomes', { query: { limit: 50 }, signal }),
    'outcome-link-outcomes', kind === 'outcome', { poll: false });
  const selected = versions.data?.data.versions.find(item => item.version === version);
  const related = outcomes.data?.data.find(item => item.id === outcome);
  const next = kind === 'outcome'
    ? related && { kind, id: related.id, version: related.source.version, title: related.title }
    : file && selected ? { kind, id: file, version: selected.version, title: selected.filename, sha256: selected.sha256 } : undefined;
  const duplicate = next && links.some(item => item.kind === next.kind && item.id === next.id && item.version === next.version);
  const readError = collections.error || files.error || versions.error || outcomes.error;
  return <fieldset>
    <legend>关联资料和成果的指定版本</legend>
    {links.map((item, index) => <div key={`${item.kind}:${item.id}:${item.version}`}>
      {roles[item.kind]} · {item.title} · v{item.version}{' '}
      <Button type="link" disabled={disabled} onClick={() => onChange(links.filter((_, i) => i !== index))}>移除</Button>
    </div>)}
    {links.length < 25 && <Space wrap>
      <Select aria-label="关联类型" value={kind} disabled={disabled} onChange={setKind}
        options={Object.entries(roles).map(([value, label]) => ({ value, label }))} />
      {kind === 'outcome' ? <Select aria-label="关联成果档案" value={outcome} disabled={disabled} showSearch
        placeholder="选择成果档案" optionFilterProp="label" onChange={setOutcome}
        options={outcomes.data?.data.map(item => ({ value: item.id, label: `${item.title} · v${item.source.version}` }))} />
        : <>
          <Select aria-label="关联资料目录" value={collection} disabled={disabled} showSearch
            placeholder="选择目录" optionFilterProp="label" onChange={value => { setCollection(value); setFile(undefined); setVersion(undefined); }}
            options={collections.data?.data.filter(item => !item.externalSource).map(item => ({ value: item.id, label: item.name }))} />
          <Select aria-label="关联资料文件" value={file} disabled={disabled || !collection} showSearch
            placeholder="选择文件" optionFilterProp="label" onChange={value => { setFile(value); setVersion(undefined); }}
            options={files.data?.data.map(item => ({ value: item.id, label: item.filename }))} />
          <Select aria-label="关联资料版本" value={version} disabled={disabled || !file}
            placeholder="选择版本" onChange={setVersion}
            options={versions.data?.data.versions.map(item => ({ value: item.version, label: `${item.filename} · v${item.version}` }))} />
        </>}
      <Button disabled={disabled || !next || duplicate} onClick={() => next && onChange([...links, next])}>添加关联</Button>
    </Space>}
    {readError && <Alert type="warning" message={readError} />}
  </fieldset>;
}
