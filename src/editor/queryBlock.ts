// SCR-04, FR-PRP-07: a top-level ```query block shows as its condition table. When the cursor is
// inside the block its text is shown for editing (same pattern as sheetBlock and frontmatterFold).
// The table itself never writes to the note; only the builder's [고치기] replaces the block body.
import { type ChangeSet, EditorSelection, EditorState, type Extension, type Range, StateField, type TransactionSpec } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { mountQueryBlock, type MountedQuery, type QueryBlockProps, type QueryEditSession } from "../components/QueryBlock";
import { QUERY_STARTER } from "../lib/queryBlock";
import { insertBlock } from "./format";

export type QueryBlockRange = { from: number; to: number; bodyFrom: number; bodyTo: number };

/** Top-level (not in a list or quote) ```query fences with a closing fence. An empty body lists every note. */
export function findQueryBlocks(state: EditorState): QueryBlockRange[] {
  const out: QueryBlockRange[] = [];
  for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== "FencedCode") continue;
    const open = node.firstChild;
    const close = node.lastChild;
    const info = node.getChild("CodeInfo");
    if (!open || !close || open === close || open.name !== "CodeMark" || close.name !== "CodeMark") continue;
    if (state.sliceDoc(open.from, open.to) !== "```" || !info || state.sliceDoc(info.from, info.to) !== "query") continue;
    const openLine = state.doc.lineAt(open.from);
    const closeLine = state.doc.lineAt(close.from);
    if (closeLine.number <= openLine.number) continue;
    const bodyFrom = openLine.to + 1;
    const bodyTo = Math.max(bodyFrom, closeLine.from - 1);
    out.push({ from: openLine.from, to: closeLine.to, bodyFrom, bodyTo });
  }
  return out;
}

/** The change writing `body` into the block, or null when it already holds it. */
export function queryEdit(state: EditorState, block: QueryBlockRange, body: string) {
  const old = state.sliceDoc(block.bodyFrom, block.bodyTo);
  if (old === body) return null;
  // "```query\n```": no body line yet, so the new one needs its own line break.
  const closeLine = state.doc.lineAt(block.to);
  const insert = block.bodyFrom === closeLine.from ? body + "\n" : body;
  return { changes: { from: block.bodyFrom, to: block.bodyTo, insert }, userEvent: "input.query" };
}

/** Set by the format bar: the next table drawn opens its builder (the block just put in). */
let freshAt: number | null = null;

/** Puts in a starter block, leaves the cursor below it (so it shows as its table) and opens the builder on it. */
export function insertQueryBlock(state: EditorState): TransactionSpec {
  const spec = insertBlock(state, QUERY_STARTER, QUERY_STARTER.length + 1);
  const sel = spec.selection;
  const head = sel instanceof EditorSelection ? sel.main.head : sel?.anchor;
  if (head !== undefined) {
    const at = head - 1 - QUERY_STARTER.length;
    freshAt = at;
    // Not drawn by then (the editor went away): don't open on some later block.
    setTimeout(() => freshAt === at && (freshAt = null), 2000);
  }
  return spec;
}

/**
 * A builder opened on one block: that block's range, moved along with text put in or taken out
 * around it. Any change inside the block, or one taking it out or replacing it, ends the session
 * (`dead`): the builder's conditions are then from a text that isn't there any more, and they must
 * not land on another block that happens to hold the same text.
 */
interface Session {
  from: number;
  to: number;
  body: string;
  dead: boolean;
}

const sessions = new WeakMap<EditorView, Set<Session>>();

/** Moves the open sessions along with a change, ending those whose block it touched. */
export function mapSession(s: Session, changes: ChangeSet) {
  if (s.dead) return;
  changes.iterChangedRanges((fromA, toA) => {
    // Text put in right before or after the block only moves it; anything else touching it ends it.
    if (fromA === toA ? fromA > s.from && fromA < s.to : fromA < s.to && toA > s.from) s.dead = true;
  });
  if (s.dead) return;
  s.from = changes.mapPos(s.from, 1);
  s.to = changes.mapPos(s.to, -1);
}

