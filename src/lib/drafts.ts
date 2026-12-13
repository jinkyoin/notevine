// 저장하지 못한 글의 임시 보관 (NFR-REL-01). 노트에 쓰지 못한 글을 앱 데이터(웹뷰 저장소)에 두었다가
// 그 노트를 다시 열 때 되살릴지 묻는다. 노트 폴더 안이 아니라서, 디스크·드라이브 문제로 노트를
// 못 쓸 때도 남고 백업·동기화로 퍼지지 않는다.
import { viewKey } from "./vaultMemory";

export interface Draft {
  text: string;
  /** When it was kept (ms). */
  at: number;
}

const PREFIX = "notevine.draft:";
const keyOf = (root: string, path: string) => PREFIX + viewKey(root, path);

/** Keeps the text; a later one for the same note replaces it. False: it could not be kept. */
export function keepDraft(root: string, path: string, text: string, now = Date.now()): boolean {
  try {
    localStorage.setItem(keyOf(root, path), JSON.stringify({ text, at: now } satisfies Draft));
    return true;
  } catch {
    return false;
  }
}

export function dropDraft(root: string, path: string): void {
  try {
    localStorage.removeItem(keyOf(root, path));
  } catch {
    // nothing kept
  }
}

/** The note's draft to offer on opening; one the file already holds is forgotten. */
export function draftToOffer(root: string, path: string, diskText: string): Draft | null {
  let draft: Draft | null = null;
  try {
    const raw = localStorage.getItem(keyOf(root, path));
    const d = raw ? (JSON.parse(raw) as Partial<Draft>) : null;
    if (d && typeof d.text === "string") draft = { text: d.text, at: Number(d.at) || 0 };
  } catch {
    draft = null;
  }
  if (draft && draft.text === diskText) {
    dropDraft(root, path);
    return null;
  }
  return draft;
}
