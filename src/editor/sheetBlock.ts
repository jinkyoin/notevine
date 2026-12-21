// SCR-04, FR-EDT-12: a top-level ```sheet block shows as an editable grid with a computed total row.
// When the cursor is inside the block the raw text is shown for editing (same pattern as frontmatterFold).
// Cells write to the note only when a cell is left (blur, Enter, Tab) and its content actually changed;
// while typing (and never during IME composition) only the grid's own results and totals update.
// A cell's text wraps at its column's width and Shift+Enter breaks a line in it, stored as `<br>` (cellField.ts).
import { type EditorState, type Extension, Facet, type Range, StateField, type Transaction, type TransactionSpec } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { displayCell, formatNumber, parseSheet, serializeSheet, totalsOf, type Total } from "../lib/sheet";
import { columnLetters, deleteColumnRefs, evaluateSheet, shiftFormulaRows, type Evaluated } from "../lib/sheetFormula";
import { cellText, deleteRow, mergeCells, mergeEnd, mergeQuestion, mergeRange, mergeTops, unmergeCells } from "../lib/sheetMerge";
import { pinSheet, placePinned, placeTall, revealCell, type SheetSpot } from "../lib/sheetBox";
import { tx } from "../i18n";
import { breaksToLines, trimBreaks } from "../lib/cellBreak";
import { columnWidth, fieldText, gridFont, keepTop, makeField, onEdgeLine, sameFont, setField, syncSizer } from "./cellField";
import { refitGrids } from "./gridFit";

export type SheetBlockRange = { from: number; to: number; bodyFrom: number; bodyTo: number };

/** Top-level (not in a list or quote) ```sheet fences with a closing fence and some text. */
export function findSheetBlocks(state: EditorState): SheetBlockRange[] {
  const out: SheetBlockRange[] = [];
  // Only the document's direct children: cheap even for long notes.
  for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== "FencedCode") continue;
    const open = node.firstChild;
    const close = node.lastChild;
    const info = node.getChild("CodeInfo");
    if (!open || !close || open === close || open.name !== "CodeMark" || close.name !== "CodeMark") continue;
    if (state.sliceDoc(open.from, open.to) !== "```" || !info || state.sliceDoc(info.from, info.to) !== "sheet") continue;
    const openLine = state.doc.lineAt(open.from);
    const closeLine = state.doc.lineAt(close.from);
    if (closeLine.number <= openLine.number) continue;
    const bodyFrom = openLine.to + 1;
    const bodyTo = Math.max(bodyFrom, closeLine.from - 1);
    if (state.sliceDoc(bodyFrom, bodyTo).trim() === "") continue;
    out.push({ from: openLine.from, to: closeLine.to, bodyFrom, bodyTo });
  }
  return out;
}

const sameRows = (a: string[][], b: string[][]) =>
  a.length === b.length && a.every((r, i) => r.length === b[i].length && r.every((c, j) => c === b[i][j]));

/** The change writing `rows` into the block body, or null when the body already holds that content. */
export function sheetEdit(state: EditorState, block: SheetBlockRange, rows: string[][]): TransactionSpec | null {
  const insert = serializeSheet(rows);
  // Compare parsed content, not text: unnormalized source with the same cells is left alone.
  if (sameRows(parseSheet(state.sliceDoc(block.bodyFrom, block.bodyTo)), parseSheet(insert))) return null;
  return { changes: { from: block.bodyFrom, to: block.bodyTo, insert }, userEvent: "input.sheet" };
}

const isFormula = (raw: string) => raw.trim().startsWith("=");

/** Marks a cell as a number, its sizer too: drawn unwrapped with tabular digits, the row as high as that (App.css). */
function setNum(input: HTMLTextAreaElement, num: boolean) {
  input.classList.toggle("num", num);
  input.parentElement?.classList.toggle("num", num);
}

