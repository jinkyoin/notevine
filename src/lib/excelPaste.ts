// FR-EDT-12: a table copied from Excel, read from the clipboard's HTML into the rows of a ```sheet block.
// Only text is taken. The HTML is parsed into a document of its own that is never shown: checked in headless
// Edge 159, its scripts did not run and its images, styles, links, frames and media made no request.
import { serializeSheet } from "./sheet";
import { cellText as sheetText, MERGED } from "./sheetMerge";

/** Excel names itself in its HTML. The Office namespaces are no proof: Word declares them, some Excel copies don't. */
const EXCEL = 'meta[name="ProgId" i][content="Excel.Sheet" i]';

/**
 * The cells of a table copied from Excel, as shown there; null when it isn't one, or holds a single cell.
 * Rows and columns at the end without any text are left out.
 */
export function excelRows(html: string): string[][] | null {
  if (!/Excel\.Sheet/i.test(html)) return null;
  const doc = new DOMParser().parseFromString(html, "text/html");
  if (!doc.querySelector(EXCEL)) return null;
  const table = doc.querySelector("table");
  if (!table) return null;
  const rows = readTable(table);
  // Something beside the table would be lost: not a range of cells, leave it to the normal paste.
  table.remove();
  if (doc.querySelector("table") || doc.body.textContent?.trim()) return null;

  let height = 0;
  let width = 0;
  rows.forEach((row, r) =>
    row.forEach((text, c) => {
      if (text === "" || text === MERGED) return;
      height = r + 1;
      width = Math.max(width, c + 1);
    }),
  );
  return height * width > 1 ? rows.slice(0, height).map((row) => row.slice(0, width)) : null;
}

/**
 * A merged cell's text stands at its top left. Its first column is merged downwards in the sheet too, unless it
 * starts in the first row, the sheet's heading; the other cells it covers are empty.
 */
function readTable(table: HTMLTableElement): string[][] {
  const trs = [...table.rows];
  const rows: string[][] = trs.map(() => []);
  trs.forEach((tr, r) => {
    let c = 0;
    for (const td of tr.cells) {
      while (rows[r][c] !== undefined) c++; // covered by a cell merged from above
      const { colSpan, rowSpan } = td;
      for (let y = r; y < Math.min(r + rowSpan, rows.length); y++) for (let x = c; x < c + colSpan; x++) rows[y][x] = r > 0 && y > r && x === c ? MERGED : "";
      rows[r][c] = cellText(td);
      c += colSpan;
    }
  });
  // A short row with a merged cell reaching into it has holes.
  return rows.map((row) => Array.from(row, (text) => text ?? ""));
}

/**
 * The text of a cell as a sheet cell holds it. A line break typed in Excel (Alt+Enter) comes as <br> and is kept as `<br>`;
 * other white space in the source counts as in HTML (Excel wraps long text there); spaces typed in a row come as &nbsp;
 * and are kept. Lines are trimmed, empty ones at the start and end left out.
 */
function cellText(td: HTMLTableCellElement): string {
  for (const br of td.querySelectorAll("br")) br.replaceWith(BREAK);
  const lines = (td.textContent ?? "")
    .replace(/[ \t\r\n\f]+/g, " ")
    .replace(/\u00a0/g, " ")
    .split(BREAK)
    .map((l) => l.trim());
  while (lines.length > 1 && lines[0] === "") lines.shift();
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const text = lines.join("<br>");
  // Text in Excel (a formula's cell holds its result): the sheet must not calculate it. Marked as Excel does.
  return text.startsWith("=") ? `'${text}` : sheetText(text);
}

/** Stands for a <br> while the white space around it is made one: a character Excel's text can't hold. */
const BREAK = "\uE000";

/** The rows as a ```sheet block, without a line break at the end. */
export function excelSheetBlock(rows: string[][]): string {
  return "```sheet\n" + serializeSheet(rows) + "\n```";
}
