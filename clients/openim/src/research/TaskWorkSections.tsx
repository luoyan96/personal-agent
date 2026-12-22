import type { ReactNode, RefObject } from "react";
import SafeMessageMarkdown from "./SafeMessageMarkdown";

export function Section({
  title,
  hint,
  hintTitle,
  open,
  onToggle,
  nodeRef,
  children,
  moduleId,
  focused,
  onFocus,
}: {
  title: string;
  hint?: string;
  hintTitle?: string;
  open: boolean;
  onToggle: () => void;
  nodeRef?: RefObject<HTMLElement>;
  children: ReactNode;
  moduleId?: string;
  focused?: boolean;
  onFocus?: () => void;
}) {
  return (
    <section className="task-work-section" data-module={moduleId} aria-label={title} ref={nodeRef}>
      <div className="task-work-module-header">
      <button
        type="button"
        className="task-work-section-head"
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="task-work-section-title">{title}</span>
        {hint && (
          <span className="task-work-section-hint" title={hintTitle}>
            {hint}
          </span>
        )}
        <span className="task-work-section-toggle" aria-hidden="true">
          {open ? "收起" : "展开"}
        </span>
      </button>
      {onFocus && <button className="team-task-focus-button" type="button" onClick={onFocus}>{focused ? "还原布局" : "放大"}</button>}
      </div>
      {open && <div className="task-work-section-body">{children}</div>}
    </section>
  );
}

/** Long prose hides the actual asks; split them into the few points people scan for. */
function keyPoints(text: string) {
  const points: string[] = [];
  for (const raw of text.replace(/\r/g, "").split(/\n+|(?<=[。；;])/)) {
    const line = raw
      .replace(/^[\s\-*+·]+/, "")
      .replace(/^\d+[.、)]\s*/, "")
      .replace(/[。；;]$/, "")
      .trim();
    if (!line) continue;
    // "做什么：先 A，再 B" reads better as two points than one long line.
    const at = line.indexOf("：");
    if (at >= 6 && line.length - at >= 8)
      points.push(line.slice(0, at).trim(), line.slice(at + 1).trim());
    else points.push(line);
  }
  return points;
}

const richText = /```|(^|\n)#{1,6}\s|(^|\n)\|/;

function Points({ text, checklist }: { text: string; checklist?: boolean }) {
  const points = keyPoints(text),
    shown = points.slice(0, 5);
  if (richText.test(text)) return <SafeMessageMarkdown text={text} />;
  return (
    <>
      <ul className={checklist ? "is-checklist" : undefined}>
        {shown.map((point, index) => (
          <li key={index}>
            {checklist && <span className="task-work-check" aria-hidden />}
            {point}
          </li>
        ))}
      </ul>
      {points.length > shown.length && (
        <details>
          <summary>还有 {points.length - shown.length} 条</summary>
          <ul>
            {points.slice(5).map((point, index) => (
              <li key={index}>{point}</li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

/** The first thing anyone needs: what this task is for and what counts as done. */
export function TaskBrief({
  goal,
  acceptance,
  accepted,
  team,
}: {
  goal: string;
  acceptance: string;
  accepted: boolean;
  team?: boolean;
}) {
  return (
    <section className="task-work-brief" aria-label="目标与验收">
      {team && <h3 className="team-task-module-title">交付要求</h3>}
      {goal.trim() && (
        <div className="task-work-goal">
          <h3>目标</h3>
          <Points text={goal} />
        </div>
      )}
      {acceptance.trim() && (
        <div className="task-work-acceptance">
          <h3>
            验收标准<span>逐条对照，全部满足才算完成</span>
          </h3>
          <Points text={acceptance} checklist={!accepted} />
        </div>
      )}
    </section>
  );
}
