// FR-EDT-15: the cells of a markdown (GFM) table, read from its lines as the editor's parser (Lezer) reads them, with
// where each one stands in the line. The table grid changes only the text of a cell it edits, so whatever else is in
// the source (spacing, alignment marks, escapes, other cells) stays exactly as it was. Nothing here knows of the page.
import { breaksToLines, linesToBreaks } from "./cellBreak";

/** A cell of a row: `from`..`to` lies between its delimiters (spaces included); `text` is the content, trimmed. */
export type MdCell = { from: number; to: number; textFrom: number; textTo: number; text: string };
/** A row: its cells, whether it ends with a `|`, and where its line ends. Positions count from the line's start. */
export type MdRow = { cells: MdCell[]; trail: boolean; end: number };

/**
 * Splits a table line at its unescaped `|`, as Lezer's GFM table does: a backslash escapes the next character, so `\|`
 * stays in the cell and `\\|` ends it. A `|` with only blanks before it (the leading one) or after it (the trailing one)
 * starts or ends no cell.
 */
/** Where the line's unescaped `|` are: those with an even number of backslashes (none, two…) right before them. */
export function delimiters(line: string): number[] {
  const pipes: number[] = [];
  let esc = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "|" && !esc) pipes.push(i);
    esc = !esc && ch === "\\";
  }
  return pipes;
}

export function splitRow(line: string): MdRow {
  const pipes = delimiters(line);
  const blank = (from: number, to: number) => line.slice(from, to).trim() === "";
  const bounds: [number, number][] = [];
  if (!pipes.length) bounds.push([0, line.length]);
  else {
    if (!blank(0, pipes[0])) bounds.push([0, pipes[0]]);
    for (let i = 0; i + 1 < pipes.length; i++) bounds.push([pipes[i] + 1, pipes[i + 1]]);
    const last = pipes[pipes.length - 1];
    if (!blank(last + 1, line.length)) bounds.push([last + 1, line.length]);
  }
  const trail = pipes.length > 0 && blank(pipes[pipes.length - 1] + 1, line.length);
  const cells = bounds.map(([from, to]) => {
    const raw = line.slice(from, to);
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    return { from, to, textFrom: from + lead, textTo: from + lead + text.length, text };
  });
  return { cells, trail, end: line.length };
}

export type Align = "left" | "center" | "right" | null;

/** The alignment of each column, from the delimiter row (`:---`, `:---:`, `---:`). */
export function aligns(delimiterLine: string): Align[] {
  return splitRow(delimiterLine).cells.map(({ text }) => {
    const l = text.startsWith(":");
    const r = text.endsWith(":") && text.length > 1;
    return l && r ? "center" : r ? "right" : l ? "left" : null;
  });
}

/**
 * A cell's stored text as edited in its field: `<br>` a line break, and a `|` with the backslashes before it as the
 * read view shows it. In a cell a `|` always has an odd number of them (2n + 1: with an even number it would end the
 * cell); the last one keeps the `|` in the cell and the other 2n show as n (`\\` is one `\`). So `\|` is `|`, and
 * `\\\|` is `\|`. Other backslashes are left as written.
 */
export const cellToField = (text: string): string =>
  breaksToLines(text.replace(/(\\*)\|/g, (_, run: string) => "\\".repeat(Math.max(0, run.length - 1) >> 1) + "|"));

/**
 * What is typed in a field as a cell's text, the other way round: a `|` after n backslashes is written after 2n + 1,
 * so it never ends the cell, whatever was typed before it; line breaks as `<br>`. The pair round-trips:
 * cellToField(fieldToCell(x)) is x trimmed. (A backslash at the very end is kept from the next `|` by cellEdit.)
 */
export const fieldToCell = (field: string): string =>
  linesToBreaks(field.trim().replace(/(\\*)\|/g, (_, run: string) => "\\".repeat(run.length * 2 + 1) + "|"));

/** Whether `text` ends with an odd number of backslashes: put right before a `|`, it would escape it. */
const escapesNext = (text: string) => (text.length - text.replace(/\\+$/, "").length) % 2 === 1;

/**
 * Whether the table may be shown as a grid without hiding anything: no row with more cells than the heading (the read
 * view drops those), and no `[[link|alias]]` cut in two by its bar (the heading and the cells would be wrong).
 */
export function gridSafe(rows: MdRow[]): boolean {
  const width = rows[0]?.cells.length ?? 0;
  return (
    width > 0 &&
    rows.every((r) => r.cells.length <= width) &&
    rows.every((r) => r.cells.every((c) => (c.text.match(/\[\[/g) ?? []).length === (c.text.match(/\]\]/g) ?? []).length))
  );
}

export type LineChange = { from: number; to: number; insert: string };

