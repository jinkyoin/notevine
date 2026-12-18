// FR-EDT-12: cells of a sheet merged up and down. The PC and the Android app store and work them out alike, checked by
// the same cases (sheetMerge.cases.json). Rows go in and come out; nothing here knows of the editor or the page.
// The text of merged cells stands in the top one, each cell below holds only MERGED. Rows and columns count from 0,
// the heading being row 0.
import { displayCell } from "./sheet";
import { deleteRowRefs, evaluateSheet, isMerged, MERGED, mergeTops } from "./sheetFormula";

export { MERGED, mergeTops };

/** The text to store for `text` written by the user or pasted: MERGED itself is marked as text, as a pasted `=` is. */
export function cellText(text: string): string {
  return isMerged(text) ? `'${MERGED}` : text;
}

/** The last row of the merged cell that (r, c) is in; `r` itself for any other cell. */
export function mergeEnd(tops: number[][], r: number, c: number): number {
  let end = r;
  while (tops[end + 1]?.[c] === tops[r][c]) end++;
  return end;
}

/** The rows merged when cells `a` and `b` of column `c` are picked, merged cells whole. Null: nothing to merge. */
export function mergeRange(rows: string[][], c: number, a: number, b: number): [from: number, to: number] | null {
  const tops = mergeTops(rows);
  const from = tops[Math.min(a, b)][c];
  const last = Math.max(a, b);
  return from > 0 && tops[last][c] !== from ? [from, mergeEnd(tops, last, c)] : null;
}

/** The rows `from`..`to` with text in column `c`. */
function filled(rows: string[][], c: number, from: number, to: number): number[] {
  const tops = mergeTops(rows);
  const out: number[] = [];
  for (let r = from; r <= to; r++) if (tops[r][c] === r && (rows[r][c] ?? "").trim() !== "") out.push(r);
  return out;
}

const isFormula = (text: string) => text.trim().startsWith("=");

/** What to ask before merging, null when no text is at stake. `kept`: the text "top" keeps, as shown; `cleared`: how many it doesn't. */
export function mergeQuestion(rows: string[][], c: number, from: number, to: number): { kept: string; cleared: number; formulas: boolean } | null {
  const at = filled(rows, c, from, to);
  if (at.length < 2) return null;
  const top = rows[at[0]][c];
  return {
    kept: isFormula(top) ? displayCell(evaluateSheet(rows)[at[0]][c]) : top,
    cleared: at.length - 1,
    formulas: at.some((r) => isFormula(rows[r][c])),
  };
}

/**
 * The rows with `from`..`to` (see mergeRange) of column `c` merged. `text`: "join" puts the texts one after the other,
 * formulas as their results (one in error as typed); "top" keeps only the first, which is all there is without a question.
 */
export function mergeCells(rows: string[][], c: number, from: number, to: number, text: "join" | "top"): string[][] {
  const at = filled(rows, c, from, to);
  let result = at.length ? rows[at[0]][c] : "";
  if (text === "join" && at.length > 1) {
    const values = evaluateSheet(rows);
    result = at
      .map((r) => {
        const e = values[r][c];
        return isFormula(rows[r][c]) && e.kind !== "error" ? displayCell(e) : rows[r][c].trim();
      })
      .join(" ");
    if (isFormula(result)) result = `'${result}`; // it would be calculated
  }
  return rows.map((row, r) => {
    if (r < from || r > to) return row.slice();
    const out = row.slice();
    while (out.length <= c) out.push("");
    out[c] = r === from ? cellText(result) : MERGED;
    return out;
  });
}

/** The rows with the merged cell at (r, c) split: its text stays in the top one. */
export function unmergeCells(rows: string[][], c: number, r: number): string[][] {
  const tops = mergeTops(rows);
  const top = tops[r][c];
  return rows.map((row, y) => row.map((text, x) => (x === c && y > top && tops[y][x] === top ? "" : text)));
}

/**
 * The rows without row `at`. A merged cell losing its top row keeps its text, and formulas pointing at it stay with it;
 * any other reference to the row becomes #참조. Cells under the one that becomes the heading are split from it.
 */
export function deleteRow(rows: string[][], at: number): string[][] {
  const tops = mergeTops(rows);
  const coversNext = (c: number) => tops[at + 1]?.[c] !== undefined && tops[at + 1][c] <= at;
  /** Where the cell of the deleted row goes on, as a row of the sheet without it. */
  const stays = (c: number) => (coversNext(c) ? at : tops[at]?.[c] < at ? at - 1 : null);
  return rows
    .map((row, r) =>
      row.map((text, c) => {
        if (r === at + 1 && tops[r][c] === at) return rows[at][c] ?? "";
        if (at === 0 && r > 1 && tops[r][c] === 1) return "";
        return text;
      }),
    )
    .filter((_, r) => r !== at)
    .map((row) => row.map((text) => (isFormula(text) ? deleteRowRefs(text.trim(), at, stays) : text)));
}
