// SCR-31 목차 패널 (FR-EDT-13): 지금 노트의 제목을 계층으로 보여 주고, 누르면 그 제목으로 간다.
// 지금 보고 있는 제목을 표시하고, 글을 고치면 바로 갱신된다. 편집·읽기 모드 모두에서 쓴다.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EditorView } from "@codemirror/view";
import { useApp } from "../store";
import { currentItem, outlineItems, pairByLine, sameOutline, type OutlineItem } from "../lib/outline";
import { renderedHeadings } from "../lib/renderNote";
import { pinnedHeight, readHeadings, useOutlineHost, type OutlineHost } from "../lib/outlineHost";
import { useOutlinePrefs } from "../lib/outlinePrefs";
import { useRightPanel } from "../lib/rightPanel";
import { PanelFold } from "./PanelFold";

import { tx } from "../i18n";

/** Room left above a heading brought to the top. */
const GAP = 8;
/** One request at a time in the editor's measure cycle (a newer one replaces the one waiting). */
const MEASURE_KEY = {};

/** Read view's headings as written (line, level, `#` or not), worked out once per note text. */
type Heads = ReturnType<typeof renderedHeadings>;
let headsFor: { text: string; heads: Heads } | null = null;
function headsOf(text: string): Heads {
  if (headsFor?.text !== text) headsFor = { text, heads: renderedHeadings(text) };
  return headsFor.heads;
}

/** Read view: for each outline item, its heading element (or null). */
function readTargets(host: OutlineHost, items: OutlineItem[], text: string): (HTMLElement | null)[] {
  const els = readHeadings(host);
  // By the line each heading is written on (see pairByLine), never by text alone.
  const pairs = pairByLine(
    items,
    headsOf(text),
    els.map((e) => Number(e.tagName[1])),
    els.map((e) => e.textContent ?? ""),
  );
  return pairs.map((k) => (k >= 0 ? els[k] : null));
}

/** The item whose part of the note is at the top of the screen, or -1 above the first heading. */
function shownItem(host: OutlineHost, items: OutlineItem[], readMode: boolean, text: string): number {
  if (!items.length) return -1;
  const top = host.scroller.getBoundingClientRect().top + pinnedHeight(host) + GAP + 2;
  if (!readMode) {
    const v = host.view;
    if (!v.dom.isConnected) return -1;
    const block = v.lineBlockAtHeight(top - v.documentTop);
    return currentItem(items, v.state.doc.lineAt(Math.min(block.from, v.state.doc.length)).number);
  }
  const targets = readTargets(host, items, text);
  // Headings go down the page in order: the last one whose top has passed the line.
  let found = -1;
  for (let i = 0; i < targets.length; i++) {
    const el = targets[i];
    if (!el) continue;
    if (el.getBoundingClientRect().top <= top) found = i;
    else break;
  }
  return found;
}

/** Scrolls the note so the item's heading is just below what is pinned on top. */
function goTo(host: OutlineHost, items: OutlineItem[], i: number, readMode: boolean, text: string) {
  const item = items[i];
  if (!item) return;
  if (readMode) {
    const el = readTargets(host, items, text)[i];
    if (!el) return;
    const box = host.scroller.getBoundingClientRect();
    host.scroller.scrollTop += el.getBoundingClientRect().top - box.top - pinnedHeight(host) - GAP;
    return;
  }
  const v = host.view;
  if (item.line > v.state.doc.lines) return;
  const at = v.state.doc.line(item.line).from;
  // The cursor goes to the heading: a fold around it opens (a fold under it stays).
  v.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "start" }), userEvent: "select.outline" });
  v.focus();
  // Then, with the lines there drawn and measured, just below the pinned title and format bar.
  requestAnimationFrame(() =>
    v.requestMeasure({
      read: () => (at <= v.state.doc.length ? v.lineBlockAt(at).top + v.documentTop : null),
      write: (top) => {
        if (top === null) return;
        const want = host.scroller.getBoundingClientRect().top + pinnedHeight(host) + GAP;
        host.scroller.scrollTop += top - want;
      },
    }),
  );
}

