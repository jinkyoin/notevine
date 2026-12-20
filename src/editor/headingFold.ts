// SCR-04 제목 접기 (FR-EDT-14): 제목 왼쪽 여백의 표시를 누르면 다음 같은 수준 이상 제목 전까지 접는다.
// 접은 상태는 노트 파일에 쓰지 않는다. 앱이 켜져 있는 동안만 노트별로 기억한다(탭을 오가도 유지).
// 접기 자체는 @codemirror/language의 foldState를 쓴다: 글을 고치면 범위가 따라가고, 커서가
// 접힌 곳에 들어가면(검색·링크·목차 이동) 그 접기가 저절로 풀린다.
import { type EditorState, type Extension, RangeSet, RangeSetBuilder, type StateEffect, StateField } from "@codemirror/state";
import { EditorView, GutterMarker, gutter, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { codeFolding, foldEffect, foldedRanges, syntaxTree, unfoldEffect } from "@codemirror/language";
import { frontmatterEnd } from "./livePreview";
import { allSections, headingLevel, sectionEnd } from "../lib/outline";
import { tx } from "../i18n";

/** The properties block is looked for only this far in (frontmatterEnd); typing further down can't change it. */
const HEAD = 65536;
/** Only a note starting with `---` (a byte order mark before it is allowed, as in splitFrontmatter) has properties. */
const findBodyStart = (state: EditorState) => (/^\uFEFF?---/.test(state.doc.sliceString(0, 4)) ? frontmatterEnd(state) : 0);
/** Where the properties block ends (0 without one), kept between keystrokes. */
const bodyStartField = StateField.define<number>({
  create: findBodyStart,
  update(value, tr) {
    if (!tr.docChanged) return value;
    let near = false;
    tr.changes.iterChangedRanges((fromA) => {
      if (fromA < HEAD) near = true;
    });
    return near ? findBodyStart(tr.state) : tr.changes.mapPos(value);
  },
});
const bodyStart = (state: EditorState) => state.field(bodyStartField, false) ?? findBodyStart(state);

/** Whether the syntax tree puts this position inside a code block (false where it isn't parsed yet). */
function inCode(state: EditorState, pos: number): boolean {
  const tree = syntaxTree(state);
  if (tree.length < pos) return false;
  for (let n: { name: string; parent: unknown } | null = tree.resolveInner(pos, 1); n; n = n.parent as typeof n) {
    if (/^(FencedCode|CodeBlock|HTMLBlock|CommentBlock)$/.test(n.name)) return true;
  }
  return false;
}

/** Level (1–6) of the heading on line `n` (1-based), or 0 when it is not a heading. */
export function headingOn(state: EditorState, n: number): number {
  if (n < 1 || n > state.doc.lines) return 0;
  const line = state.doc.line(n);
  const level = headingLevel(line.text);
  if (!level || line.from < bodyStart(state) || inCode(state, line.from)) return 0;
  return level;
}

/** The range folding the heading on line `n` hides, or null (not a heading, or nothing under it). */
export function headingFoldRange(state: EditorState, n: number): { from: number; to: number } | null {
  const level = headingOn(state, n);
  if (!level) return null;
  const doc = state.doc;
  const end = sectionEnd((k) => doc.line(k).text, doc.lines, n, level);
  if (end <= n) return null;
  return { from: doc.line(n).to, to: doc.line(end).to };
}

/** The fold starting at `pos`, if any. */
function foldAt(state: EditorState, pos: number): { from: number; to: number } | null {
  let found: { from: number; to: number } | null = null;
  foldedRanges(state).between(pos, pos, (from, to) => {
    if (from === pos) found = { from, to };
  });
  return found;
}

/** Folds `ranges`; a cursor that would be hidden goes to the end of the heading line hiding it. */
function foldEffects(state: EditorState, ranges: { from: number; to: number }[]) {
  const effects: StateEffect<unknown>[] = ranges.filter((r) => !foldAt(state, r.from)).map((r) => foldEffect.of(r));
  const head = state.selection.main.head;
  // The outermost range around the cursor.
  const around = ranges.filter((r) => head > r.from && head <= r.to).sort((a, b) => a.from - b.from)[0];
  return { effects, selection: around ? { anchor: around.from } : undefined };
}

/** Folds or unfolds the heading on line `n`. True when it was a foldable heading. */
export function toggleHeadingLine(view: EditorView, n: number): boolean {
  const range = headingFoldRange(view.state, n);
  if (!range) return false;
  const folded = foldAt(view.state, range.from);
  if (folded) view.dispatch({ effects: unfoldEffect.of(folded) });
  else view.dispatch(foldEffects(view.state, [range]));
  return true;
}

/** Every heading section of the note, as fold ranges (nested ones included). */
function sectionRanges(state: EditorState) {
  const doc = state.doc;
  const first = doc.lineAt(bodyStart(state)).number;
  return allSections(doc.iterLines(), first).map((s) => ({ from: doc.line(s.line).to, to: doc.line(s.end).to, line: s.line }));
}

/** Folds every heading (nested ones too, so unfolding one shows its sub-headings folded). */
export function foldAllHeadings(view: EditorView): boolean {
  const ranges = sectionRanges(view.state);
  if (!ranges.length) return false;
  view.dispatch(foldEffects(view.state, ranges));
  return true;
}

/** Unfolds everything folded. */
export function unfoldAllHeadings(view: EditorView): boolean {
  const effects: StateEffect<unknown>[] = [];
  foldedRanges(view.state).between(0, view.state.doc.length, (from, to) => {
    effects.push(unfoldEffect.of({ from, to }));
  });
  if (effects.length) view.dispatch({ effects });
  return effects.length > 0;
}

/** Folds or unfolds the section the cursor is in (its nearest heading). */
export function toggleCurrentHeading(view: EditorView): boolean {
  const state = view.state;
  const at = state.doc.lineAt(state.selection.main.head).number;
  const inner = sectionRanges(state)
    .filter((s) => s.line <= at && state.doc.lineAt(s.to).number >= at)
    .sort((a, b) => b.line - a.line)[0];
  return inner ? toggleHeadingLine(view, inner.line) : false;
}

// ---------- the margin marks ----------

const SVG = "http://www.w3.org/2000/svg";

class FoldMark extends GutterMarker {
  constructor(
    readonly level: number,
    readonly folded: boolean,
  ) {
    super();
  }
  eq(o: FoldMark) {
    return o.level === this.level && o.folded === this.folded;
  }
  toDOM() {
    // Sized like the heading's first line, so the mark sits beside its text.
    const el = document.createElement("div");
    el.className = `cm-hf-mark cm-hf-h${this.level}${this.folded ? " folded" : ""}`;
    el.title = this.folded ? tx("펴기") : tx("접기");
    const box = document.createElement("div");
    box.className = "cm-hf-box";
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", "0 0 10 10");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", this.folded ? "M3.5 2 L7 5 L3.5 8" : "M2 3.5 L5 7 L8 3.5");
    svg.append(path);
    box.append(svg);
    el.append(box);
    return el;
  }
}

