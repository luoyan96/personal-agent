import { Alert, Button, Form, Input, Modal, Space } from "antd";
import { useState } from "react";
import type { LearnedSkill } from "@research-agent-platform/contracts";
import { researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";

type Edit = { title:string; description:string; appliesWhen:string; instructions:string };

export function LearnedSkillVersionControls({ skill, busy, run }: {
  skill:LearnedSkill; busy:boolean; run:(id:string, action:()=>Promise<unknown>)=>Promise<void>;
}) {
  const [history, setHistory] = useState(false);
  const [editing, setEditing] = useState(false);
  const [form] = Form.useForm<Edit>();
  const revisions = useResearchRead(signal => researchApi("learnedSkillRevisions", {params:{id:skill.id},signal}).then(result=>result.data),
    `library-learning:revisions:${skill.id}:${skill.version}`,history,{poll:false});
  const older = revisions.data?.filter(revision=>revision.version!==skill.version) ?? [];
  const openCorrection = () => {
    form.setFieldsValue({ title:skill.title,description:skill.description,appliesWhen:skill.appliesWhen,instructions:skill.guidelines.join("\n") });
    setEditing(true);
  };
  const save = (values:Edit) => void run(skill.id, async () => {
    const {instructions, ...labels} = values;
    await researchApi("correctLearnedSkill", {params:{id:skill.id},body:{expectedVersion:skill.version,correction:{
      ...labels,guidelines:instructions.split(/\r?\n/u).map(line=>line.trim()).filter(Boolean),
    }}});
    setEditing(false);
  });
  return <>
    <Space wrap>
      {!skill.reviewedRevision && <Button size="small" disabled={busy} onClick={openCorrection}>纠正方法</Button>}
      <Button size="small" onClick={()=>setHistory(open=>!open)} aria-expanded={history}>版本记录</Button>
    </Space>
    {history && <section aria-label="版本记录">
      {revisions.error && <Alert type="error" message={revisions.error} />}
      {revisions.loading && <p role="status">正在读取有效版本…</p>}
      {revisions.data && !older.length && <p>暂无仍可恢复的旧版本。</p>}
      {!!older.length && <ul className="library-learning-skills">
        {older.map(version=><li key={version.version}>
          <span>版本 {version.version} · {new Date(version.updatedAt).toLocaleString()}{version.corrected && " · 已人工纠正"}</span>
          <Button size="small" disabled={busy} onClick={()=>void run(skill.id,()=>researchApi("restoreLearnedSkill", {
            params:{id:skill.id},body:{expectedVersion:skill.version,revision:version.version},
          }))}>恢复此版本</Button>
        </li>)}
      </ul>}
    </section>}
    <Modal title="纠正学习方法" open={editing} okText="保存新版本" cancelText="取消" confirmLoading={busy}
      onOk={()=>form.submit()} onCancel={()=>setEditing(false)}>
      <Form form={form} layout="vertical" onFinish={save}>
        <Form.Item name="title" label="名称" rules={[{ required:true,whitespace:true,max:100 }]}><Input maxLength={100} /></Form.Item>
        <Form.Item name="description" label="简介" rules={[{ required:true,whitespace:true,max:300 }]}><Input.TextArea maxLength={300} /></Form.Item>
        <Form.Item name="appliesWhen" label="适用情形" rules={[{ required:true,whitespace:true,max:300 }]}><Input.TextArea maxLength={300} /></Form.Item>
        <Form.Item name="instructions" label="工作方法" extra="每行一条，最多 16 条。" rules={[{ required:true,whitespace:true },{
          validator:(_, value:string|undefined) => {
            const lines = (value ?? "").split(/\r?\n/u).map(line=>line.trim()).filter(Boolean);
            return lines.length<=16 && lines.every(line=>line.length<=450) ? Promise.resolve() : Promise.reject(new Error("最多 16 条，每条最多 450 个字符。"));
          },
        }]}><Input.TextArea rows={6} maxLength={7216} /></Form.Item>
      </Form>
    </Modal>
  </>;
}