export function OutlinePanel() {
  const open = useOutlinePrefs((s) => s.open);
  const openPath = useApp((s) => s.openPath);
  const docText = useApp((s) => s.docText);
  const readMode = useApp((s) => s.readMode);
  const host = useOutlineHost((s) => s.host);
  const live = open && !!host && host.path === openPath && docText !== null;

  // Same headings as before (typing in the body): the same array, so nothing is drawn again.
  const last = useRef<OutlineItem[]>([]);
  const items = useMemo(() => {
    if (!live || docText === null) return (last.current = []);
    const next = outlineItems(docText);
    if (sameOutline(next, last.current)) return last.current;
    return (last.current = next);
  }, [docText, live]);

  // The text the outline was made from (the read view shows it): read when the view is looked at.
  const textRef = useRef("");
  textRef.current = docText ?? "";

  const [cur, setCur] = useState(-1);
  useEffect(() => {
    if (!live || !host) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      setCur(shownItem(host, items, readMode, textRef.current));
    };
    const later = () => {
      // In edit mode, read where the note is in the editor's own measure cycle, with the layout it
      // has just made: a frame of our own would lay the page out a second time while scrolling.
      if (!readMode) host.view.requestMeasure({ key: MEASURE_KEY, read: () => shownItem(host, items, false, ""), write: (i) => setCur(i) });
      else if (!frame) frame = requestAnimationFrame(update);
    };
    later();
    // Read mode draws its view a moment after switching.
    const settle = window.setTimeout(later, 120);
    host.scroller.addEventListener("scroll", later, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settle);
      host.scroller.removeEventListener("scroll", later);
    };
  }, [host, items, readMode, live]);

  // Keep the shown heading in sight inside the list (only the list scrolls, not the panel).
  // Behind another tab or folded, the list has no size: looked at again when it is back.
  const shown = useRightPanel((s) => s.tab === "info" && !s.folded.includes("outline"));
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const ul = list.current;
    const li = cur >= 0 ? (ul?.children[cur] as HTMLElement | undefined) : undefined;
    if (!ul || !li) return;
    if (li.offsetTop < ul.scrollTop) ul.scrollTop = li.offsetTop;
    else if (li.offsetTop + li.offsetHeight > ul.scrollTop + ul.clientHeight) ul.scrollTop = li.offsetTop + li.offsetHeight - ul.clientHeight;
  }, [cur, items, shown]);

  // A row is drawn again only when its own text or mark changes (1,000 headings stay cheap).
  const state = useRef({ host, items, readMode });
  state.current = { host, items, readMode };
  const go = useCallback((i: number) => {
    const { host, items, readMode } = state.current;
    if (host) goTo(host, items, i, readMode, textRef.current);
  }, []);

  if (!live || !host) return null;
  return (
    <PanelFold id="outline" title={tx("목차")} count={items.length} className="outline-panel">
      {items.length === 0 ? (
        <p className="muted small pad">{tx("이 노트에는 제목(#)이 없습니다.")}</p>
      ) : (
        <ul className="outline-list" ref={list}>
          {items.map((it, i) => (
            <Row key={i} index={i} label={it.label} level={it.level} depth={it.depth} on={i === cur} go={go} />
          ))}
        </ul>
      )}
    </PanelFold>
  );
}

const Row = memo(function Row({ index, label, level, depth, on, go }: { index: number; label: string; level: number; depth: number; on: boolean; go: (i: number) => void }) {
  return (
    <li>
      <button
        className={`outline-item lv${level}${on ? " on" : ""}`}
        style={{ paddingLeft: 8 + Math.min(depth, 5) * 12 }}
        title={label}
        aria-current={on ? "location" : undefined}
        onClick={() => go(index)}
      >
        {label}
      </button>
    </li>
  );
});
