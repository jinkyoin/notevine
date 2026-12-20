// SCR-04, FR-EDT-15: a markdown table at the top level of the note shows as a grid of cells, as a ```sheet does. A cell's
// text wraps at its column's width; Shift+Enter breaks a line in it (stored as `<br>`), Enter goes to the cell below.
// A cell left shows its text formatted (bold, links, [[notes]]); entered, its source.
// Writing a cell changes only that cell's text in the source (src/lib/mdTable.ts): the rest of the table stays as it was
// written, to the byte. Tables in quotes and lists, and those the grid could not show whole, stay text.
// When the cursor is inside the table its source is shown instead, as with a sheet.
import { type EditorState, type Extension, Facet, type Range, StateField, type Transaction } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { tx } from "../i18n";
import { aligns, addCellEdit, type Align, cellEdit, cellToField, fieldToCell, gridSafe, type LineChange, type MdRow, newRowLine, padRow, removeCellEdit, splitRow } from "../lib/mdTable";
import { safeInlineHtml, safeInlineHtmlMany } from "../lib/safeHtml";
import { pinSheet, placePinned, revealCell } from "../lib/sheetBox";
import { columnWidth, gridFont, keepTop, makeField, onEdgeLine, sameFont, setField, syncSizer } from "./cellField";
import { refitGrids } from "./gridFit";
import { frontmatterEnd } from "./livePreview";
import { resolveDest } from "./wikilinks";

export type TableBlockRange = { from: number; to: number };

type Parsed = { head: MdRow; delim: MdRow; body: MdRow[]; aligns: Align[] };

/** The table's lines read as rows, or null when the grid could not show the table whole (see gridSafe). */
function parseLines(lines: string[]): Parsed | null {
  const [head, delim, ...body] = lines.map(splitRow);
  if (!head || !delim || delim.cells.length !== head.cells.length || !gridSafe([head, ...body])) return null;
  return { head, delim, body, aligns: aligns(lines[1]) };
}

/**
 * Tables with more cells than this (heading included) stay text: a grid of them takes over a second to open (1,500
 * cells about 0.9 s, 2,000 about 1.1 s with the note, in headless Edge; see the report of the change). Sheets have no
 * such limit: they are a grid or nothing.
 */
export const TABLE_GRID_MAX_CELLS = 1500;

/** Top-level (not in a list or quote) tables the grid can show, after the properties. */
export function findTables(state: EditorState): TableBlockRange[] {
  const out: TableBlockRange[] = [];
  const fm = frontmatterEnd(state);
  for (let node = syntaxTree(state).topNode.firstChild; node; node = node.nextSibling) {
    if (node.name !== "Table" || node.from < fm) continue;
    const first = state.doc.lineAt(node.from);
    const last = state.doc.lineAt(node.to);
    if (state.sliceDoc(first.from, node.from).trim() !== "" || node.to !== last.to) continue;
    // Before its rows are split into cells, which a table of thousands would feel at every key.
    if (tooBig(last.number - first.number, first.text)) continue;
    if (!gridShape(state.sliceDoc(first.from, last.to).split("\n"))) continue;
    out.push({ from: first.from, to: last.to });
  }
  return out;
}

/** Whether a table of `rows` rows (heading included) as wide as its heading is over the limit. */
const tooBig = (rows: number, head: string) => rows * splitRow(head).cells.length > TABLE_GRID_MAX_CELLS;

/** Whether a table's lines can be shown as a grid: read whole by parseLines, and not over the limit. */
function gridShape(lines: string[]): boolean {
  return !tooBig(lines.length - 1, lines[0]) && !!parseLines(lines);
}

/**
 * Whether `lines`, put in place of a table the grid showed, is still one it shows (as findTables would find it): a table
 * to the editor's markdown parser, read on its own (the note's parse of a fresh change may not have reached its end),
 * the whole text, and of grid shape. A table cut to one column without outer bars (`a` / `---`) is none, for one.
 */
