import { Alert, App, Button, Drawer, Empty, Space, Tag } from "antd";
import { useState, useSyncExternalStore } from "react";
import type { LearnedSkillSummary, LearningSource } from "@research-agent-platform/contracts";
import type { LearningLocalSource } from "../types/libraryLearning";
import { researchApi } from "./api";
import { useResearchStore } from "./store";
import { useResearchRead } from "./useResearchRead";
import { LearnedSkillVersionControls } from "./LearnedSkillVersionControls";
import { LearningDocumentIndex } from "./LearningDocumentIndex";
import { subscribeServiceVersion, supportsLearningDocumentIndex } from "./service-version";
import "./library-learning.scss";

const localLabels: Record<LearningLocalSource["status"], string> = {
  waiting: "等待扫描", scanning: "正在读取文件", ready: "本机扫描完成",
  failed: "本机扫描有问题", revoking: "等待服务确认撤回",
  offline: "同步设备或连接暂不可用", limited: "已达到目录读取上限",
};
const fileLabels = {
  synced: "已同步文字", excerpt: "已同步部分文字", unreadable: "未读取", waiting: "等待读取",
};
const learningLabels: Record<LearningSource["learningStatus"], string> = {
  pending: "等待模型学习", learning: "模型正在学习", ready: "已处理同步的文字",
  blocked: "模型暂不可用", failed: "学习失败", revoked: "已撤回",
};

async function readRemote(signal: AbortSignal) {
  const sources: LearningSource[] = [];
  const skills: LearnedSkillSummary[] = [];
  let sourceCursor: string | undefined;
  let skillCursor: string | undefined;
  let hasSources = true;
  let hasSkills = true;
  while (hasSources || hasSkills) {
    const limit = 100;
    const pages: [{ data: LearningSource[] } | undefined, { data: LearnedSkillSummary[] } | undefined] = await Promise.all([
      hasSources ? researchApi("learningSources", { query: { after: sourceCursor, limit }, signal }) : undefined,
      hasSkills ? researchApi("learnedSkills", { query: { after: skillCursor, limit }, signal }) : undefined,
    ]);
    const sourcePage: { data: LearningSource[] } | undefined = pages[0];
    const skillPage: { data: LearnedSkillSummary[] } | undefined = pages[1];
    if ((sourcePage?.data.length === limit && sourcePage.data[limit - 1].id === sourceCursor) ||
        (skillPage?.data.length === limit && skillPage.data[limit - 1].id === skillCursor))
      throw new Error("资料学习列表分页无法继续。");
    if (sourcePage) sources.push(...sourcePage.data);
    if (skillPage) skills.push(...skillPage.data);
    hasSources = sourcePage?.data.length === limit;
    hasSkills = skillPage?.data.length === limit;
    sourceCursor = sourcePage?.data[sourcePage.data.length - 1]?.id;
    skillCursor = skillPage?.data[skillPage.data.length - 1]?.id;
  }
  return { sources, skills };
}

