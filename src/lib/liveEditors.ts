// 열린 편집기 목록 (SCR-04·07, FR-LNK-08). 다른 화면이 열린 노트의 글을 바꿀 때 파일을 직접 쓰지 않고
// 그 편집기에 넣게 한다. 편집기가 쥔 글(저장 전 입력 포함)이 디스크의 글을 덮거나, 디스크에 쓴 새 글이
// 편집기의 다음 저장에 덮이는 일이 없다. 넣은 변경은 편집기의 저장 순서를 따르고 Ctrl+Z로 되돌린다.
// (lib/emergency의 registerOpenEditor는 비상 보관용으로 따로 있다.)

export interface LiveEditor {
  /** The note folder the editor opened the note in. */
  root: string;
  path: string;
  /** The split view's right pane. */
  side: boolean;
  /** The editor's text now; null while it has none (loading, closed). */
  text(): string | null;
  /** Puts `next` in for `before` as an edit of its own. False: the text is no longer `before`. */
  replace(before: string, next: string): boolean;
  /** Writes it now; `force` lands in a history version. False: it could not be written. */
  save(force: boolean): Promise<boolean>;
}

const editors = new Set<LiveEditor>();

/** An editor tells it is open; the returned function forgets it. */
export function registerLiveEditor(e: LiveEditor): () => void {
  editors.add(e);
  return () => void editors.delete(e);
}

/** The editors showing `path` of folder `root`, the main one first. */
export function liveEditors(root: string, path: string): LiveEditor[] {
  return [...editors].filter((e) => e.root === root && e.path === path).sort((a, b) => Number(a.side) - Number(b.side));
}
