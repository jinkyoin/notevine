// SCR-04, FR-EDT-12: a table copied from Excel and pasted into the note's text becomes a ```sheet block.
// A big one only after asking. Anything else (a single cell, a web page's table, Ctrl+Shift+V, which brings plain text only) and any
// place where the block would not be a sheet (code, a sheet's raw text, the properties) is a normal paste.
import type { EditorState, Extension, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { excelRows, excelSheetBlock } from "../lib/excelPaste";
import { splitFrontmatter } from "../lib/frontmatter";
import { findSheetBlocks } from "./sheetBlock";

/** The longest a paste waits for the text to be parsed; past it the place is unknown and the paste a normal one. */
const PARSE_MS = 1000;

/**
 * Whether `pos` is in the properties (frontmatter) or in a code block that starts before it. The properties
 * are looked for in the whole note: cut short, long ones would seem to have no end and count as text.
 */
function inRawText(state: EditorState, pos: number): boolean {
  const { yaml, bodyStart } = splitFrontmatter(state.sliceDoc());
  if (yaml !== null && pos <= state.doc.lineAt(bodyStart - 1).to) return true;
  const tree = ensureSyntaxTree(state, pos, PARSE_MS);
  if (!tree) return true;
  for (let node = tree.resolveInner(pos, -1); node.parent; node = node.parent) {
    if (node.name === "CodeBlock") return true;
    if (node.name === "FencedCode") return pos < node.to;
  }
  return false;
}

/** Puts `block` on lines of its own in place of the selection, with the cursor below it, so it shows as a grid. */
function insertOnOwnLines(state: EditorState, block: string): { tr: Transaction; at: number } {
  const { doc } = state;
  const sel = state.selection.main;
  const first = doc.lineAt(sel.from);
  const last = doc.lineAt(sel.to);
  const headEmpty = !doc.sliceString(first.from, sel.from).trim();
  const tailEmpty = !doc.sliceString(sel.to, last.to).trim();
  const from = headEmpty ? first.from : sel.from;
  const to = tailEmpty ? last.to : sel.to;
  // A blank line on either side: without one the block would belong to an HTML block above it, for one.
  const blank = (line: number) => !doc.line(line).text.trim();
  const before = !headEmpty ? "\n\n" : first.number > 1 && !blank(first.number - 1) ? "\n" : "";
  const nextLine = last.number < doc.lines;
  const after = !tailEmpty ? "\n\n" : !nextLine || !blank(last.number + 1) ? "\n" : "";
  const at = from + before.length;
  const end = at + block.length;
  const tr = state.update({
    changes: { from, to, insert: before + block + after },
    // With no line break put in, the one already there ends the block's line.
    selection: { anchor: end + Math.max(after.length, 1) },
    scrollIntoView: true,
    userEvent: "input.paste",
  });
  return { tr, at };
}

/** Whether the sheet block is one, at `at`, in the text as it would be (not inside a comment, say). */
function showsSheet(state: EditorState, at: number, block: string): boolean {
  const end = at + block.length;
  if (!ensureSyntaxTree(state, end, PARSE_MS)) return false;
  // Published to the state, which findSheetBlocks reads.
  return findSheetBlocks(state.update({}).state).some((b) => b.from === at && b.to === end);
}

/** A table with more cells than this may hold the window up for seconds as a grid: asked about first. */
const ASK_CELLS = 5000;

export type BigTableAnswer = "sheet" | "text" | null;
export interface ExcelPasteEnv {
  /** Asks how to paste a big table. Null: not at all. */
  ask(rows: number, cols: number): Promise<BigTableAnswer>;
  /** Whether this editor's note is still the one being edited, with nothing in front of it. */
  allowed(): boolean;
  /** Tells that the table was not put in, although the user chose how. */
  refused(): void;
}

/** The change that puts in `text` as the editor's own paste does. */
function plainPaste(state: EditorState, text: string): Transaction {
  return state.update(state.replaceSelection(state.toText(text)), { userEvent: "input.paste", scrollIntoView: true });
}

/**
 * Asks about a big table, then puts it in: only where it was pasted, so not when the editor, its text or
 * its selection is another by then. `text` is read beforehand, as the clipboard is closed after the event.
 */
async function askFirst(view: EditorView, env: ExcelPasteEnv, rows: string[][], cols: number, block: string, text: string) {
  const { doc, selection } = view.state;
  const answer = await env.ask(rows.length, cols);
  const here = view.dom.isConnected && env.allowed();
  if (here) view.focus(); // from the dialog back to the note
  if (!answer) return;
  const { state } = view;
  if (!here || state.readOnly || !state.doc.eq(doc) || !state.selection.eq(selection)) return env.refused();
  const tr = answer === "sheet" ? insertOnOwnLines(state, block).tr : plainPaste(state, text);
  // Emptied by switchGuard: the editor takes no changes now.
  if (!tr.docChanged && (answer === "sheet" || text)) return env.refused();
  view.dispatch(tr);
}

export function excelPaste(env: ExcelPasteEnv): Extension {
  return EditorView.domEventHandlers({
    paste(e, view) {
      const { state } = view;
      const html = e.clipboardData?.getData("text/html");
      if (!html || state.readOnly) return false;
      const rows = excelRows(html);
      if (!rows) return false;
      const { from, to } = state.selection.main;
      if (inRawText(state, from) || inRawText(state, to)) return false;
      const block = excelSheetBlock(rows);
      const { tr, at } = insertOnOwnLines(state, block);
      if (!showsSheet(tr.state, at, block)) return false;
      const cols = Math.max(...rows.map((r) => r.length));
      if (rows.length * cols > ASK_CELLS) void askFirst(view, env, rows, cols, block, e.clipboardData!.getData("text/plain"));
      else view.dispatch(tr);
      return true;
    },
  });
}