export function gridTableText(lines: string[]): boolean {
  const text = lines.join("\n");
  const node = markdownLanguage.parser.parse(text).topNode.firstChild;
  return !!node && node.name === "Table" && !node.nextSibling && text.slice(0, node.from).trim() === "" && node.to === text.length && gridShape(lines);
}

/** Following links in a cell, as in the note's text (the editor's link settings). */
export interface TableLinkEnv {
  path(): string;
  follow(target: string, heading: string | null): void;
  openPath(path: string): void;
  openUrl(url: string): void;
  clickMode(): "ctrl" | "click";
}
export const tableLinks = Facet.define<TableLinkEnv, TableLinkEnv | undefined>({ combine: (v) => v[0] });

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** A character that may start markdown or HTML in a cell, or a bare web address or mail (linked by GFM). */
const PLAIN_NOT = /[*_`~[\]<>&\\!@:=$^]|www\./i;

/** Whether a cell's text has nothing to format: most are plain words and numbers. */
const plain = (text: string) => !PLAIN_NOT.test(text);

/**
 * A cell's text formatted as the read view shows it, from its sanitized HTML (`html`; none for plain text). Pictures and
 * players are named, not loaded, in the grid.
 */
function formatted(text: string, html?: string): DocumentFragment {
  const tpl = document.createElement("template");
  if (plain(text)) {
    tpl.content.append(text);
    return tpl.content;
  }
  tpl.innerHTML = html ?? safeInlineHtml(text);
  for (const m of tpl.content.querySelectorAll<HTMLElement>("img, video, .nv-video")) {
    const name = m.getAttribute("alt") || m.dataset.title || m.dataset.embed || "";
    m.replaceWith(el("span", "cm-table-media", `[${m.tagName === "IMG" ? tx("그림") : tx("동영상")}] ${name}`.trim()));
  }
  return tpl.content;
}

/** The grid's DOM and the cells as typed. One per widget DOM. */
class TableGrid {
  readonly dom = el("div", "cm-sheet cm-table");
  private box = el("div", "sheet-box");
  private table = el("table", "cm-sheet-grid cm-table-grid");
  /** The source lines the grid was built from: heading, delimiter row, rows. */
  private lines: string[] = [];
  private parsed!: Parsed;
  /** The text of each cell (heading first) as in its field; "" for a cell a row lacks. */
  private cells: string[][] = [];
  private base: string[][] = [];
  private fields: HTMLTextAreaElement[][] = [];
  private font: ReturnType<typeof gridFont> | null = null;
  private composing = false;
  private commitAfterComposition = false;
  private lastFrom: number;

  constructor(
    private readonly view: EditorView,
    source: string,
    from: number,
  ) {
    this.lastFrom = from;
    this.load(source);
    const bar = el("div", "cm-sheet-bar");
    const raw = el("button", "cm-sheet-btn", tx("원문 편집"));
    raw.type = "button";
    raw.dataset.act = "raw";
    bar.append(raw);
    const add = this.button("+", "addrow", tx("행 추가"));
    add.classList.add("cm-sheet-add");
    this.box.append(this.table);
    this.dom.append(bar, this.box, add);
    this.listen();
    this.render();
    pinSheet(this.box, { left: 0, top: 0 });
    let set = liveTables.get(view);
    if (!set) liveTables.set(view, (set = new Set()));
    set.add(this);
  }

  private load(source: string) {
    this.lines = source.split("\n");
    this.parsed = parseLines(this.lines)!;
    const width = this.width();
    const { head, body } = this.parsed;
    this.base = [head, ...body].map((row) => Array.from({ length: width }, (_, c) => cellToField(row.cells[c]?.text ?? "")));
    this.cells = this.base.map((r) => r.slice());
  }

  private width() {
    return this.parsed.head.cells.length;
  }

  private get dirty() {
    return this.cells.some((row, r) => row.some((t, c) => t !== this.base[r][c] && kept(t) !== this.base[r][c]));
  }

  private button(text: string, act: string, title: string, index?: number) {
    const b = el("button", `cm-sheet-btn cm-sheet-${act}`, text);
    b.type = "button";
    b.title = title;
    b.dataset.act = act;
    if (index !== undefined) b.dataset.i = String(index);
    return b;
  }

  private render(focus?: { r: number; c: number; start: number | null; end: number | null }) {
    const width = this.width();
    this.font = gridFont(this.view.dom, "cm-sheet cm-table");
    const cols = el("colgroup");
    const add = (w: number) => {
      const col = el("col");
      col.style.width = `${w}px`;
      cols.append(col);
      return w;
    };
    let total = add(28);
    for (let c = 0; c < width; c++) total += add(this.columnOf(c));
    total += add(28);
    this.table.style.width = `${total}px`;

    const delTitle = tx("열 삭제");
    const handles = el("tr");
    handles.append(el("th", "cm-sheet-corner sheet-letter sheet-num"));
    for (let c = 0; c < width; c++) {
      const th = el("th", `cm-sheet-col sheet-letter${c ? "" : " sheet-first"}`);
      if (width > 1) th.append(this.button("×", "delcol", delTitle, c));
      handles.append(th);
    }
    const addCol = el("th", "cm-sheet-corner sheet-letter");
    addCol.append(this.button("+", "addcol", tx("열 추가")));
    handles.append(addCol);
    const thead = el("thead");
    thead.append(handles);
    const tbody = el("tbody");
    const html = this.formattedAll();
    this.fields = this.cells.map((row, r) => {
      const tr = el("tr", r === 0 ? "cm-sheet-head" : undefined);
      const num = el("th", `cm-sheet-rownum sheet-num${r ? "" : " sheet-title"}`);
      if (r > 0) num.append(this.button("×", "delrow", tx("행 삭제"), r));
      tr.append(num);
      const out = row.map((text, c) => {
        const { wrap, field } = makeField("cm-table-cell");
        field.dataset.r = String(r);
        field.dataset.c = String(c);
        setField(field, text);
        const shown = el("div", "cm-cell-view");
        shown.append(html(r, c));
        wrap.append(shown);
        const align = this.parsed.aligns[c];
        if (align) wrap.style.textAlign = align;
        const td = el("td", [r ? "" : "sheet-title", c ? "" : "sheet-first"].join(" ").trim());
        td.append(wrap);
        tr.append(td);
        return field;
      });
      tbody.append(tr);
      return out;
    });
    const { scrollLeft, scrollTop } = this.box;
    this.table.replaceChildren(cols, thead, tbody);
    placePinned(this.box);
    this.box.scrollLeft = scrollLeft;
    this.box.scrollTop = scrollTop;
    if (focus) this.focusCell(focus.r, focus.c, focus.start, focus.end);
  }

  /** Cell (r, c) as written in the source, `|` escaped: what is formatted when the cell is left. */
  private stored(r: number, c: number) {
    const row = r === 0 ? this.parsed.head : this.parsed.body[r - 1];
    const cell = row.cells[c];
    // Shown as typed until written; then as in the source.
    return this.cells[r][c] === this.base[r][c] && cell ? cell.text : fieldToCell(this.cells[r][c]);
  }

  private columnOf(c: number) {
    return columnWidth(
      this.cells.map((row) => row[c]),
      this.font!,
      (r) => r === 0,
    );
  }

  private fitColumn(c: number, grow: boolean) {
    const col = this.table.querySelector("colgroup")?.children[c + 1] as HTMLElement | undefined;
    if (!col || !this.font) return;
    const now = parseFloat(col.style.width);
    const w = this.columnOf(c);
    if (w === now || (grow && w < now)) return;
    col.style.width = `${w}px`;
    this.table.style.width = `${parseFloat(this.table.style.width) + w - now}px`;
  }

  /** See refitGrids. */
  refit(force: boolean) {
    const font = gridFont(this.view.dom, "cm-sheet cm-table");
    if (!force && this.font && sameFont(font, this.font)) return;
    this.font = font;
    for (let c = 0; c < this.width(); c++) this.fitColumn(c, false);
  }

  private focusCell(r: number, c: number, start: number | null = null, end: number | null = null) {
    const field = this.fields[r]?.[c];
    if (!field) return;
    field.focus({ preventScroll: true });
    this.reveal(field);
    const len = field.value.length;
    field.setSelectionRange(start ?? len, end ?? len);
  }

  private reveal(field: HTMLTextAreaElement) {
    revealCell(this.box, field);
    let page = this.dom.parentElement;
    while (page && !(page.scrollHeight > page.clientHeight && /auto|scroll/.test(getComputedStyle(page).overflowY))) page = page.parentElement;
    if (!page) return;
    const covered = this.view.state.facet(EditorView.scrollMargins).reduce((top, f) => Math.max(top, f(this.view)?.top ?? 0), 0);
    const at = field.getBoundingClientRect();
    const top = page.getBoundingClientRect().top + covered;
    const bottom = top + page.clientHeight - covered;
    if (at.top < top) page.scrollTop -= top - at.top;
    else if (at.bottom > bottom) page.scrollTop += Math.min(at.bottom - bottom, at.top - top);
  }

  private locate(): number | null {
    if (!this.dom.isConnected) return null;
    try {
      this.lastFrom = this.view.posAtDOM(this.dom);
      return this.lastFrom;
    } catch {
      return null;
    }
  }

  /** The table in `state` that is still the one the grid was built from: at `pos`, or nearest to where it last was. */
  private ownBlock(state: EditorState, pos: number | null): TableBlockRange | null {
    const mine = findTables(state).filter((b) => state.sliceDoc(b.from, b.to) === this.lines.join("\n"));
    if (pos !== null) return mine.find((b) => b.from <= pos && pos <= b.to) ?? null;
    return mine.reduce<TableBlockRange | null>((best, b) => (!best || Math.abs(b.from - this.lastFrom) < Math.abs(best.from - this.lastFrom) ? b : best), null);
  }

  /** The changes writing the cells that differ from the source, in `block` (whose lines are this.lines). */
  private edits(block: TableBlockRange): LineChange[] {
    const changes: LineChange[] = [];
    const written = writeCells(this.lines, this.cells, this.base);
    let start = block.from;
    this.lines.forEach((line, n) => {
      if (n !== 1) {
        const next = written[n];
        if (next !== line) {
          // Only what differs: the rest of the line is not touched, not even replaced by the same text.
          let a = 0;
          while (a < line.length && a < next.length && line[a] === next[a]) a++;
          let b = 0;
          while (b < line.length - a && b < next.length - a && line[line.length - 1 - b] === next[next.length - 1 - b]) b++;
          changes.push({ from: start + a, to: start + line.length - b, insert: next.slice(a, next.length - b) });
        }
      }
      start += line.length + 1;
    });
    return changes;
  }

  /** Writes the edited cells into the note. Never while composing, unless the editor is `closing`. */
  commit(closing = false) {
    if ((this.composing && !closing) || !this.dirty) return;
    const block = this.ownBlock(this.view.state, this.locate());
    if (!block) return;
    const changes = this.edits(block);
    if (changes.length) this.view.dispatch({ changes, userEvent: "input.table" });
  }

  /**
   * A cell was left. The browser also says so while the editor, in the middle of an update, takes the grid off the page
   * (its section is folded, it is scrolled away): nothing can be written then. detach() writes it after the update, or
   * this does when the grid stayed (as SheetGrid.leave).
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

  /** See UnwrittenGrid (gridEdits.ts). */
  appliedTo(state: EditorState, map: (pos: number) => number): Transaction | null {
    const pos = this.locate();
    const block = this.ownBlock(state, pos === null ? null : map(pos));
    const changes = block && this.edits(block);
    return changes?.length ? state.update({ changes, userEvent: "input.table" }) : null;
  }

  /** The document changed under the widget (our own commit, undo, an outside edit). */
  sync(source: string) {
    const lines = source.split("\n");
    const parsed = parseLines(lines);
    if (!parsed) return;
    const same = parsed.head.cells.length === this.width() && lines.length === this.lines.length;
    const fields = [parsed.head, ...parsed.body].map((row) => Array.from({ length: parsed.head.cells.length }, (_, c) => cellToField(row.cells[c]?.text ?? "")));
    if (same && fields.every((row, r) => row.every((t, c) => t === this.cells[r][c] || t === kept(this.cells[r][c])))) {
      // Our own commit: the grid already shows this; keep the DOM (and the focus) as it is.
      this.lines = lines;
      this.parsed = parsed;
      this.base = fields;
      this.cells = fields.map((r) => r.slice());
      this.refreshViews();
      return;
    }
    const active = document.activeElement;
    let focus: { r: number; c: number; start: number | null; end: number | null } | undefined;
    if (active instanceof HTMLTextAreaElement && this.dom.contains(active)) {
      focus = { r: Number(active.dataset.r), c: Number(active.dataset.c), start: active.selectionStart, end: active.selectionEnd };
    }
    this.load(source);
    this.render(focus);
  }

  /** The formatted text of each cell not being typed in, as in the source now. */
  private refreshViews() {
    const html = this.formattedAll();
    this.fields.forEach((row, r) =>
      row.forEach((field, c) => {
        if (field === document.activeElement) return;
        const shown = field.nextElementSibling as HTMLElement;
        shown.replaceChildren(html(r, c));
      }),
    );
  }

  /** Every cell formatted, the HTML of those with markup made in one go (safeInlineHtmlMany). */
  private formattedAll(): (r: number, c: number) => DocumentFragment {
    const texts = this.cells.map((row, r) => row.map((_, c) => this.stored(r, c)));
    const marked = texts.flat().filter((t) => !plain(t));
    const made = new Map<string, string>();
    safeInlineHtmlMany(marked).forEach((h, i) => made.set(marked[i], h));
    return (r, c) => formatted(texts[r][c], made.get(texts[r][c]));
  }

  detach() {
    liveTables.get(this.view)?.delete(this);
    if (!this.dirty) return;
    setTimeout(() => {
      if (!this.dirty) return;
      const state = this.view.state;
      const block = this.ownBlock(state, null);
      if (!block) return;
      const changes = this.edits(block);
      this.base = this.cells.map((r) => r.slice());
      if (changes.length) this.view.dispatch({ changes, userEvent: "input.table" });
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
    if (f instanceof HTMLTextAreaElement && this.dom.contains(f) && f.dataset.r !== undefined) this.cells[Number(f.dataset.r)][Number(f.dataset.c)] = f.value;
  }

  /** Structural edits: whole lines of the table change at once, then the grid is drawn anew. */
  /**
   * `focus`: the cell to go to after the change. A change can make the table too big for a grid
   * (TABLE_GRID_MAX_CELLS): it is then shown as text and the grid is gone, so the cursor goes into the text instead, to
   * that cell, or to the one that had the focus, or to `inText` (where typing would go next).
   */
  private change(make: (lines: string[]) => string[], focus?: { r: number; c: number }, inText?: { r: number; c: number }) {
    this.endComposition();
    const active = document.activeElement;
    const had = active instanceof HTMLTextAreaElement && this.dom.contains(active) ? { r: Number(active.dataset.r), c: Number(active.dataset.c) } : undefined;
    this.commit();
    const block = this.ownBlock(this.view.state, this.locate());
    if (!block) return;
    const lines = make(this.view.state.sliceDoc(block.from, block.to).split("\n"));
    const target = focus ?? had ?? inText;
    const width = splitRow(lines[0]).cells.length;
    const toText = !gridTableText(lines);
    if (target && toText) {
      // It will be text: a row written short (its last cells left out, blank in the grid) gets the blank cells up to the
      // one the cursor goes to, so typing goes into that column, not the row's last written one. In the same change, so
      // one undo takes both back.
      const n = rowLine(target.r, lines);
      lines[n] = padRow(lines[n], Math.min(target.c, width - 1));
    }
    this.view.dispatch({ changes: { from: block.from, to: block.to, insert: lines.join("\n") }, userEvent: "input.table" });
    if (!toText) {
      // Still a grid: this one, or one drawn anew in its place. The cell asked for, or the one that had the focus (or the
      // nearest left: its row or column may be gone).
      const grid = this.dom.isConnected ? this : [...(liveTables.get(this.view) ?? [])].find((g) => g.dom.isConnected && g.locate() === block.from);
      const inGrid = () => !!grid && grid.dom.contains(document.activeElement);
      if (grid && focus) grid.focusCell(focus.r, focus.c);
      else if (grid && had && !inGrid()) grid.focusNear(had);
      if (!(focus ?? had) || inGrid()) return;
      // No grid cell took it (the grid was not drawn after all): into the text, as when it is text.
    }
    if (target) this.focusText(block.from, lines, target);
  }

  /** Focuses cell (r, c), or the nearest the grid still has. */
  private focusNear({ r, c }: { r: number; c: number }) {
    const row = Math.min(r, this.fields.length - 1);
    if (row < 0) return;
    this.focusCell(row, Math.min(c, this.fields[row].length - 1));
  }

  /** The cursor into the table's text (from `from`, its `lines`), in cell (r, c): after its text, or inside a blank one. */
  private focusText(from: number, lines: string[], { r, c }: { r: number; c: number }) {
    const n = rowLine(r, lines);
    let at = from;
    for (let i = 0; i < n; i++) at += lines[i].length + 1;
    const cells = splitRow(lines[n]).cells;
    const cell = cells[Math.min(c, cells.length - 1)]; // the row was padded up to c (change)
    if (cell) at += cell.textFrom < cell.textTo ? cell.textTo : Math.min(cell.from + 1, cell.to);
    this.view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
    this.view.focus();
  }

  private act(act: string, i: number) {
    const width = this.width();
    if (act === "raw") {
      this.endComposition();
      this.commit();
      const pos = this.locate();
      if (pos === null) return;
      const at = this.view.state.doc.lineAt(pos).to;
      this.view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
      this.view.focus();
    } else if (act === "addrow") {
      this.change((lines) => [...lines, newRowLine(width)], { r: this.cells.length, c: 0 });
    } else if (act === "addcol") {
      this.change((lines) => lines.map((line, n) => apply(line, addCellEdit(splitRow(line), n === 1))), undefined, { r: 0, c: width });
      this.box.scrollLeft = this.box.scrollWidth;
    } else if (act === "delrow" && i > 0) {
      this.change((lines) => lines.filter((_, n) => n !== i + 1));
    } else if (act === "delcol" && width > 1) {
      this.change((lines) => lines.map((line, n) => apply(line, removeCellEdit(splitRow(line), i, n === 1))));
    }
  }

  private onKey(e: KeyboardEvent, r: number, c: number) {
    if (e.isComposing || this.composing) return;
    if (e.altKey || e.ctrlKey || e.metaKey) {
      // App shortcuts (Ctrl+S, Ctrl+W…) act on the note text: write the cell first. No-op when unchanged.
      this.commit();
      return;
    }
    const last = this.cells.length - 1;
    const width = this.width();
    const field = e.target as HTMLTextAreaElement;
    const up = e.key === "ArrowUp";
    if ((up || e.key === "ArrowDown") && !onEdgeLine(field, up)) return;
    if (e.key === "Tab") {
      e.preventDefault();
      this.commit();
      const n = r * width + c + (e.shiftKey ? -1 : 1);
      if (n >= this.cells.length * width) this.act("addrow", -1);
      else if (n >= 0) this.focusCell(Math.floor(n / width), n % width);
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      this.commit();
      if (r < last) this.focusCell(r + 1, c);
      else this.change((lines) => [...lines, newRowLine(width)], { r: r + 1, c });
    } else if (up && !e.shiftKey && r > 0) {
      e.preventDefault();
      this.focusCell(r - 1, c);
    } else if (e.key === "ArrowDown" && !e.shiftKey && r < last) {
      e.preventDefault();
      this.focusCell(r + 1, c);
    }
  }

  /** A press on a link in a cell left: followed as in the note's text (Ctrl+click, or a click if so set). */
  private followLink(e: MouseEvent): boolean {
    const a = (e.target as HTMLElement).closest?.("a");
    const env = this.view.state.facet(tableLinks);
    if (!a || !env || !this.dom.contains(a)) return false;
    if (!(e.ctrlKey || e.metaKey) && env.clickMode() !== "click") return false;
    e.preventDefault();
    if (a.dataset.target !== undefined) env.follow(a.dataset.target, a.dataset.heading ?? null);
    else if (a.dataset.dest) {
      const p = resolveDest(env.path(), a.dataset.dest);
      if (p) env.openPath(p);
    } else if (a.dataset.url && /^(https?:|mailto:)/i.test(a.dataset.url)) env.openUrl(a.dataset.url);
    return true;
  }

  private listen() {
    const cellOf = (t: EventTarget | null) =>
      t instanceof HTMLTextAreaElement && t.dataset.r !== undefined ? { field: t, r: Number(t.dataset.r), c: Number(t.dataset.c) } : null;
    const d = this.dom;
    d.addEventListener("focusin", (e) => {
      const cell = cellOf(e.target);
      if (cell) {
        this.locate();
        cell.field.closest("td")?.classList.add("cm-table-editing");
      }
    });
    d.addEventListener("focusout", (e) => {
      const cell = cellOf(e.target);
      // A cell of the grid before it was drawn anew (a row or column deleted, undo, an outside edit): the browser sends
      // this as it takes the focused cell off the page, when the cells are already the new ones.
      if (!cell || this.fields[cell.r]?.[cell.c] !== cell.field) return;
      const td = cell.field.closest("td");
      td?.classList.remove("cm-table-editing");
      (cell.field.nextElementSibling as HTMLElement).replaceChildren(formatted(this.stored(cell.r, cell.c)));
      this.fitColumn(cell.c, false);
      if (this.composing) this.commitAfterComposition = true;
      else if (this.dom.isConnected) this.leave();
    });
    const typed = (cell: { field: HTMLTextAreaElement; r: number; c: number }) => {
      syncSizer(cell.field);
      this.cells[cell.r][cell.c] = cell.field.value;
      this.fitColumn(cell.c, true);
    };
    d.addEventListener("input", (e) => {
      const cell = cellOf(e.target);
      if (cell) typed(cell);
    });
    d.addEventListener("scroll", keepTop, true);
    d.addEventListener("compositionstart", () => {
      this.composing = true;
    });
    d.addEventListener("compositionend", (e) => {
      this.composing = false;
      const cell = cellOf(e.target);
      if (cell) typed(cell);
      if (this.commitAfterComposition) {
        this.commitAfterComposition = false;
        if (this.dom.isConnected) this.leave();
      }
    });
    d.addEventListener("keydown", (e) => {
      const cell = cellOf(e.target);
      if (cell) this.onKey(e, cell.r, cell.c);
    });
    d.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).closest("button")) return e.preventDefault();
      if (e.button !== 0 || this.followLink(e)) return;
      // A press on the formatted text (a link, say) edits the cell, as one beside it does.
      const td = (e.target as HTMLElement).closest("td");
      const field = td?.querySelector<HTMLTextAreaElement>("textarea.cm-table-cell");
      if (field && e.target !== field && this.dom.contains(td)) {
        e.preventDefault();
        field.focus({ preventScroll: true });
        field.setSelectionRange(field.value.length, field.value.length);
      }
    });
    d.addEventListener("click", (e) => {
      // Never let the app window go to a link's address.
      if ((e.target as HTMLElement).closest("a")) e.preventDefault();
      const b = (e.target as HTMLElement).closest("button");
      if (b?.dataset.act) this.act(b.dataset.act, Number(b.dataset.i ?? -1));
    });
  }
}

/** The index in the table's lines of row r of the grid (the heading is 0; the delimiter row, line 1, is no row). */
const rowLine = (r: number, lines: string[]) => Math.min(r === 0 ? 0 : r + 1, lines.length - 1);

/** `ch` applied to `line` (null: unchanged). */
const apply = (line: string, ch: LineChange | null) => (ch ? line.slice(0, ch.from) + ch.insert + line.slice(ch.to) : line);

/**
 * `line` with the cells whose text (`cells`, as typed) differs from `base` written into it. The cells it has are changed
 * from the last to the first, so the places of those before stay right; the cells it lacks are added after them.
 */
function rewriteRow(line: string, cells: string[], base: string[]): string {
  const have = splitRow(line).cells.length;
  for (let c = Math.min(have, cells.length) - 1; c >= 0; c--) if (cells[c] !== base[c]) line = apply(line, cellEdit(splitRow(line), c, cells[c]));
  for (let c = have; c < cells.length; c++) if (cells[c] !== base[c]) line = apply(line, cellEdit(splitRow(line), c, cells[c]));
  return line;
}

/** `line` with a bar before its first cell, if it has none. */
const barred = (line: string) => (splitRow(line).cells[0]?.from === 0 ? `| ${line}` : line);

/** A cell's typed text as it comes back once written. */
const kept = (text: string) => cellToField(fieldToCell(text));

/**
 * The table's `lines` with the cells that differ from `base` written into them. Should that not read back as the same
 * cells of one table (a row begun like a list, say), the rows changed get a bar before their first cell.
 */
function writeCells(lines: string[], cells: string[][], base: string[][]): string[] {
  const row = (n: number) => (n === 0 ? 0 : n - 1); // the delimiter row (n = 1) holds no cells
  const next = lines.map((line, n) => (n === 1 ? line : rewriteRow(line, cells[row(n)], base[row(n)])));
  const whole = (out: string[]) =>
    gridTableText(out) &&
    out.every((line, n) => {
      if (n === 1 || line === lines[n]) return true;
      const have = splitRow(line).cells;
      return cells[row(n)].every((t, c) => cellToField(have[c]?.text ?? "") === kept(t));
    });
  if (whole(next)) return next;
  const safe = next.map((line, n) => (line === lines[n] ? line : barred(line)));
  return whole(safe) ? safe : next;
}

const grids = new WeakMap<HTMLElement, TableGrid>();
const liveTables = new WeakMap<EditorView, Set<TableGrid>>();

/** Writes every table grid's cell text not yet written into the document (see flushSheetEdits). */
export function flushTableEdits(view: EditorView, closing = false) {
  for (const grid of [...(liveTables.get(view) ?? [])]) grid.commit(closing);
}

/** The grids with cell text not yet written into the document (see gridEdits.ts). */
export const unwrittenTables = (view: EditorView) => [...(liveTables.get(view) ?? [])].filter((grid) => grid.unwritten);

class TableWidget extends WidgetType {
  constructor(
    readonly source: string,
    readonly from: number,
  ) {
    super();
  }
  eq(o: TableWidget) {
    return o.source === this.source;
  }
  toDOM(view: EditorView) {
    const grid = new TableGrid(view, this.source, this.from);
    grids.set(grid.dom, grid);
    return grid.dom;
  }
  updateDOM(dom: HTMLElement) {
    const grid = grids.get(dom);
    if (!grid) return false;
    grid.sync(this.source);
    return true;
  }
  destroy(dom: HTMLElement) {
    grids.get(dom)?.detach();
  }
  get estimatedHeight() {
    return (this.source.split("\n").length + 2) * 30;
  }
  ignoreEvent() {
    return true;
  }
}

function build(state: EditorState): DecorationSet {
  const out: Range<Decoration>[] = [];
  const sel = state.selection.main;
  for (const b of findTables(state)) {
    if (sel.from <= b.to && sel.to >= b.from) continue; // the source is being edited
    out.push(Decoration.replace({ widget: new TableWidget(state.sliceDoc(b.from, b.to), b.from), block: true }).range(b.from, b.to));
  }
  return Decoration.set(out);
}

const tables = StateField.define<DecorationSet>({
  create: build,
  update(deco, tr) {
    if (!tr.docChanged && !tr.selection && syntaxTree(tr.startState) === syntaxTree(tr.state)) return deco;
    return build(tr.state);
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const tableBlock: Extension = [tables, refitGrids((view) => liveTables.get(view) ?? [])];