/** What the total row shows under column `c`. */
function totalText(totals: Total[], c: number): string {
  const t = totals[c];
  return c === 0 ? tx("합계") : t?.kind === "sum" ? formatNumber(t.value) : t?.kind === "error" ? "#오류" : "";
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export type MergeAnswer = "join" | "top" | null;
export interface SheetMergeEnv {
  /** Asks what to do with the text of several cells to be merged (see mergeQuestion). Null: don't merge. */
  ask(kept: string, cleared: number, formulas: boolean): Promise<MergeAnswer>;
  /** Whether this editor's note is still the one being edited, with nothing in front of it. */
  allowed(): boolean;
  /** Tells that the cells were not merged, although the user chose how. */
  refused(): void;
}
/** Without it, cells are merged only when no text is at stake. */
export const sheetMergeEnv = Facet.define<SheetMergeEnv, SheetMergeEnv | undefined>({ combine: (v) => v[0] });

/**
 * In a sheet of more cells than this, a column that typing widens gets room for what comes next, ROOM em of it: a column
 * made wider lays out and draws the whole table again, which a large sheet would feel at every key.
 */
const LARGE = 500;
const ROOM = 8;

/**
 * Whether the mouse (or a finger) was used last, not the keyboard. Asked as a cell is left: a press leaves it before the
 * browser has put the caret, and may be the first of two, so nothing may move under it.
 */
let pressed = false;
if (typeof document !== "undefined") {
  document.addEventListener("mousedown", () => (pressed = true), true);
  document.addEventListener("keydown", () => (pressed = false), true);
}

/** About the height of a cell of one row, in px. */
const LINE = 28;

type Focus = { r: number; c: number; start: number | null; end: number | null };

/** The grid's DOM and the working copy of its rows. One per widget DOM. */
class SheetGrid {
  readonly dom = el("div", "cm-sheet");
  /** Working rows; ragged like the source (a row only grows when a cell past its end gets text). */
  private rows: string[][] = [];
  /** Each row's length as read (or as created); trailing empty cells beyond it aren't written. */
  private baseLen: number[] = [];
  /** The rows as last read from the document. */
  private base: string[][] = [];
  /** Null where a merged cell covers the place. */
  private inputs: (HTMLTextAreaElement | null)[][] = [];
  /** See mergeTops. Merged cells come and go only with a redraw. */
  private tops: number[][] = [];
  /** Scrolls a large grid; the buttons stand outside it, always in reach. */
  private box = el("div", "sheet-box");
  private table = el("table", "cm-sheet-grid");
  private mergeBtn = el("button", "cm-sheet-btn");
  /** The cell with the focus. */
  private at: { r: number; c: number } | null = null;
  /** Cells picked to be merged: from the one with the focus to row `to` of its column. */
  private pickTo: number | null = null;
  /** Where the mouse went down, while it may go on to pick cells. */
  private drag: { r: number; c: number } | null = null;
  private asking = false;
  private dirty = false;
  private composing = false;
  private font: ReturnType<typeof gridFont> | null = null;
  /** The columns that may be wider than their text needs (see fitRoomy). */
  private roomy = new Set<number>();
  private commitAfterComposition = false;
  private lastFrom: number;

  constructor(
    private readonly view: EditorView,
    rows: string[][],
    from: number,
    spot: SheetSpot,
  ) {
    this.lastFrom = from;
    this.load(rows);
    const bar = el("div", "cm-sheet-bar");
    const raw = el("button", "cm-sheet-btn", tx("원문 편집"));
    raw.type = "button";
    raw.dataset.act = "raw";
    this.mergeBtn.type = "button";
    this.mergeBtn.dataset.act = "merge";
    bar.append(this.mergeBtn, raw);
    const add = el("button", "cm-sheet-btn cm-sheet-add", "+");
    add.type = "button";
    add.dataset.act = "addrow";
    add.title = tx("행 추가");
    this.box.append(this.table);
    this.dom.append(bar, this.box, add);
    this.listen();
    this.render();
    pinSheet(this.box, spot);
    let set = liveGrids.get(view);
    if (!set) liveGrids.set(view, (set = new Set()));
    set.add(this);
  }

  private load(rows: string[][]) {
    this.base = rows;
    this.rows = rows.map((r) => r.slice());
    this.baseLen = rows.map((r) => r.length);
    this.dirty = false;
  }

  private width() {
    return this.rows.reduce((w, r) => Math.max(w, r.length), 1);
  }

  /** Rows to store: trailing empty cells a row only got from the grid's padding are dropped. */
  private output(): string[][] {
    return this.rows.map((row, i) => {
      const out = row.slice();
      while (out.length > this.baseLen[i] && out[out.length - 1] === "") out.pop();
      return out;
    });
  }

  private setCell(r: number, c: number, value: string) {
    value = cellText(value);
    const row = this.rows[r];
    // The same text with its line breaks spelled otherwise (`<br/>`, `<BR>`): the cell stays as written.
    const same = () => c < row.length && breaksToLines(row[c]) === breaksToLines(value);
    if (same()) return;
    // A line break at its end (a cell copied in Excel has one) would make text of a number, and an error of a formula.
    value = cellText(trimBreaks(value));
    if (same()) return;
    if (c >= row.length) {
      if (value === "") return;
      while (row.length < c) row.push("");
      row.push(value);
    } else row[c] = value;
    this.dirty = true;
  }

  private display(r: number, c: number, ev: Evaluated[][]): string {
    const raw = this.rows[r]?.[c] ?? "";
    return isFormula(raw) ? displayCell(ev[r][c]) : raw;
  }

  /** Rebuilds the table, then puts the focus (and caret) back where it was asked. */
  private render(focus?: Focus) {
    const width = this.width();
    const ev = evaluateSheet(this.rows);
    this.tops = mergeTops(this.rows);
    const delTitle = tx("지운 행·열을 가리키던 수식은 #참조가 됩니다");
    const head = el("tr");
    // sheet-…: what stays in place when a large grid scrolls (App.css).
    head.append(el("th", "cm-sheet-corner sheet-letter sheet-num"));
    for (let c = 0; c < width; c++) {
      const th = el("th", `cm-sheet-col sheet-letter${c ? "" : " sheet-first"}`, columnLetters(c));
      if (width > 1) th.append(this.button("×", "delcol", delTitle, c));
      head.append(th);
    }
    const addCol = el("th", "cm-sheet-corner sheet-letter");
    addCol.append(this.button("+", "addcol", tx("열 추가")));
    head.append(addCol);
    const thead = el("thead");
    thead.append(head);
    const tbody = el("tbody");
    this.inputs = this.rows.map((_, r) => {
      const tr = el("tr", r === 0 ? "cm-sheet-head" : undefined);
      const num = el("th", `cm-sheet-rownum sheet-num${r ? "" : " sheet-title"}`, String(r + 1));
      if (this.rows.length > 1) num.append(this.button("×", "delrow", delTitle, r));
      tr.append(num);
      const cells: (HTMLTextAreaElement | null)[] = [];
      for (let c = 0; c < width; c++) {
        if (this.tops[r][c] !== r) {
          cells.push(null);
          continue;
        }
        const { wrap, field: input } = makeField("cm-sheet-cell");
        input.dataset.r = String(r);
        input.dataset.c = String(c);
        setField(input, this.display(r, c, ev));
        this.mark(input, r, c, ev);
        const td = el("td", [r ? "" : "sheet-title", c ? "" : "sheet-first"].join(" ").trim());
        const span = mergeEnd(this.tops, r, c) - r + 1;
        if (span > 1) {
          td.rowSpan = span;
          td.classList.add("cm-sheet-merged");
        }
        td.append(wrap);
        tr.append(td);
        cells.push(input);
      }
      tbody.append(tr);
      return cells;
    });
    tbody.append(this.totalRow(width));
    const { scrollLeft, scrollTop } = this.box;
    this.table.replaceChildren(this.columns(width, ev), thead, tbody);
    placePinned(this.box);
    placeTall(this.box);
    this.box.scrollLeft = scrollLeft;
    this.box.scrollTop = scrollTop;
    this.pickTo = null;
    if (this.at && !this.dom.contains(document.activeElement)) this.at = null; // it went with the old cells
    this.showPick();
    if (focus) this.focusCell(focus.r, focus.c, focus.start, focus.end);
  }

  /**
   * The table's columns, each as wide as its longest line (see columnWidth). The table is laid out by them (table-layout:
   * fixed): what is typed changes the height of a row, never the layout of the whole sheet.
   */
  private columns(width: number, ev: Evaluated[][]) {
    this.roomy.clear();
    this.font = gridFont();
    const cols = el("colgroup");
    const add = (w: number) => {
      const col = el("col");
      col.style.width = `${w}px`;
      cols.append(col);
      return w;
    };
    // The row numbers with their × (11px digits, a 12px button) and the column of "+".
    let total = add(Math.ceil(String(this.rows.length).length * 7 + 32));
    const totals = totalsOf(ev);
    for (let c = 0; c < width; c++) total += add(this.columnOf(c, ev, undefined, totals));
    total += add(28);
    this.table.style.width = `${total}px`;
    return cols;
  }

  /** Column `c`'s width for its cells as shown (results, not formulas) and its total, drawn heavier. */
  private columnOf(c: number, ev: Evaluated[][], at?: { r: number; text: string }, totals = totalsOf(ev)) {
    const texts = this.rows.map((_, r) => (at?.r === r ? at.text : this.tops[r][c] === r ? this.display(r, c, ev) : ""));
    texts.push(totals ? totalText(totals, c) : "");
    const last = texts.length - 1;
    return columnWidth(texts, this.font!, (r) => (r === last ? "heavy" : r === 0));
  }

  /**
   * Sets column `c` to the width its text needs now. `grow`: only wider (while typing, the text would jump about), in a
   * large sheet with room to type on; fitRoomy takes that back.
   */
  private fitColumn(c: number, grow: boolean, at?: { r: number; text: string }, ev = evaluateSheet(this.rows), totals = totalsOf(ev)) {
    const col = this.table.querySelector("colgroup")?.children[c + 1] as HTMLElement | undefined;
    if (!col || !this.font) return;
    const now = parseFloat(col.style.width);
    let w = this.columnOf(c, ev, at, totals);
    if (w === now || (grow && w < now)) return;
    if (grow && this.rows.length * this.width() > LARGE) {
      const { size } = this.font;
      const widest = 20 * size; // no text needs more, only a number (columnWidth)
      w = w > widest ? w + ROOM * size : Math.min(widest, w + ROOM * size);
      this.roomy.add(c);
    }
    col.style.width = `${w}px`;
    this.table.style.width = `${parseFloat(this.table.style.width) + w - now}px`;
  }

  /**
   * The columns typed in are as wide as their text again: when a cell is left with a key. Left with the mouse (`pressed`)
   * they stay as they are, till a key leaves a cell or the grid is drawn anew.
   */
  private fitRoomy(ev: Evaluated[][]) {
    const totals = totalsOf(ev);
    for (const c of this.roomy) this.fitColumn(c, false, undefined, ev, totals);
    this.roomy.clear();
  }

  /** See refitGrids. */
  refit(force: boolean) {
    const font = gridFont();
    if (!force && this.font && sameFont(font, this.font)) return;
    this.font = font;
    const ev = evaluateSheet(this.rows);
    const totals = totalsOf(ev);
    // The cell being typed in shows its own text (a formula, not its result).
    const { at } = this;
    const field = at && this.inputs[at.r]?.[at.c];
    for (let c = 0; c < this.width(); c++) this.fitColumn(c, false, field && at.c === c ? { r: at.r, text: fieldText(field) } : undefined, ev, totals);
  }

  private button(text: string, act: string, title: string, index?: number) {
    const b = el("button", `cm-sheet-btn cm-sheet-${act}`, text);
    b.type = "button";
    b.title = title;
    b.dataset.act = act;
    if (index !== undefined) b.dataset.i = String(index);
    return b;
  }

  /** `editing`: the cell is focused, so a formula shows itself (focusin) and is text, not its number. */
  private mark(input: HTMLTextAreaElement, r: number, c: number, ev: Evaluated[][], editing = input === document.activeElement) {
    const e = ev[r][c];
    input.classList.toggle("err", e.kind === "error");
    setNum(input, r > 0 && e.kind === "number" && !(editing && isFormula(this.rows[r]?.[c] ?? "")));
  }

  private totalRow(width: number, totals = totalsOf(evaluateSheet(this.rows))) {
    const tr = el("tr", "cm-sheet-total");
    if (!totals) {
      tr.hidden = true;
      return tr;
    }
    tr.append(el("th", "sheet-num"));
    for (let c = 0; c < width; c++) {
      const t = totals[c] ?? { kind: "none" };
      const text = totalText(totals, c);
      tr.append(el("td", c === 0 ? "sheet-first" : t.kind === "error" ? "err" : t.kind === "sum" ? "num" : undefined, text));
    }
    return tr;
  }

  /**
   * While typing: recompute results and totals on screen only (the focused cell keeps its text). The sheet is evaluated
   * once for all of it. `at`: the cell typed in, whose column widens for its text.
   */
  private refresh(at?: { r: number; c: number; text: string }) {
    const ev = evaluateSheet(this.rows);
    const totals = totalsOf(ev);
    const active = document.activeElement;
    // Columns whose results or total the typing may have changed: they widen for them (numbers don't wrap).
    const changed = new Set<number>(at ? [at.c] : []);
    this.inputs.forEach((cells, r) =>
      cells.forEach((input, c) => {
        if (!input) return;
        if (input !== active) {
          const before = input.value;
          setField(input, this.display(r, c, ev));
          if (input.value !== before) changed.add(c);
        }
        this.mark(input, r, c, ev);
      }),
    );
    const old = this.table.querySelector("tr.cm-sheet-total");
    const total = this.totalRow(this.width(), totals);
    const was = old ? [...old.children].map((td) => td.textContent) : [];
    [...total.children].forEach((td, i) => i > 0 && td.textContent !== was[i] && changed.add(i - 1));
    old?.replaceWith(total);
    for (const c of changed) this.fitColumn(c, true, at?.c === c ? at : undefined, ev, totals);
    placePinned(this.box, this.table.querySelector("tr.cm-sheet-total") ?? undefined);
  }

  private focusCell(r: number, c: number, start: number | null = null, end: number | null = null) {
    const input = this.inputs[this.tops[r]?.[c] ?? r]?.[c];
    if (!input) return;
    input.focus({ preventScroll: true });
    this.reveal(input);
    const len = input.value.length;
    input.setSelectionRange(start ?? len, end ?? len);
  }

  /** Scrolls the grid, then the note, just enough to show the cell. */
  private reveal(input: HTMLTextAreaElement) {
    revealCell(this.box, input);
    let page = this.dom.parentElement;
    while (page && !(page.scrollHeight > page.clientHeight && /auto|scroll/.test(getComputedStyle(page).overflowY))) page = page.parentElement;
    if (!page) return;
    // The title and format bar pinned over the note, as for the cursor (see Editor.tsx).
    const covered = this.view.state.facet(EditorView.scrollMargins).reduce((top, f) => Math.max(top, f(this.view)?.top ?? 0), 0);
    const at = input.getBoundingClientRect();
    const top = page.getBoundingClientRect().top + covered;
    const bottom = top + page.clientHeight - covered;
    // A merged cell may fit its box but not a low window: then only the line of its text, in the middle.
    const spare = at.height > bottom - top ? (at.height - LINE) / 2 : 0;
    if (at.top + spare < top) page.scrollTop -= top - at.top - spare;
    else if (at.bottom - spare > bottom) page.scrollTop += at.bottom - spare - bottom;
  }

  /** The block's start in the document, while the widget is on screen. */
  private locate(): number | null {
    if (!this.dom.isConnected) return null;
    try {
      this.lastFrom = this.view.posAtDOM(this.dom);
      return this.lastFrom;
    } catch {
      return null;
    }
  }

  private blockAt(state: EditorState, pos: number) {
    return findSheetBlocks(state).find((b) => b.from <= pos && pos <= b.to) ?? null;
  }

  /**
   * Off the page (the editor is being closed, the widget was removed) the grid's position is unknown:
   * take the block nearest to where it last was, and only if it still holds the rows the grid was built
   * from, so a block changed in the meantime is never overwritten.
   */
  private ownBlock(state: EditorState, head?: number): SheetBlockRange | null {
    const near = this.lastFrom;
    const mine = findSheetBlocks(state).filter((b) => sameRows(parseSheet(state.sliceDoc(b.bodyFrom, b.bodyTo)), this.base));
    if (head !== undefined) {
      const at = mine.find((b) => b.from <= head && head <= b.to);
      if (at) return at;
    }
    return mine.reduce<SheetBlockRange | null>((best, b) => (!best || Math.abs(b.from - near) < Math.abs(best.from - near) ? b : best), null);
  }

  /**
   * Writes the rows to the note if their content changed. Never while composing, unless the editor
   * is `closing`: the composition won't end in this grid any more, so its text so far is written.
   */
  commit(closing = false) {
    if ((this.composing && !closing) || !this.dirty) return;
    const pos = this.locate();
    const block = pos !== null ? this.blockAt(this.view.state, pos) : this.ownBlock(this.view.state);
    if (!block) return;
    this.dirty = false;
    const spec = sheetEdit(this.view.state, block, this.output());
    try {
      if (spec) this.view.dispatch(spec);
    } catch (e) {
      this.dirty = true; // not written: still to be saved (see leave and detach)
      throw e;
    }
  }

  /**
   * A cell was left. The browser also says so while the editor, in the middle of an update, takes the
   * grid off the page (its section is folded, it is scrolled away): nothing can be written then.
   * detach() writes it after the update, or this does when the grid stayed.
   */
  private leave() {
    try {
      this.commit();
    } catch {
      setTimeout(() => this.dom.isConnected && this.commit());
    }
  }

  /** Cell text not yet written into the document. */
  get unwritten(): boolean {
    return this.dirty;
  }

  /**
   * The rows written into `state`, without dispatching: what `commit()` would write, for a cell
   * still being composed, whose composition must not be broken. `map` takes a position in the view's
   * document to `state`'s.
   */
  appliedTo(state: EditorState, map: (pos: number) => number): Transaction | null {
    if (!this.dirty) return null;
    const pos = this.locate();
    const block = pos !== null ? this.blockAt(state, map(pos)) : this.ownBlock(state);
    const spec = block && sheetEdit(state, block, this.output());
    return spec ? state.update(spec) : null;
  }

  /** The document changed under the widget (our own commit, undo, an outside edit). */
  sync(rows: string[][]) {
    if (sameRows(parseSheet(serializeSheet(this.output())), rows)) {
      // Our own commit: the grid already shows this; keep the DOM (and the focus) as it is.
      this.base = rows;
      return;
    }
    const active = document.activeElement;
    let focus: Focus | undefined;
    if (active instanceof HTMLTextAreaElement && this.dom.contains(active)) {
      focus = { r: Number(active.dataset.r), c: Number(active.dataset.c), start: active.selectionStart, end: active.selectionEnd };
    }
    this.load(rows);
    this.render(focus);
  }

  /** The widget left the screen (cursor moved into the block, scrolled away): keep typed text. */
  detach() {
    liveGrids.get(this.view)?.delete(this);
    if (!this.dirty) return;
    setTimeout(() => {
      // A save (flushSheetEdits) may have written it already; composition ended by now.
      if (!this.dirty) return;
      const state = this.view.state;
      const block = this.ownBlock(state, state.selection.main.head);
      if (!block) return;
      this.dirty = false;
      const spec = sheetEdit(state, block, this.output());
      if (spec) this.view.dispatch(spec);
    });
  }

  /**
   * A structural edit or a switch to the source while a cell is composing (a press on + or ×, which keeps the focus):
   * the field is about to be drawn anew, and the composition would end nowhere. Its text so far, already in the field,
   * is taken as typed, so it is written with the rest.
   */
  private endComposition() {
    if (!this.composing) return;
    this.composing = false;
    this.commitAfterComposition = false;
    const f = document.activeElement;
    if (f instanceof HTMLTextAreaElement && this.dom.contains(f) && f.dataset.r !== undefined) this.setCell(Number(f.dataset.r), Number(f.dataset.c), fieldText(f));
  }

  /** Structural edits (add/delete row or column) write at once and redraw. */
  private change(mutate: () => void, focus?: { r: number; c: number }) {
    this.endComposition();
    this.commit();
    mutate();
    this.dirty = true;
    this.commit();
    this.render(focus && { ...focus, start: null, end: null });
  }

  private addRow(focusCol: number) {
    const width = this.width();
    this.change(
      () => {
        // Formulas of the row above come along, one row down (`=B2*C2` → `=B3*C3`); the
        // header row is not a template, and values are never copied.
        const above = this.rows.length > 1 ? this.rows[this.rows.length - 1] : null;
        const fill = (c: number) => {
          const cell = (above?.[c] ?? "").trim();
          return cell.startsWith("=") ? shiftFormulaRows(cell, 1) : "";
        };
        this.rows.push(Array.from({ length: width }, (_, c) => fill(c)));
        this.baseLen.push(width);
      },
      { r: this.rows.length, c: focusCol },
    );
  }

  /** The rows to merge, of the column with the focus. */
  private picked(): [from: number, to: number] | null {
    return this.at && this.pickTo !== null ? mergeRange(this.rows, this.at.c, this.at.r, this.pickTo) : null;
  }

  private setPick(to: number | null) {
    if (to === this.pickTo) return;
    this.pickTo = to;
    this.showPick();
  }

  /** Marks the picked cells, and has the button say what it would do: shown only while a cell has the focus. */
  private showPick() {
    const { at, mergeBtn } = this;
    const range = this.picked();
    for (const td of this.table.querySelectorAll(".cm-sheet-picked")) td.classList.remove("cm-sheet-picked");
    if (at && range) for (let r = range[0]; r <= range[1]; r++) this.inputs[r]?.[at.c]?.closest("td")!.classList.add("cm-sheet-picked");
    mergeBtn.hidden = !at;
    const split = !range && !!at && this.isMergedCell(at.r, at.c);
    mergeBtn.textContent = split ? tx("칸 나누기") : tx("칸 합치기");
    mergeBtn.setAttribute("aria-disabled", String(!range && !split));
    mergeBtn.title = range || split ? "" : tx("같은 열의 칸을 위아래로 끌어 고른 뒤 누르세요");
  }

  private isMergedCell(r: number, c: number) {
    return this.tops[r]?.[c] !== undefined && mergeEnd(this.tops, r, c) > this.tops[r][c];
  }

  /** The button: merges the picked cells, or splits the merged one with the focus. */
  private async mergeOrSplit() {
    if (!this.at || this.composing || this.asking) return;
    const { r, c } = this.at;
    const range = this.picked();
    if (!range) {
      if (this.isMergedCell(r, c)) this.change(() => (this.rows = unmergeCells(this.rows, c, r)), { r, c });
      return;
    }
    const [from, to] = range;
    const merge = (text: "join" | "top") => this.change(() => (this.rows = mergeCells(this.rows, c, from, to, text)), { r: from, c });
    const question = mergeQuestion(this.rows, c, from, to);
    if (!question) return merge("top");
    const env = this.view.state.facet(sheetMergeEnv);
    if (!env) return;
    this.commit(); // what was typed: the note must not change on its own while asking
    const { doc } = this.view.state;
    const { pickTo } = this;
    this.asking = true;
    const answer = await env.ask(question.kept, question.cleared, question.formulas).finally(() => (this.asking = false));
    const same = this.dom.isConnected && env.allowed() && !this.view.state.readOnly && this.view.state.doc.eq(doc);
    if (!same) {
      if (answer) env.refused();
      return;
    }
    if (answer) return merge(answer);
    this.focusCell(r, c);
    this.setPick(pickTo);
  }

  private act(act: string, i: number) {
    if (act === "raw") {
      this.endComposition();
      this.commit();
      const pos = this.locate();
      if (pos === null) return;
      const at = this.view.state.doc.lineAt(pos).to;
      this.view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
      this.view.focus();
    } else if (act === "merge") {
      void this.mergeOrSplit();
    } else if (act === "addrow") {
      this.addRow(0);
    } else if (act === "addcol") {
      const width = this.width() + 1;
      this.change(() => {
        for (const row of this.rows) while (row.length < width) row.push("");
        this.baseLen = this.rows.map(() => width);
      });
      this.box.scrollLeft = this.box.scrollWidth; // the new column, and "+" for the next
    } else if (act === "delrow" && this.rows.length > 1) {
      this.change(() => {
        // Formulas keep pointing at the same cells: rows below move up (`=B4` → `=B3`), the deleted row is #참조.
        this.rows = deleteRow(this.rows, i);
        this.baseLen.splice(i, 1);
      });
    } else if (act === "delcol" && this.width() > 1) {
      this.change(() => {
        this.rows.forEach((row, r) => {
          if (i < row.length) row.splice(i, 1);
          if (this.baseLen[r] > i) this.baseLen[r]--;
        });
        this.mapFormulas((f) => deleteColumnRefs(f, i));
      });
    }
  }

  private mapFormulas(fn: (formula: string) => string) {
    for (const row of this.rows) {
      row.forEach((cell, c) => {
        const t = cell.trim();
        if (t.startsWith("=")) row[c] = fn(t);
      });
    }
  }

  private onKey(e: KeyboardEvent, r: number, c: number) {
    if (e.isComposing || this.composing) return;
    if (e.altKey || e.ctrlKey || e.metaKey) {
      // App shortcuts (Ctrl+S, Ctrl+W…) act on the note text: write the cell first. No-op when unchanged.
      this.commit();
      return;
    }
    const last = this.rows.length - 1;
    const width = this.width();
    const up = e.key === "ArrowUp";
    const field = e.target as HTMLTextAreaElement;
    // Up and down go through the lines of the cell's text first, also with Shift (selecting text).
    if ((up || e.key === "ArrowDown") && !onEdgeLine(field, up)) {
      this.setPick(null);
      return;
    }
    if (e.shiftKey && r > 0 && (up || e.key === "ArrowDown")) {
      // Picks cells up or down the column, a merged one as one.
      e.preventDefault();
      const edge = this.pickTo ?? r;
      const next = up ? this.tops[edge][c] - 1 : mergeEnd(this.tops, edge, c) + 1;
      if (next < 1 || next > last) return;
      this.setPick(this.tops[next][c] === r ? null : next);
      const input = this.inputs[this.tops[next][c]]?.[c];
      if (input) this.reveal(input);
      return;
    }
    if (e.key !== "Shift" && this.pickTo !== null) {
      this.setPick(null);
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }
    const end = mergeEnd(this.tops, r, c);
    if (e.key === "Tab") {
      e.preventDefault();
      this.commit();
      // Cell by cell, row by row, past those a merged cell covers: their top one would lead round in a circle.
      const step = e.shiftKey ? -1 : 1;
      let n = r * width + c + step;
      const cells = this.rows.length * width;
      while (n >= 0 && n < cells && !this.inputs[Math.floor(n / width)][n % width]) n += step;
      if (n >= cells) this.addRow(0);
      else if (n >= 0) this.focusCell(Math.floor(n / width), n % width);
    } else if (e.key === "Enter" && e.shiftKey) {
      // A line break in the cell (the field's own), but not in a formula: it would only make it #오류.
      if (isFormula(field.value)) e.preventDefault();
    } else if (e.key === "Enter") {
      e.preventDefault();
      this.commit();
      if (end < last) this.focusCell(end + 1, c);
      else this.addRow(c);
    } else if (up && r > 0) {
      e.preventDefault();
      this.focusCell(r - 1, c);
    } else if (e.key === "ArrowDown" && end < last) {
      e.preventDefault();
      this.focusCell(end + 1, c);
    }
  }

  private listen() {
    const cellOf = (t: EventTarget | null) =>
      t instanceof HTMLTextAreaElement && t.dataset.r !== undefined ? { input: t, r: Number(t.dataset.r), c: Number(t.dataset.c) } : null;
    /** The field of a merged cell, which fills only the middle of it, or the top of one higher than the box (see placeTall). */
    const besideText = (t: EventTarget | null) =>
      t instanceof HTMLElement && t.matches("td.cm-sheet-merged") ? t.querySelector<HTMLTextAreaElement>("textarea.cm-sheet-cell") : null;
    const d = this.dom;
    d.addEventListener("focusin", (e) => {
      const cell = cellOf(e.target);
      if (!cell) return;
      this.locate();
      const raw = this.rows[cell.r]?.[cell.c] ?? "";
      setField(cell.input, raw); // a formula shows itself while focused
      // ... as text: wrapped in a column widened for it (up to 20em), not a number cut on one line. focusout puts the
      // number and the column back.
      if (isFormula(raw)) {
        setNum(cell.input, false);
        this.fitColumn(cell.c, true, { r: cell.r, text: raw });
      }
      this.at = { r: cell.r, c: cell.c };
      this.pickTo = null;
      this.showPick();
    });
    d.addEventListener("focusout", (e) => {
      const cell = cellOf(e.target);
      if (cell && !this.asking) {
        this.at = null;
        this.pickTo = null;
        this.showPick();
      }
      // A cell of the grid before it was drawn anew (a row or column deleted, undo, an outside edit): the browser sends
      // this as it takes the focused cell off the page, when the rows are already the new ones.
      if (!cell || !this.dom.contains(cell.input) || this.inputs[cell.r]?.[cell.c] !== cell.input) return;
      const ev = evaluateSheet(this.rows);
      setField(cell.input, this.display(cell.r, cell.c, ev));
      this.mark(cell.input, cell.r, cell.c, ev, false);
      this.roomy.add(cell.c);
      if (!pressed) this.fitRoomy(ev);
      if (this.composing) this.commitAfterComposition = true;
      // Removed from the page mid-update: detach() saves the text instead.
      else if (this.dom.isConnected) this.leave();
    });
    d.addEventListener("input", (e) => {
      const cell = cellOf(e.target);
      if (!cell) return;
      this.setPick(null);
      syncSizer(cell.input);
      this.setCell(cell.r, cell.c, fieldText(cell.input));
      this.refresh({ r: cell.r, c: cell.c, text: fieldText(cell.input) });
    });
    d.addEventListener("scroll", keepTop, true);
    d.addEventListener("compositionstart", () => {
      this.composing = true;
    });
    d.addEventListener("compositionend", (e) => {
      this.composing = false;
      const cell = cellOf(e.target);
      if (cell) {
        syncSizer(cell.input);
        this.setCell(cell.r, cell.c, fieldText(cell.input));
        this.refresh();
      }
      if (this.commitAfterComposition) {
        this.commitAfterComposition = false;
        if (this.dom.isConnected) this.leave();
      }
    });
    d.addEventListener("keydown", (e) => {
      const cell = cellOf(e.target);
      if (cell) this.onKey(e, cell.r, cell.c);
    });
    // Buttons: keep the focus in the cell being edited; act on click.
    d.addEventListener("mousedown", (e) => {
      // Nor may a row number, a column letter or a total take it: it would go to the note, whose cursor then stands in the
      // block and has its source shown instead of the grid. With no cell in use, a total may be selected, to be copied.
      if ((e.target as HTMLElement).closest(this.at ? "button, th, .cm-sheet-total" : "button, th")) e.preventDefault();
      this.drag = null;
      const input = besideText(e.target);
      const cell = cellOf(input ?? e.target);
      if (!cell || e.button !== 0 || cell.r === 0) return;
      if (input) e.preventDefault(); // it would take the focus away
      const { at } = this;
      const here = at?.r === cell.r && at.c === cell.c;
      if (e.shiftKey && at && at.c === cell.c && at.r > 0 && !here && !this.composing) {
        e.preventDefault(); // the focus stays where the picking began
        this.setPick(cell.r);
        return;
      }
      if (input && !(e.shiftKey && here)) {
        // Scrolled to on click: now, the mouse would be over another cell, and seem to pick it.
        input.focus({ preventScroll: true });
        input.setSelectionRange(input.value.length, input.value.length);
      }
      if (e.shiftKey) return;
      this.setPick(null);
      this.drag = { r: cell.r, c: cell.c };
    });
    d.addEventListener("mousemove", (e) => {
      if (!(e.buttons & 1)) this.drag = null;
      const { drag, at } = this;
      if (!drag || !at || at.r !== drag.r || at.c !== drag.c || this.composing) return;
      const r = (e.target as HTMLElement).closest("tr")?.querySelector<HTMLTextAreaElement>("textarea.cm-sheet-cell")?.dataset.r;
      if (!r || r === "0") return; // the heading, the letters or the totals
      const to = Number(r);
      const input = this.inputs[drag.r]?.[drag.c];
      this.setPick(to >= drag.r && to <= mergeEnd(this.tops, drag.r, drag.c) ? null : to);
      // The drag also selects text of the cell it began in: typing would replace that.
      if (input && this.pickTo !== null) input.setSelectionRange(input.value.length, input.value.length);
    });
    d.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button");
      if (b?.dataset.act) this.act(b.dataset.act, Number(b.dataset.i ?? -1));
      const input = besideText(e.target);
      if (input && input === document.activeElement && this.pickTo === null) this.reveal(input);
    });
  }
}

