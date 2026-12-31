import type {
  LearnedSourceFile,
  ResearchReadReceipt,
} from "@research-agent-platform/contracts";

export type DeliveryReferenceLocation = { key: string; label: string; detail?: string };
export type DeliveryReferenceGroup = {
  key: string;
  title: string;
  locations: readonly DeliveryReferenceLocation[];
};

export function learnedDeliveryReferences(
  sources: readonly LearnedSourceFile[] | undefined,
): DeliveryReferenceGroup[] {
  const files = new Map<
    string,
    {
      key: string;
      title: string;
      locations: Map<string, DeliveryReferenceLocation>;
    }
  >();
  for (const source of sources ?? []) {
    const key = `${source.sourceId}:${source.fileId}`;
    const file = files.get(key) ?? {
      key,
      title: source.relativePath,
      locations: new Map(),
    };
    files.set(key, file);
    for (const { revision, start, end } of source.locations) {
      const locationKey = `${revision}:${start}:${end}`;
      file.locations.set(locationKey, {
        key: locationKey,
        label: `原文字符 ${start + 1}–${end}`,
        detail: `版本 ${revision.slice(0, 8)}`,
      });
    }
  }
  return Array.from(files.values(), ({ key, title, locations }) => ({
    key,
    title,
    locations: Array.from(locations.values()),
  }));
}

export function researchDeliveryReferences(
  read: ResearchReadReceipt,
): DeliveryReferenceGroup[] {
  const files = new Map<
    string,
    { key: string; title: string; locations: DeliveryReferenceLocation[] }
  >();
  for (const { label, filename, citation } of read.sources) {
    const { sourceId, version, pageNumber, start, end } = citation;
    const key = `research-file:${sourceId}`;
    const file = files.get(key) ?? { key, title: filename, locations: [] };
    files.set(key, file);
    file.locations.push({
      key: label,
      label: `[${label}] 第 ${pageNumber} 页 · 字符 ${start + 1}–${end}`,
      detail: `版本 ${version}`,
    });
  }
  return Array.from(files.values());
}