function LearningContent({ generation }: { generation: number }) {
  const native = window.electronAPI?.libraryLearning;
  const documentIndex = useSyncExternalStore(subscribeServiceVersion, supportsLearningDocumentIndex);
  const { modal } = App.useApp();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string>();
  const remote = useResearchRead(readRemote, "library-learning:remote");
  const local = useResearchRead(() => native!.list(), "library-learning:local", !!native);
  const skills = remote.data?.skills ?? [];
  const liveSkills = skills.filter(skill => !local.data?.some(source =>
    (skill.sourceIds ?? [skill.sourceId]).includes(source.id) && source.status === "revoking"));
  const selectedSkill = liveSkills.find(skill => skill.id === selected);
  const detail = useResearchRead(
    signal => researchApi("learnedSkill", { params: { id: selected! }, signal }).then(result => result.data),
    `library-learning:skill:${selectedSkill?.id}:${selectedSkill?.version}`,
    !!selectedSkill,
    { poll: false },
  );
  const sources = new Map<string, { local?: LearningLocalSource; remote?: LearningSource }>();
  for (const localSource of local.data ?? []) sources.set(localSource.id, { local: localSource });
  for (const remoteSource of remote.data?.sources ?? []) {
    if (remoteSource.status === "active")
      sources.set(remoteSource.id, { ...sources.get(remoteSource.id), remote: remoteSource });
    else sources.delete(remoteSource.id);
  }
  const run = async (id: string, action: () => Promise<unknown>) => {
    if (busy || useResearchStore.getState().generation !== generation) return;
    setBusy(id);
    setError("");
    try {
      await action();
      await Promise.all([local.refresh(), remote.refresh()]);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method .*?: Error: /, "") : "操作未完成，请重试。");
    } finally {
      setBusy("");
    }
  };
  const selectFolder = () => modal.confirm({
    title: "授权学习本地资料文件夹",
    content: (
      <div>
        <p>保持 Windows 客户端登录时，DeepChat 会定期读取所选目录及子目录中支持的文件。每个目录最多 200 份资料。</p>
        <p>只有你可访问索引。DeepChat 服务会接收文字摘录、相对路径及文件指纹。归类使用你的个人模型，模型会读取摘录和文件名，可能产生用量。原件和本地目录位置留在这台电脑。</p>
        <p>每份资料最多同步 24,000 个字符。Windows 会分批识别 PDF 中最多 24 个无文字层的页面，资料学习支持最大 20 MiB 的 PDF。识别结果可能需要核对。</p>
          <p>生成的方法可供本人助理和获授权的独立工作台按需选用。可停用某个方法，也可撤回整个目录的授权。</p>
      </div>
    ),
    okText: "授权并选择文件夹",
    cancelText: "取消",
    onOk: () => run("pick", () => native!.pick()),
  });
  const revoke = (id: string, version?: number) => modal.confirm({
    title: "撤回这个学习来源？",
    content: (
      <div>
        <p>撤回后，DeepChat 会停止读取这个目录。服务端确认后，会移除此目录的索引和授权。相同资料若在另一处独立授权，可继续通过另一处来源使用。</p>
        <p>此前使用这些 Skill 生成的私聊回复可能无法再查看，工作台成果可能无法再下载。请先保存需要保留的成果。</p>
        <p>停用单个 Skill 后，仍可查看此前的私聊回复并下载工作台成果。</p>
      </div>
    ),
    okText: "撤回授权",
    cancelText: "取消",
    okButtonProps: { danger: true },
    onOk: () => run(id, async () => {
      if (sources.get(id)?.local && native) await native.revoke(id);
      else await researchApi("revokeLearningSource", { params: { id }, body: { expectedVersion: version! } });
    }),
  });
  const checkedSkill = selectedSkill?.version === detail.data?.version ? detail.data : undefined;
  const listSkills = (items:LearnedSkillSummary[]) => <ul className="library-learning-skills">
    {items.map(skill => <li key={skill.id}>
      <div>
        <button type="button" className="library-learning-skill-link" onClick={() => setSelected(skill.id)}>{skill.title}</button>
        <p>{skill.description}</p>
        {skill.sourceIds && <Tag>{skill.sourceIds.length} 个目录提供依据</Tag>}
      </div>
      <Button size="small" disabled={!!busy} onClick={() => void run(skill.id, () =>
        researchApi("setLearnedSkillEnabled", {params:{id:skill.id},body:{expectedVersion:skill.version,enabled:!skill.enabled}}),
      )}>{skill.enabled ? "停用" : "启用"}</Button>
    </li>)}
  </ul>;
  const reviewedSkills = liveSkills.filter(skill=>skill.reviewedRevision);
  return (
    <section className="library-learning-pane" aria-labelledby="library-learning-title">
      <header>
        <div>
          <h2 id="library-learning-title">资料学习</h2>
          <p>授权资料后，本人助理和独立工作台可以按需使用适合当前任务的方法。</p>
        </div>
        {native && <Button type="primary" disabled={!!busy} loading={busy === "pick"} onClick={selectFolder}>选择文件夹</Button>}
      </header>
      {!native && <p className="library-learning-muted">可在 Windows 桌面端添加本地文件夹。</p>}
      {(error || remote.error || local.error) && <Alert type="error" showIcon message={error || remote.error || local.error}
        action={<Button size="small" onClick={() => void Promise.all([local.refresh(), remote.refresh()])}>重试读取</Button>} />}
      {!sources.size && !reviewedSkills.length && !remote.error && !local.error &&
        (remote.loading || local.loading
          ? <p role="status">正在读取学习来源…</p>
          : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无学习来源" />)}
      {[...sources.entries()].map(([id, source]) => {
        const device = source.local;
        const learned = source.remote;
        const activeSkills = liveSkills.filter(skill => skill.sourceId === id);
        const revoking = device?.status === "revoking";
        const partial = device?.files.filter(file => file.status === "excerpt").length ?? 0;
        const overdue = learned?.learningStatus === "pending" && Date.now() - Date.parse(learned.updatedAt) > 90_000;
        const retryable = learned && !revoking && (learned.failureReason !== null || overdue);
        return (
          <section className="library-learning-source" key={id} aria-label={device?.name || learned?.name}>
            <div className="library-learning-source-heading">
              <div>
                <h3>{device?.name || learned?.name}</h3>
                <Space size={[4, 4]} wrap>
                  {device && <Tag>{localLabels[device.status]}</Tag>}
                  {learned && !revoking && <Tag>{learningLabels[learned.learningStatus]}</Tag>}
                  {partial > 0 && !revoking && <Tag color="gold">{partial} 份仅同步部分文字</Tag>}
                </Space>
              </div>
              <Space wrap>
                {device && !revoking && <Button disabled={!!busy} onClick={() => void run(id, () => native!.refresh(id))}>刷新文件</Button>}
                {retryable &&
                  <Button disabled={!!busy} onClick={() => void run(id, () => researchApi("retryLearningSource", {
                    params: { id }, body: { expectedVersion: learned.version },
                  }))}>重试学习</Button>}
                {!revoking && <Button danger type="text" disabled={!!busy} onClick={() => revoke(id, learned?.version)}>撤回授权</Button>}
              </Space>
            </div>
            {device?.message && <p role="status">{device.message}</p>}
            {learned?.failureReason === "model_unavailable" && !revoking && <p role="status">后台无法使用当前个人模型。核对设置后可重试。</p>}
            {!!learned?.failedCount && !revoking && <p role="status">{learned.failedCount} 份资料的文字已同步，后台学习未通过模型调用或原文核验。可重试这些摘录。</p>}
            {overdue && !revoking && <p role="status">后台学习暂未更新进度。可重试当前版本的待处理摘录。</p>}
            {learned && !revoking && <p className="library-learning-muted">
              {learned.fileCount} 份已同步资料 · {learned.processedCount} 份已处理 · {learned.pendingCount} 份处理中
              {learned.failedCount > 0 && ` · ${learned.failedCount} 份处理失败`}
              {` · ${learned.skillCount} 个 Skill · ${new Date(learned.updatedAt).toLocaleString()}`}
            </p>}
            {learned?.learningStatus === "ready" && learned.processedCount > 0 && !learned.skillCount && !revoking &&
              <p className="library-learning-muted">已处理的资料暂未整理出可复用的方法。</p>}
            {device?.lastScan && <p className="library-learning-muted">最近扫描 {new Date(device.lastScan).toLocaleString()}</p>}
            {!device && <p className="library-learning-muted">此设备未授权该目录，来源设备连接状态未知。回到授权设备并登录后可查看读取状态和原件。</p>}
            {documentIndex && learned && !revoking && <LearningDocumentIndex source={learned} local={device} busy={!!busy} run={run} />}
            {!!device?.files.length && !revoking && <details>
              <summary>查看 {device.files.length} 份本机资料</summary>
              <ul className="library-learning-files">
                {device.files.map(file => <li key={file.id}>
                  <Button className="library-learning-file-link" type="link" size="small" disabled={!!busy} onClick={() =>
                    void run(file.id, () => native!.reveal(id, file.id))
                  }>{file.relativePath}</Button>
                  <span>{fileLabels[file.status]}{file.reason && ` · ${file.reason}`}</span>
                </li>)}
              </ul>
            </details>}
            {!!activeSkills.length && !revoking && listSkills(activeSkills)}
          </section>
        );
      })}
      {!!reviewedSkills.length && <section className="library-learning-source" aria-label="来自已采纳修订的方法">
        <h3>来自已采纳修订的方法</h3>
        {listSkills(reviewedSkills)}
      </section>}
      <Drawer title={selectedSkill?.title ?? "Skill 内容"} open={!!selectedSkill} onClose={() => setSelected(undefined)} width="min(560px, 100vw)">
        {detail.error && <Alert type="error" message={detail.error} />}
        {detail.loading && <p role="status">正在读取 Skill…</p>}
        {checkedSkill && (
          <article className="library-learning-detail">
            <Tag>个人方法</Tag>
            <Tag>版本 {checkedSkill.version}</Tag>
            <Tag>{checkedSkill.enabled ? "可自动选用" : "已停用"}</Tag>
            <LearnedSkillVersionControls key={checkedSkill.id} skill={checkedSkill} busy={!!busy} run={run} />
            <p>{checkedSkill.description}</p>
            <h3>适用情形</h3>
            <p>{checkedSkill.appliesWhen}</p>
            <h3>工作方法</h3>
            <ol>{checkedSkill.guidelines.map((line, index) => <li key={index}>{line}</li>)}</ol>
            {!!checkedSkill.examples.length && <>
              <h3>示例</h3>
              <ul>{checkedSkill.examples.map(({ input, output }, index) => <li key={index}><p>{input}</p><p>{output}</p></li>)}</ul>
            </>}
            {!!checkedSkill.references.length && <>
              <h3>资料要点</h3>
              <ul>{checkedSkill.references.map(({ title, text, sourceIndexes }, index) =>
                <li key={index}><strong>{title}</strong> <span>（来源 {sourceIndexes.map(source => source + 1).join("、")}）</span><p>{text}</p></li>,
              )}</ul>
            </>}
            <h3>来源</h3>
            <ol>{checkedSkill.sources.map((source, index) => {
              const sourceId = source.sourceId ?? checkedSkill.sourceId;
              const directory = sources.get(sourceId);
              const canReveal = local.data?.some(device => device.id === sourceId &&
                device.files.some(file => file.id === source.fileId));
              return <li key={index}>
                {directory && <span>{directory.local?.name ?? directory.remote?.name} · </span>}
                {canReveal ? <Button className="library-learning-file-link" type="link" size="small" disabled={!!busy} onClick={() =>
                  void run(source.fileId, () => native!.reveal(sourceId, source.fileId))
                }>{source.relativePath}</Button> : source.relativePath}
                {" · "}摘录位置 {source.start + 1}–{source.end}
              </li>;
            })}</ol>
          </article>
        )}
      </Drawer>
    </section>
  );
}

export function LibraryLearningPane() {
  const generation = useResearchStore(state => state.generation);
  return <LearningContent key={generation} generation={generation} />;
}