const grids = new WeakMap<HTMLElement, SheetGrid>();

/** Grids on screen per editor, so a save can collect text typed into a cell not yet left. */
const liveGrids = new WeakMap<EditorView, Set<SheetGrid>>();

/**
 * Writes every grid's uncommitted cell text into the document (synchronously, focus kept).
 * Call before reading the text to save it. Skips a grid in the middle of IME composition, except
 * with `closing`: for the last save of an editor going away.
 */
export function flushSheetEdits(view: EditorView, closing = false) {
  for (const grid of [...(liveGrids.get(view) ?? [])]) grid.commit(closing);
}

/** The grids with cell text not yet written into the document (see gridEdits.ts). */
export const unwrittenSheets = (view: EditorView) => [...(liveGrids.get(view) ?? [])].filter((grid) => grid.unwritten);

class SheetWidget extends WidgetType {
  constructor(
    readonly body: string,
    readonly from: number,
    readonly spot: SheetSpot,
  ) {
    super();
  }
  // Position isn't compared: typing above the block must not redraw the grid.
  eq(o: SheetWidget) {
    return o.body === this.body;
  }
  toDOM(view: EditorView) {
    const grid = new SheetGrid(view, parseSheet(this.body), this.from, this.spot);
    grids.set(grid.dom, grid);
    return grid.dom;
  }
  updateDOM(dom: HTMLElement) {
    const grid = grids.get(dom);
    if (!grid) return false;
    grid.sync(parseSheet(this.body));
    return true;
  }
  destroy(dom: HTMLElement) {
    grids.get(dom)?.detach();
  }
  get estimatedHeight() {
    // A large grid scrolls in its box (70vh at most, see .sheet-box).
    return Math.min(this.body.split("\n").length * 28, window.innerHeight * 0.7) + 3 * 28;
  }
  // Keys, clicks and IME events in the grid belong to its inputs, not the editor.
  ignoreEvent() {
    return true;
  }
}