/**
 * A first cell the line can't start with: blank (the bar after it would then be the leading one, and every cell move a
 * column to the left), or read as a list, heading, quote, code, HTML, formula, date or link definition, which ends the
 * table there. Such a cell needs a `|` before it. In a row that has one, anything may follow.
 */
const needsBar = (text: string) => text === "" || /^(?:[-+*](?:\s|$)|#{1,6}(?:\s|$)|[<>]|```|~~~|\$\$|\d+[.)](?!\d)|\d{4}\.|([-*_])(?:\s*\1){2,}\s*$|\[[^[\]]+\]:)/.test(text);

/** The same for a cell that is all there is in its line: `===` or `--` would also underline the row above, as a heading. */
const aloneNeedsBar = (text: string) => needsBar(text) || /^(?:=+|-+)$/.test(text);

/**
 * The change (positions in the line) writing `value` (a field's text) into cell `c` of `row`. A cell the row lacks is
 * added after its last one. Null when the cell already holds that text.
 */
export function cellEdit(row: MdRow, c: number, value: string): LineChange | null {
  const text = fieldToCell(value);
  const cell = row.cells[c];
  if (cell) {
    if (cellToField(cell.text) === cellToField(text)) return null;
    // Without a bar before or after it, a blank cell at that end of the row would be no cell: it gets one.
    const first = cell.from === 0 && (cell.to === row.end ? aloneNeedsBar : needsBar)(text);
    const last = !row.trail && c === row.cells.length - 1 && text === "";
    // Written right up to the bar after it (`|a|`), a last backslash would take that bar into the cell: a space keeps it.
    const tight = cell.textTo === cell.to && cell.to < row.end && escapesNext(text);
    const after = last ? " |" : tight ? " " : "";
    if (first || last) return { from: first ? 0 : cell.textFrom, to: cell.textTo, insert: (first ? "| " : "") + text + after };
    if (cell.textFrom < cell.textTo) return { from: cell.textFrom, to: cell.textTo, insert: text + after };
    // An empty cell: the text between spaces, with as many as fit.
    return { from: cell.from, to: cell.to, insert: ` ${text} ` };
  }
  if (!text) return null;
  const missing = c - row.cells.length;
  const blanks = "  |".repeat(missing);
  if (row.trail) return { from: row.end, to: row.end, insert: `${blanks} ${text} |` };
  // No trailing bar: the last cell gets one, the new ones follow.
  const at = row.cells.length ? row.cells[row.cells.length - 1].to : row.end;
  return { from: at, to: at, insert: ` |${blanks} ${text}` };
}

/**
 * `line` with blank cells added after its last one, so that it has cell `c`; as it is when it has. A row written without
 * a last `|` gets one first: a blank last cell needs it.
 */
export function padRow(line: string, c: number): string {
  const row = splitRow(line);
  const missing = c + 1 - row.cells.length;
  if (missing <= 0) return line;
  return row.trail ? line + "  |".repeat(missing) : line + " |" + "  |".repeat(missing);
}

/** The line added below the table for a new row of `width` cells. */
export const newRowLine = (width: number) => "|" + "  |".repeat(width);

/** The change (in the line) adding a cell at the end of a table line: `---` in the delimiter row. */
export function addCellEdit(row: MdRow, delimiter: boolean): LineChange {
  const text = delimiter ? "---" : "";
  if (row.trail) return { from: row.end, to: row.end, insert: ` ${text} |` };
  const at = row.cells.length ? row.cells[row.cells.length - 1].to : row.end;
  // A blank last cell needs the bar after it (see padRow).
  return { from: at, to: at, insert: delimiter ? ` | ${text}` : " |  |" };
}

/** The change (in the line) taking cell `c` out of a table line, with one of the bars around it. Null: the row lacks it. */
export function removeCellEdit(row: MdRow, c: number, delimiter = false): LineChange | null {
  const cell = row.cells[c];
  if (!cell) return null;
  const next = row.cells[c + 1];
  // Up to the next cell; for the last, from the end of the cell before it (or the bar ending this one).
  // In a row without outer bars, the cell now at its end may need one (see needsBar and cellEdit).
  if (next) {
    // Of the delimiter row's cells only a single `-` can't start the line (a list).
    const bar = delimiter ? next.text === "-" : (next.to === row.end ? aloneNeedsBar : needsBar)(next.text);
    return { from: cell.from, to: next.from, insert: cell.from === 0 && bar ? "|" : "" };
  }
  const prev = row.cells[c - 1];
  if (prev && !delimiter && !row.trail && prev.from === 0 && aloneNeedsBar(prev.text)) return { from: 0, to: cell.to, insert: `| ${prev.text} ` };
  if (prev) return { from: prev.to + (!row.trail && prev.text === "" ? 1 : 0), to: cell.to, insert: "" };
  return { from: cell.from, to: cell.to + (row.trail ? 1 : 0), insert: cell.from === 0 ? "|  |" : "" };
}