const marks = Array.from({ length: 7 }, (_, l) => [new FoldMark(l, false), new FoldMark(l, true)]);

/** Marks beside the visible headings that have something under them. */
function buildMarks(view: EditorView): RangeSet<GutterMarker> {
  const { state } = view;
  const doc = state.doc;
  const start = bodyStart(state);
  const b = new RangeSetBuilder<GutterMarker>();
  let last = -1;
  const tree = syntaxTree(state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter: (node) => {
        // Headings that count are blocks of the note itself: nothing inside other blocks is visited.
        if (node.name === "Document") return true;
        if (!/^ATXHeading\d$/.test(node.name)) return false;
        const line = doc.lineAt(node.from);
        const level = headingLevel(line.text);
        if (line.from <= last || line.from < start || !level) return false;
        const folded = !!foldAt(state, line.to);
        if (!folded) {
          // Something under it: the next line is not a heading of the same or a higher level.
          if (line.number >= doc.lines) return false;
          const next = headingLevel(doc.line(line.number + 1).text);
          if (next && next <= level) return false;
        }
        b.add(line.from, line.from, marks[level][folded ? 1 : 0]);
        last = line.from;
        return false;
      },
    });
  }
  return b.finish();
}

const marksPlugin = ViewPlugin.fromClass(
  class {
    marks: RangeSet<GutterMarker>;
    constructor(view: EditorView) {
      this.marks = buildMarks(view);
    }
    update(u: ViewUpdate) {
      const foldsChanged = foldedRanges(u.startState) !== foldedRanges(u.state);
      if (u.docChanged || u.viewportChanged || foldsChanged || syntaxTree(u.startState) !== syntaxTree(u.state)) this.marks = buildMarks(u.view);
      // A fold whose heading mark was deleted is no longer a heading's fold: show its text again.
      if (u.docChanged) {
        const stale: { from: number; to: number }[] = [];
        foldedRanges(u.state).between(0, u.state.doc.length, (from, to) => {
          if (!headingLevel(u.state.doc.lineAt(from).text)) stale.push({ from, to });
        });
        const view = u.view;
        if (stale.length)
          queueMicrotask(() => {
            const left = stale.filter((r) => foldAt(view.state, r.from));
            if (left.length && view.dom.isConnected) view.dispatch({ effects: left.map((r) => unfoldEffect.of(r)) });
          });
      }
    }
  },
);

// ---------- remembering folds while the app runs ----------

/** Folded headings of notes shown before: line and its text, to fold again when the note comes back. */
const remembered = new Map<string, { line: number; text: string }[]>();

