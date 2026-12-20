// SCR-04, FR-EDT-12, FR-EDT-13: the grids' columns are as wide as their text measured in the font it is drawn in. The first
// grids of a note are made too early for that: CodeMirror puts its theme (and so the note's font size) on the page only
// after its widgets, and the app's font may still be loading. So they are measured again then.
import { type EditorView, ViewPlugin } from "@codemirror/view";

export interface FitGrid {
  /** Measures the font again and fits the columns to it; focus, caret and composition stay. `force`: also if it is the same size. */
  refit(force: boolean): void;
}

/** Has `grids` (those on screen in a view) fit their columns once the view is styled, and again when fonts were loaded. */
export const refitGrids = (grids: (view: EditorView) => Iterable<FitGrid>) =>
  ViewPlugin.define((view) => {
    const fit = (force: boolean) => ({
      key: grids,
      read: () => {},
      write: () => {
        for (const grid of [...grids(view)]) grid.refit(force);
        // The rows may be of another height now.
        requestAnimationFrame(() => view.requestMeasure());
      },
    });
    const loaded = () => view.requestMeasure(fit(true));
    const fonts = (document as { fonts?: FontFaceSet }).fonts; // none in jsdom
    fonts?.addEventListener("loadingdone", loaded);
    view.requestMeasure(fit(false));
    return { destroy: () => fonts?.removeEventListener("loadingdone", loaded) };
  });
