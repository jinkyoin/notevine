// SCR-04: text typed into a sheet or table cell and not yet left, for whoever reads the note: saving, PDF export, print.
import { ChangeSet, type EditorState, type Transaction } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { flushSheetEdits, unwrittenSheets } from "./sheetBlock";
import { flushTableEdits, unwrittenTables } from "./tableBlock";

export interface UnwrittenGrid {
  /**
   * The cells written into `state`, without dispatching: what a commit would write, for a cell still being composed, whose
   * composition must not be broken. `map` takes a position in the view's document to `state`'s.
   */
  appliedTo(state: EditorState, map: (pos: number) => number): Transaction | null;
}

const unwritten = (view: EditorView): UnwrittenGrid[] => [...unwrittenSheets(view), ...unwrittenTables(view)];

/** Writes the cells' text into the note (see flushSheetEdits). */
export function flushGrids(view: EditorView, closing = false) {
  flushSheetEdits(view, closing);
  flushTableEdits(view, closing);
}

/** True when a grid of this editor has cell text not yet written into the document. */
export const hasGridEdits = (view: EditorView): boolean => unwritten(view).length > 0;

/**
 * The note's text as the screen shows it now, for printing it (FR-EXP-01·02). Cell text not yet left
 * goes into the document as a save would put it (focus kept; the note is then saved as after any edit).
 * A cell in the middle of IME composition is left alone, so the syllable being typed is not broken:
 * its text so far is put into a copy of the document only. Nothing is written to disk here.
 */
export function gridTextNow(view: EditorView): string {
  flushGrids(view);
  let state = view.state;
  let changes = ChangeSet.empty(state.doc.length);
  for (const grid of unwritten(view)) {
    const tr = grid.appliedTo(state, (pos) => changes.mapPos(pos));
    if (!tr) continue;
    changes = changes.compose(tr.changes);
    state = tr.state;
  }
  return state.doc.toString();
}
