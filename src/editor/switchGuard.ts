// While a note folder switch is under way (FR-VLT-07), the editor takes no changes: its text
// was saved when the switch began, and anything typed after it could only be saved once the
// other folder is open, into a note there with the same path.
// The same once the app is ending (`exitLocked`, lib/quit): its last check for unsaved text is over.
import { EditorState } from "@codemirror/state";
import { useApp } from "../store";

export const switchGuard = EditorState.transactionFilter.of((tr) => {
  const s = useApp.getState();
  return tr.docChanged && (s.switchLocked || s.exitLocked) ? [] : tr;
});
