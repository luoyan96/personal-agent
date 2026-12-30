import { Alert, Button, Input } from "antd";
import { useState } from "react";
import { Link } from "react-router-dom";
import { researchApi } from "./api";
import { useResearchRead } from "./useResearchRead";
import "./project-insights.scss";

export function ResearchGroupDirectory({ labId }: { labId: string }) {
  const [search, setSearch] = useState("");
  const [paging, setPaging] = useState<{ search: string; pages: Array<string | undefined> }>();
  const query = search.trim();
  const pages = paging?.search === query ? paging.pages : [undefined];
  const cursor = pages.at(-1);
  const read = useResearchRead(signal => researchApi("publicLabDirectory", {
    params: { id: labId }, query: { search: query, cursor, limit: 40 }, signal,
  }), `public-lab-directory:${labId}:${query}:${cursor}`, true, { poll: false });
  const nextCursor = read.data?.nextCursor;
  return <div className="social-workspace desktop-contacts-content">
    <section className="research-group-directory" aria-label="课题组通讯录">
      <div className="workspace-heading">
        <h1>课题组通讯录</h1>
        <Link to="/contact">返回联系人</Link>
      </div>
      <div className="workspace-toolbar workspace-contact-toolbar">
        <Input value={search} onChange={event => setSearch(event.target.value)}
          allowClear maxLength={200} aria-label="搜索课题组成员" placeholder="搜索姓名或公开专长" />
      </div>
      <div className="workspace-list-scroll">
        {read.error && <Alert type="error" message={read.error} action={<Button onClick={() => {
          if (cursor) setPaging(undefined);
          else void read.refresh();
        }}>重新读取</Button>} />}
        {read.loading && <p role="status">正在读取课题组成员…</p>}
        {read.data && !read.data.data.length && <p role="status">没有匹配的课题组成员。</p>}
        {read.data && <ul className="research-group-members">
          {read.data.data.map(member => <li key={member.id}>
            <strong>{member.displayName}</strong>
            {member.capabilityDescription && <p>{member.capabilityDescription}</p>}
          </li>)}
        </ul>}
        {(pages.length > 1 || nextCursor) && <div className="workspace-pages">
          <Button disabled={pages.length === 1} onClick={() => setPaging({ search: query, pages: pages.slice(0, -1) })}>上一页</Button>
          <Button disabled={!nextCursor} onClick={() => { if (nextCursor) setPaging({ search: query, pages: [...pages, nextCursor] }); }}>下一页</Button>
        </div>}
      </div>
    </section>
  </div>;
}
