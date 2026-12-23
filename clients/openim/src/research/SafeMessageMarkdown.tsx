import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import "./SafeMessageMarkdown.scss";

const safeLink = (href: string) => {
  try {
    const url = new URL(href);
    return ["https:", "http:"].includes(url.protocol) ? url.href : undefined;
  } catch { return undefined; }
};

// Base64url payloads from manager-issued and legacy bootstrap invitations.
const inviteCode = /RAP-(?:[A-Za-z0-9_-]{43}|[A-Za-z0-9_-]{32})(?![A-Za-z0-9-])/g;

/** A small Markdown renderer: React escapes all source text; HTML is never executed. */
function inline(text: string, depth = 0): ReactNode {
  if (depth > 3) return text;
  const token = /\\([\\`*_[\]{}()#+.!>|-])|`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|_([^_\n]+)_|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;
  // Hide invite underscores from the tokenizer while preserving source offsets.
  const markdown = text.replace(inviteCode, (code) => code.replace(/_/g, "A"));
  const nodes: ReactNode[] = [];
  let offset = 0;
  let match: RegExpExecArray | null;
  while ((match = token.exec(markdown))) {
    const image = !!match[7] && match.index > offset && text[match.index - 1] === "!";
    if (match.index > offset) nodes.push(text.slice(offset, image ? match.index - 1 : match.index));
    const key = match.index;
    const source = text.slice(key, token.lastIndex);
    if (match[1]) nodes.push(source.slice(1));
    else if (match[2]) nodes.push(<code key={key}>{source.slice(1, -1)}</code>);
    else if (match[3] || match[4]) nodes.push(<strong key={key}>{inline(source.slice(2, -2), depth + 1)}</strong>);
    else if (match[5] || match[6]) nodes.push(<em key={key}>{inline(source.slice(1, -1), depth + 1)}</em>);
    else {
      const label = source.slice(1, 1 + match[7].length);
      const href = safeLink(source.slice(label.length + 3, -1));
      // A leading ! is image syntax. Keep its description, without loading an image.
      nodes.push(href && !image ? <a key={key} href={href} target="_blank" rel="noopener noreferrer">{inline(label, depth + 1)}</a> : label);
    }
    offset = token.lastIndex;
  }
  if (offset < text.length) nodes.push(text.slice(offset));
  return nodes;
}
const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(cell => cell.trim());
const tableDivider = (line: string) => /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/.test(line.trim());
const listLine = (line: string) => line.match(/^\s{0,3}([-+*]|\d+[.)])\s+(.+)$/);
const special = (line: string) => /^\s{0,3}(#{1,6}\s|```|~~~|>\s?|([-+*]|\d+[.)])\s|([-*_])\3\3)/.test(line);

function blocks(text: string, startLine = 0) {
  const lines = text.split("\n"), result: ReactNode[] = [];
  let index = 0;
  let stableLine = 0, stableCount = 0;
  while (index < lines.length) {
    // A block with two complete following lines cannot be changed by a new
    // suffix. The second line is needed for table-header lookahead. A complete
    // blank line on its own also closes any block that stopped before it.
    if (index < lines.length - 2 || (index < lines.length - 1 && !lines[index].trim())) {
      stableLine = index;
      stableCount = result.length;
    }
    const line = lines[index], key = startLine + index;
    if (!line.trim()) { index++; continue; }
    const fence = line.match(/^\s{0,3}(```|~~~)([^\s]*)\s*$/);
    if (fence) {
      const content: string[] = []; index++;
      while (index < lines.length && !lines[index].trim().startsWith(fence[1])) content.push(lines[index++]);
      if (index < lines.length) index++;
      result.push(<pre key={key} aria-label={fence[2] ? `${fence[2]}代码` : "代码"}><code>{content.join("\n")}</code></pre>); continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+)$/);
    if (heading) { result.push(<div key={key} className={`message-heading message-heading-${Math.min(heading[1].length, 3)}`} role="heading" aria-level={heading[1].length}>{inline(heading[2].replace(/\s+#+\s*$/, ""))}</div>); index++; continue; }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { result.push(<hr key={key} />); index++; continue; }
    if (line.includes("|") && index + 1 < lines.length && tableDivider(lines[index + 1])) {
      const headers = cells(line); index += 2; const rows: string[][] = [];
      while (index < lines.length && lines[index].trim() && lines[index].includes("|")) rows.push(cells(lines[index++]));
      result.push(<div key={key} className="message-table"><table><thead><tr>{headers.map((header, col) => <th key={col}>{inline(header)}</th>)}</tr></thead><tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{headers.map((_, col) => <td key={col}>{inline(row[col] || "")}</td>)}</tr>)}</tbody></table></div>); continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      const content: string[] = [];
      while (index < lines.length && /^\s{0,3}>/.test(lines[index])) content.push(lines[index++].replace(/^\s{0,3}>\s?/, ""));
      result.push(<blockquote key={key}>{inline(content.join("\n"))}</blockquote>); continue;
    }
    const first = listLine(line);
    if (first) {
      const ordered = /^\d/.test(first[1]), items: ReactNode[] = [];
      while (index < lines.length) {
        const entry = listLine(lines[index]);
        if (!entry || /^\d/.test(entry[1]) !== ordered) break;
        items.push(<li key={index++}>{inline(entry[2])}</li>);
      }
      result.push(ordered ? <ol key={key} start={Number.parseInt(first[1], 10)}>{items}</ol> : <ul key={key}>{items}</ul>); continue;
    }
    const content = [line]; index++;
    while (index < lines.length && lines[index].trim() && !special(lines[index]) && !(lines[index].includes("|") && tableDivider(lines[index + 1] || ""))) content.push(lines[index++]);
    result.push(<p key={key}>{inline(content.join("\n"))}</p>);
  }
  return { nodes: result, stableLine, stableCount, stableLength: lines.slice(0, stableLine).join("\n").length + (stableLine ? 1 : 0) };
}

// A burst is exposed over a few frames, with a fixed deadline even if more
// deltas arrive before the preceding ones finish. Permission loss, a rewrite
// or a final reply always replaces the provisional display immediately.
const frameMs = 32;
const maxLagMs = 224;
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : undefined;

function useDisplayedText(text: string) {
  // A provider chunk may end in a UTF-16 high surrogate. Do not expose a
  // replacement glyph while waiting for its matching low surrogate.
  const target = text.replace(/[\uD800-\uDBFF]$/, "");
  const [displayed, setDisplayed] = useState("");
  const shown = useRef("");
  const beforeLast = useRef(0);
  const queued = useRef<{ target: string; start: number; ends: number[]; next: number }>({ target: "", start: 0, ends: [], next: 0 });
  const deadline = useRef(0);
  useLayoutEffect(() => {
    if (!segmenter || !target.startsWith(shown.current) || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      shown.current = target;
      beforeLast.current = segmenter?.segment(target).containing(target.length - 1)?.index ?? 0;
      queued.current = { target: "", start: 0, ends: [], next: 0 };
      deadline.current = 0;
      setDisplayed(target);
      return;
    }
    if (shown.current === target) { deadline.current = 0; return; }
    const previous = queued.current;
    const append = previous.ends.length > 0 && target.startsWith(previous.target);
    // Keep only pending boundaries and one previously displayed grapheme.
    // Segment again from the last queued grapheme because a new suffix may
    // extend it with a combining mark, regional indicator or ZWJ sequence.
    const first = Math.max(0, previous.next - 1);
    const start = append ? previous.ends[first - 1] ?? previous.start : beforeLast.current;
    const from = append ? previous.ends.at(-2) ?? previous.start : start;
    const retained = append ? previous.ends.slice(first, -1) : [];
    const ends = retained.concat(Array.from(segmenter.segment(target.slice(from)), part => from + part.index + part.segment.length));
    const plan = { target, start, ends, next: ends.findIndex(end => end > shown.current.length) };
    if (plan.next === -1) return;
    queued.current = plan;
    if (!deadline.current) deadline.current = performance.now() + maxLagMs;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const frames = Math.max(1, Math.ceil((deadline.current - performance.now()) / frameMs));
      plan.next += Math.ceil((ends.length - plan.next) / frames);
      beforeLast.current = ends[plan.next - 2] ?? start;
      shown.current = target.slice(0, ends[plan.next - 1]);
      setDisplayed(shown.current);
      if (plan.next < ends.length) timer = setTimeout(tick, frameMs);
      else deadline.current = 0;
    };
    tick();
    return () => clearTimeout(timer);
  }, [target]);
  return target.startsWith(displayed) ? displayed : target;
}

type MarkdownPrefix = { source: string; nodes: ReactNode[]; length: number; lines: number };

function StreamingMarkdown({ text, className }: { text: string; className: string }) {
  const displayed = useDisplayedText(text).replace(/\r\n?/g, "\n");
  const prefix = useRef<MarkdownPrefix>({ source: "", nodes: [], length: 0, lines: 0 });
  const content = useMemo(() => {
    let saved = prefix.current;
    // An abandoned concurrent render or a retraction simply invalidates the
    // append-only cache. Already settled blocks keep their original React keys.
    if (!displayed.startsWith(saved.source)) saved = { source: "", nodes: [], length: 0, lines: 0 };
    const tail = blocks(displayed.slice(saved.length), saved.lines);
    const stable = [...saved.nodes, ...tail.nodes.slice(0, tail.stableCount)];
    prefix.current = { source: displayed, nodes: stable, length: saved.length + tail.stableLength, lines: saved.lines + tail.stableLine };
    return [...stable, ...tail.nodes.slice(tail.stableCount)];
  }, [displayed]);
  return <div className={`safe-message-markdown ${className}`}>{content}</div>;
}

function SafeMessageMarkdown({ text, className = "", streaming = false }: { text: string; className?: string; streaming?: boolean }) {
  const content = useMemo(() => streaming ? null : blocks(text.replace(/\r\n?/g, "\n")).nodes, [text, streaming]);
  return streaming ? <StreamingMarkdown text={text} className={className} /> :
    <div className={`safe-message-markdown ${className}`}>{content}</div>;
}
export default memo(SafeMessageMarkdown);
