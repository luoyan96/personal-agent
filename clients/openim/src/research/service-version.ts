// Public compatibility metadata only. The configured desktop service is bound
// to this renderer origin; changing it reloads the document and this module.
// Never persist account data or use a version as an authorization decision.
let version: string | undefined;
let scopedMemory: boolean | undefined;
export const scopedMemoryHeader = "X-AcceptCat-Scoped-Memory";
const listeners = new Set<() => void>();
export function validServiceVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 40 &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
  );
}
export function observeServiceVersion(value: unknown, scopedMemoryValue?: string | null) {
  if (!validServiceVersion(value)) return;
  const supported = scopedMemoryValue === undefined ? scopedMemory : scopedMemoryValue === "files-v1";
  if (value === version && supported === scopedMemory) return;
  version = value;
  scopedMemory = supported;
  for (const listener of listeners) listener();
}
export const getServiceVersion = () => version;
export const getScopedMemorySupport = () => scopedMemory;
export function supportsTeamTaskAdjustments() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 77;
}
export function supportsPlatformKnowledge() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 79;
}
export function supportsIndependentProjectFollowup() {
  if (!version) return false;
  const [major, minor] = version.split('.').map(Number);
  return major === 0 && minor >= 85;
}
export function supportsResearchCollaboration() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 86;
}
export function supportsLearningDocumentIndex() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 87;
}
export function supportsTeamCoordination() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 78;
}
export function supportsCompanionMemory() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 54;
}
export function supportsCompanionPersonalFacts() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 56;
}
export function supportsClosedTopicResume() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 52;
}
export function subscribeServiceVersion(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function supportsLiteratureRecommendations() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 55;
}
export function hasAssistantWorkbenchJobs() {
  if (!version) return false;
  const [major, minor] = version.split(".").map(Number);
  return major === 0 && minor >= 60;
}