/**
 * `spots`: where each sheet is scrolled, in order, so a grid made anew (after its raw text was shown, or
 * after it was scrolled off the page) is where it was. Not part of the note: the grids write to them.
 */
type Sheets = { deco: DecorationSet; spots: SheetSpot[]; from: number[] };

/**
 * The spots for `blocks`. Matched by place when sheets came or went, also when one took another's turn;
 * otherwise in order (the text may have been replaced whole). A longer list is one parsed further.
 */
function spotsFor(blocks: SheetBlockRange[], tr?: Transaction, old?: Sheets): SheetSpot[] {
  const spots = old?.spots ?? [];
  const at = new Map(old && tr?.docChanged ? old.from.map((from, i) => [tr.changes.mapPos(from, 1), spots[i]]) : []);
  const moved = blocks.some((b, i) => at.has(b.from) && at.get(b.from) !== spots[i]);
  if (!moved && (!old || !tr?.docChanged || blocks.length === old.from.length)) {
    while (spots.length < blocks.length) spots.push({ left: 0, top: 0 });
    return spots;
  }
  return blocks.map((b) => at.get(b.from) ?? { left: 0, top: 0 });
}

function build(state: EditorState, tr?: Transaction, old?: Sheets): Sheets {
  const out: Range<Decoration>[] = [];
  const sel = state.selection.main;
  const blocks = findSheetBlocks(state);
  const spots = spotsFor(blocks, tr, old);
  blocks.forEach((b, i) => {
    if (sel.from <= b.to && sel.to >= b.from) {
      // Editing the raw text: mark its lines, no widget.
      for (let pos = b.from; pos <= b.to; ) {
        const line = state.doc.lineAt(pos);
        out.push(Decoration.line({ class: "cm-sheet-raw" }).range(line.from));
        pos = line.to + 1;
      }
    } else {
      const widget = new SheetWidget(state.sliceDoc(b.bodyFrom, b.bodyTo), b.from, spots[i]);
      out.push(Decoration.replace({ widget, block: true }).range(b.from, b.to));
    }
  });
  return { deco: Decoration.set(out), spots, from: blocks.map((b) => b.from) };
}

const sheets = StateField.define<Sheets>({
  create: (state) => build(state),
  update(old, tr) {
    // Rebuilding only walks the document's top-level nodes; unchanged grids are kept (eq on the body).
    if (!tr.docChanged && !tr.selection && syntaxTree(tr.startState) === syntaxTree(tr.state)) return old;
    return build(tr.state, tr, old);
  },
  provide: (f) => EditorView.decorations.from(f, (s) => s.deco),
});

export const sheetBlock: Extension = [sheets, refitGrids((view) => liveGrids.get(view) ?? [])];

/** Where the note's sheets are scrolled, to give back with `restoreSheetSpots` when the note opens again. */
export const sheetSpots = (view: EditorView): SheetSpot[] => view.state.field(sheets).spots.map((s) => ({ ...s }));

/** Call before the grids are first shown. Also for sheets the parser has yet to reach. */
export function restoreSheetSpots(view: EditorView, saved: SheetSpot[]) {
  const { spots } = view.state.field(sheets);
  saved.forEach((s, i) => Object.assign((spots[i] ??= { left: 0, top: 0 }), s));
}