const memoryPlugin = (key: () => string) =>
  ViewPlugin.fromClass(
    class {
      gone = false;
      constructor(readonly view: EditorView) {
        const saved = remembered.get(key());
        // After the editor has put the cursor where it was (same task, right after creation).
        if (saved?.length) queueMicrotask(() => !this.gone && this.restore(saved));
      }
      restore(saved: { line: number; text: string }[]) {
        const { state } = this.view;
        const head = state.selection.main.head;
        const ranges = saved.flatMap(({ line, text }) => {
          if (line > state.doc.lines || state.doc.line(line).text !== text) return [];
          const r = headingFoldRange(state, line);
          // Never hide the cursor.
          return r && !(head > r.from && head <= r.to) ? [r] : [];
        });
        if (ranges.length) this.view.dispatch({ effects: ranges.map((r) => foldEffect.of(r)) });
      }
      destroy() {
        this.gone = true;
        const { state } = this.view;
        const folds: { line: number; text: string }[] = [];
        foldedRanges(state).between(0, state.doc.length, (from) => {
          const line = state.doc.lineAt(from);
          folds.push({ line: line.number, text: line.text });
        });
        if (folds.length) remembered.set(key(), folds);
        else remembered.delete(key());
      }
    },
  );

/** Forgets every remembered fold (tests). */
export function forgetHeadingFolds() {
  remembered.clear();
}

/**
 * Heading folding for the note editor. `memoryKey`: the note's key, to keep its folds while
 * other notes are shown (app memory only, never the file).
 */
export function headingFold(opts: { memoryKey?: () => string } = {}): Extension {
  return [
    bodyStartField,
    codeFolding({
      placeholderDOM: (_view, onclick) => {
        const el = document.createElement("span");
        el.className = "cm-hf-more";
        el.textContent = "⋯";
        el.title = tx("접힌 내용 펴기");
        el.setAttribute("aria-label", tx("접힌 내용 펴기"));
        el.onclick = onclick;
        // Keep CodeMirror from putting the cursor here first.
        el.onmousedown = (e) => e.preventDefault();
        return el;
      },
    }),
    marksPlugin,
    gutter({
      class: "cm-hf-gutter",
      markers: (v) => v.plugin(marksPlugin)?.marks ?? RangeSet.empty,
      initialSpacer: () => marks[1][0],
      domEventHandlers: {
        mousedown: (view, block, event) => {
          if ((event as MouseEvent).button !== 0) return false;
          event.preventDefault();
          return toggleHeadingLine(view, view.state.doc.lineAt(block.from).number);
        },
      },
    }),
    EditorView.editorAttributes.of({ class: "cm-hf-on" }),
    ...(opts.memoryKey ? [memoryPlugin(opts.memoryKey)] : []),
    EditorView.baseTheme({
      // The marks live in the editor's left padding: the text stays where it was.
      "&.cm-hf-on": { marginLeft: "-20px" },
      ".cm-hf-gutter": { width: "20px" },
      ".cm-gutters": { background: "transparent", border: "none", color: "var(--muted)" },
      ".cm-hf-gutter .cm-gutterElement": { padding: "0", cursor: "pointer" },
      ".cm-hf-mark": { lineHeight: "1.4", opacity: "0", transition: "opacity 0.12s" },
      "&:hover .cm-hf-mark, .cm-hf-mark.folded": { opacity: "0.55" },
      ".cm-hf-mark:hover": { opacity: "1 !important", color: "var(--text)" },
      ".cm-hf-h1": { fontSize: "1.7em", paddingTop: "0.4em" },
      ".cm-hf-h2": { fontSize: "1.4em", paddingTop: "0.35em" },
      ".cm-hf-h3": { fontSize: "1.2em", paddingTop: "0.3em" },
      ".cm-hf-h4, .cm-hf-h5, .cm-hf-h6, .cm-hf-h0": { fontSize: "1.05em" },
      ".cm-hf-box": { height: "1.4em", display: "flex", alignItems: "center", justifyContent: "center" },
      ".cm-hf-box svg": { width: "10px", height: "10px", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round" },
      ".cm-hf-more": {
        display: "inline-block",
        margin: "0 6px",
        padding: "0 6px",
        lineHeight: "1.3",
        fontSize: "0.8em",
        verticalAlign: "middle",
        color: "var(--muted)",
        background: "var(--bg-hover)",
        border: "1px solid var(--border)",
        borderRadius: "4px",
        cursor: "pointer",
        fontWeight: "normal",
      },
      ".cm-hf-more:hover": { color: "var(--text)" },
      // CodeMirror's own placeholder look (light grey box) is replaced by the one above.
      ".cm-foldPlaceholder": { background: "transparent", border: "none" },
    }),
  ];
}