const followSessions = EditorView.updateListener.of((u) => {
  if (!u.docChanged) return;
  sessions.get(u.view)?.forEach((s) => mapSession(s, u.changes));
});

function openSession(view: EditorView, b: QueryBlockRange | null): QueryEditSession | null {
  if (!b) return null;
  const s: Session = { from: b.from, to: b.to, body: view.state.sliceDoc(b.bodyFrom, b.bodyTo), dead: false };
  let set = sessions.get(view);
  if (!set) sessions.set(view, (set = new Set()));
  set.add(s);
  const close = () => sessions.get(view)?.delete(s);
  return {
    commit(body) {
      close();
      if (s.dead) return false;
      // Still the block it opened on, at the place it moved to, holding what it opened with.
      const cur = findQueryBlocks(view.state).find((x) => x.from === s.from && x.to === s.to);
      if (!cur || view.state.sliceDoc(cur.bodyFrom, cur.bodyTo) !== s.body) return false;
      const spec = queryEdit(view.state, cur, body);
      if (spec) view.dispatch(spec);
      return true;
    },
    cancel: close,
  };
}

class QueryWidget extends WidgetType {
  constructor(
    readonly body: string,
    readonly from: number,
  ) {
    super();
  }
  // Position isn't compared: typing above the block must not redraw the table.
  eq(o: QueryWidget) {
    return o.body === this.body;
  }
  private props(view: EditorView, dom: HTMLElement, fresh = false): QueryBlockProps {
    const block = () => {
      let at = this.from;
      try {
        at = view.posAtDOM(dom);
      } catch {
        // Not drawn yet (a block just put in): where it was built.
      }
      return findQueryBlocks(view.state).find((b) => b.from === at) ?? null;
    };
    const editable = !view.state.facet(EditorState.readOnly);
    return {
      source: this.body,
      startEditing: fresh,
      inEditor: true,
      beginEdit: editable ? () => openSession(view, block()) : undefined,
      onRaw: () => {
        const b = block();
        if (!b) return;
        view.dispatch({ selection: { anchor: b.bodyFrom }, scrollIntoView: true });
        view.focus();
      },
    };
  }
  toDOM(view: EditorView) {
    const dom = document.createElement("div");
    dom.className = "cm-query";
    const fresh = freshAt !== null && freshAt === this.from;
    if (fresh) freshAt = null;
    mounted.set(dom, mountQueryBlock(dom, this.props(view, dom, fresh)));
    return dom;
  }
  updateDOM(dom: HTMLElement, view: EditorView) {
    const m = mounted.get(dom);
    if (!m) return false;
    m.update(this.props(view, dom));
    return true;
  }
  destroy(dom: HTMLElement) {
    mounted.get(dom)?.unmount();
    mounted.delete(dom);
  }
  get estimatedHeight() {
    return 160;
  }
  // Clicks in the table (links, buttons) belong to it, not the editor.
  ignoreEvent() {
    return true;
  }
}

const mounted = new WeakMap<HTMLElement, MountedQuery>();

function build(state: EditorState): DecorationSet {
  const out: Range<Decoration>[] = [];
  const sel = state.selection.main;
  for (const b of findQueryBlocks(state)) {
    if (sel.from <= b.to && sel.to >= b.from) {
      for (let pos = b.from; pos <= b.to; ) {
        const line = state.doc.lineAt(pos);
        out.push(Decoration.line({ class: "cm-query-raw" }).range(line.from));
        pos = line.to + 1;
      }
    } else {
      const widget = new QueryWidget(state.sliceDoc(b.bodyFrom, b.bodyTo), b.from);
      out.push(Decoration.replace({ widget, block: true }).range(b.from, b.to));
    }
  }
  return Decoration.set(out);
}

const queries = StateField.define<DecorationSet>({
  create: (state) => build(state),
  update(old, tr) {
    if (!tr.docChanged && !tr.selection && syntaxTree(tr.startState) === syntaxTree(tr.state)) return old;
    return build(tr.state);
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const queryBlock: Extension = [queries, followSessions];
