// 화면의 편집기(왼쪽·오른쪽 창)가 보여 주는 노트 글을 그 자리에서 읽는다(FR-EXP-01·02, PDF 내보내기·인쇄).
// 저장하지 않고 읽으므로 저장이 실패한 글도, 시트 칸에 입력 중인 글도 화면에 보이는 그대로 나온다.

export interface ShownNote {
  root: string;
  path: string;
  /** The split view's right pane. */
  side: boolean;
  /** The text as shown now (sheet cells being typed in too). Never writes to disk. */
  text(): string;
  /** False once the editor is off the page. */
  connected(): boolean;
  /** The keyboard is in this editor (its text or a sheet cell). */
  focused(): boolean;
  /** It has edits not on disk yet (a sheet cell not yet left too). */
  pending(): boolean;
}

const shown = new Set<ShownNote>();

/** An editor tells how to read its note; the returned function forgets it. */
export function registerShownNote(note: ShownNote): () => void {
  shown.add(note);
  return () => void shown.delete(note);
}

/**
 * The text of `path` in `root` as an editor on screen shows it, or null when none shows it. With the note in both
 * panes, the one being typed in has the latest text: the one with the keyboard, else the one with unsaved edits,
 * else the main pane.
 */
export function shownNoteText(root: string, path: string): string | null {
  const here = [...shown].filter((n) => n.root === root && n.path === path && n.connected());
  const pick = here.find((n) => n.focused()) ?? here.find((n) => n.pending()) ?? here.find((n) => !n.side) ?? here[0];
  return pick ? pick.text() : null;
}
