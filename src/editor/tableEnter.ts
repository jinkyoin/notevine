// SCR-04, FR-EDT-13: in a table's source (one in a quote or list, or one being edited as text), Shift+Enter inside a row
// breaks the line within the cell: it puts in `<br>` instead of splitting the row, which would break the table. Enter
// stays as it is, and at the end of a row Shift+Enter is a new line too.
import { EditorSelection, type EditorState, type TransactionSpec } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import { delimiters } from "../lib/mdTable";

/** Whether `pos` lies within a row of a table (its heading or a row, not the delimiter row), between its first and last character. */
export function inTableRow(state: EditorState, pos: number): boolean {
  for (let node = syntaxTree(state).resolveInner(pos, -1); node.parent; node = node.parent) {
    if (node.name === "TableHeader" || node.name === "TableRow") return pos > node.from && pos < node.to;
    if (node.name === "TableDelimiter" && node.parent?.name === "Table") return false;
    if (node.name === "Table") {
      // Between cells: the row it is in.
      const line = state.doc.lineAt(pos);
      for (let row = node.firstChild; row; row = row.nextSibling) {
        if ((row.name === "TableHeader" || row.name === "TableRow") && row.from >= line.from && row.to <= line.to) return pos > row.from && pos < row.to;
      }
      return false;
    }
  }
  return false;
}

/**
 * Shift+Enter in a table row: `<br>` in place of the selection. Null when the cursor is not in one.
 * The `<br>` never changes which `|` end cells: after a lone backslash (`a\|`, the cursor between) it goes before that
 * backslash, which keeps escaping what it escaped; when even so a bar would change (a selection taking a backslash
 * away), nothing is put in, rather than a line break that would split the row.
 */
export function tableBreak(state: EditorState): TransactionSpec | null {
  const { main } = state.selection;
  if (!inTableRow(state, main.from) || !inTableRow(state, main.to) || state.doc.lineAt(main.from).number !== state.doc.lineAt(main.to).number) return null;
  const line = state.doc.lineAt(main.from);
  let a = main.from - line.from;
  const b = main.to - line.from;
  const run = line.text.slice(0, a).length - line.text.slice(0, a).replace(/\\+$/, "").length;
  if (run % 2 === 1) a -= 1; // the backslash would escape `<` (and free what it escaped)
  const text = line.text.slice(0, a) + "<br>" + line.text.slice(a, main.from - line.from) + line.text.slice(b);
  const kept = delimiters(line.text)
    .filter((i) => i < a || i >= b)
    .map((i) => (i >= b ? i - (b - a) + 4 + (main.from - line.from - a) : i < a ? i : i + 4));
  if (kept.join() !== delimiters(text).join()) return { selection: main, scrollIntoView: true };
  const at = line.from + a;
  return {
    changes: [
      { from: at, insert: "<br>" },
      { from: main.from, to: main.to, insert: "" },
    ],
    selection: EditorSelection.cursor(at + 4),
    scrollIntoView: true,
    userEvent: "input.type",
  };
}
