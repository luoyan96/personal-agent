import { researchApi } from './api';
import { ResearchFileDownload } from './ResearchFileDownload';
import { useResearchRead } from './useResearchRead';

export function ArchivedOriginalDownload({ id, version, hash, authorize }: { id: string; version: number; hash: string; authorize: (signal: AbortSignal) => Promise<void> }) {
  const read = useResearchRead(async signal => {
    await authorize(signal);
    return researchApi('researchFile', { params: { id }, signal });
  }, `archived-original:${id}:${version}:${hash}`, true, { poll: false });
  const metadata = read.data?.data.versions.find(item => item.version === version && item.sha256 === hash);
  if (metadata) return <ResearchFileDownload id={id} version={metadata} disabled={false} authorize={authorize} />;
  if (read.loading) return <p role="status">正在核对原件版本…</p>;
  return <p role="status">当前无法读取此版原件。</p>;
}
