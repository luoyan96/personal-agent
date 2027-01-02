import { createHash } from 'node:crypto';
import type { TaskSource, TaskTarget } from '../../../../integrations/deepseek-harness/desktop/task-workspace';

const { ArchivedOutcome, OutcomeFollowUpDetail, outcomeFollowUpMaterials } =
  require('./localDshRuntime') as typeof import('../../../../integrations/deepseek-harness/desktop/local-runtime');

type Read = (url: string) => Promise<unknown>;

export async function readFrozenOutcomeSource(read: Read, target: TaskTarget) {
  if (target.kind !== 'personal') throw Error('冻结依据只用于其个人后续任务。');
  const detail = OutcomeFollowUpDetail.nullable().parse(await read(`/api/v1/outcome-archive/follow-up-tasks/${target.taskId}?execution=v1`));
  if (!detail?.source || detail.source.unavailableExperiments)
    throw Object.assign(Error('本任务的冻结稿件或实验依据当前不可读取，请在任务中核对。'), { status: 403 });
  return detail.source;
}

export async function readFrozenOutcomeInput(read: Read, target: TaskTarget,
  selected: Pick<TaskSource, 'kind' | 'id' | 'version'> & { sha256?: string }) {
  const frozen = await readFrozenOutcomeSource(read, target);
  const ref = outcomeFollowUpMaterials(frozen).find(item => item.kind === selected.kind &&
    item.id === selected.id && item.version === selected.version);
  if (!ref) throw Object.assign(Error('该版本不在任务的冻结依据中。'), { status: 403 });
  const checkDigest = (sha256: string) => {
    if ((ref.sha256 && ref.sha256 !== sha256) || (selected.sha256 && selected.sha256 !== sha256))
      throw Object.assign(Error('冻结依据的校验值已变化。'), { status: 409 });
  };
  if (ref.kind === 'outcome_artifact') {
    const artifact = frozen.manuscript.artifact;
    if (!artifact || artifact.id !== ref.id || artifact.version !== ref.version || artifact.accessStatus === 'revoked')
      throw Object.assign(Error('冻结稿件当前不可读取。'), { status: 403 });
    checkDigest(artifact.sha256);
    return { metadata: { ...artifact, byteLength: artifact.size }, url: `/api/v1/artifacts/${ref.id}/content` };
  }
  if (ref.kind === 'outcome_summary') {
    const outcome = ArchivedOutcome.parse(await read(`/api/v1/outcome-archive/${ref.id}`));
    if (outcome.id !== ref.id || outcome.source.version !== ref.version)
      throw Object.assign(Error('关联成果的冻结版本当前不可读取。'), { status: 403 });
    const bytes = Buffer.from(JSON.stringify({ id: outcome.id, title: outcome.title, source: outcome.source, summary: outcome.summary }, null, 2));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    checkDigest(sha256);
    return { metadata: { filename: `outcome-${ref.id}-v${ref.version}.json`, sha256, byteLength: bytes.length }, url: '', bytes };
  }
  const file = frozen.fileLengths?.find(item => item.id === ref.id && item.version === ref.version && item.sha256 === ref.sha256);
  if (!file) throw Object.assign(Error('冻结资料的确切版本当前不可读取。'), { status: 403 });
  checkDigest(file.sha256);
  return { metadata: { filename: ref.title, sha256: file.sha256, byteLength: file.byteLength },
    url: `/api/v1/research-library/files/${ref.id}/content?version=${ref.version}` };
}
