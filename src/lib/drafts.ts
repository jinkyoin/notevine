// 저장하지 못한 글의 임시 보관 (NFR-REL-01). 노트에 쓰지 못한 글을 앱 데이터(웹뷰 저장소)에 두었다가
// 그 노트를 다시 열 때 되살릴지 묻는다. 노트 폴더 안이 아니라서, 디스크·드라이브 문제로 노트를
// 못 쓸 때도 남고 백업·동기화로 퍼지지 않는다.
// 보관본마다 편집 세대(gen)를 붙여, 늦게 실패한 옛 저장이 더 새 보관본을 덮지 않게 한다.
import { remapPath } from "./tree";
import { viewKey } from "./vaultMemory";

export interface Draft {
  text: string;
  /** When it was kept (ms). */
  at: number;
  /** The edit it holds (nextGen); a lower one never replaces it. */
  gen: number;
}

/** kept: stored. stale: a newer draft is already kept. failed: storage refused (full, none). */
export type KeepResult = "kept" | "stale" | "failed";

const PREFIX = "notevine.draft:";
const keyOf = (root: string, path: string) => PREFIX + viewKey(root, path);
/** Drafts left this long are dropped (a month). */
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

let lastGen = 0;
/** A number for an edit, larger than any before it, also across app runs (time-based). */
export function nextGen(): number {
  lastGen = Math.max(Date.now(), lastGen + 1);
  return lastGen;
}

function read(key: string): Draft | null {
  try {
    const raw = localStorage.getItem(key);
    const d = raw ? (JSON.parse(raw) as Partial<Draft>) : null;
    return d && typeof d.text === "string" ? { text: d.text, at: Number(d.at) || 0, gen: Number(d.gen) || 0 } : null;
  } catch {
    return null;
  }
}

function draftKeys(): string[] {
  try {
    return Object.keys(localStorage).filter((k) => k.startsWith(PREFIX));
  } catch {
    return [];
  }
}

/** Keeps the text of edit `gen`, unless a newer edit is already kept. */
export function keepDraft(root: string, path: string, text: string, gen: number, now = Date.now()): KeepResult {
  const key = keyOf(root, path);
  const old = read(key);
  if (old && old.gen > gen) return "stale";
  try {
    localStorage.setItem(key, JSON.stringify({ text, at: now, gen } satisfies Draft));
    return "kept";
  } catch {
    return "failed";
  }
}

/** Forgets the note's draft; with `upto`, only one no newer than that edit (the note now holds it). */
export function dropDraft(root: string, path: string, upto = Infinity): void {
  const key = keyOf(root, path);
  const old = read(key);
  if (!old || old.gen > upto) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // nothing kept
  }
}

/** The note's draft to offer on opening; one the file already holds is forgotten. */
export function draftToOffer(root: string, path: string, diskText: string): Draft | null {
  const draft = read(keyOf(root, path));
  if (draft && draft.text === diskText) {
    dropDraft(root, path);
    return null;
  }
  return draft;
}

/** A note or folder was renamed or moved: its drafts (those below a folder too) follow it. */
export function moveDrafts(root: string, from: string, to: string): void {
  const base = keyOf(root, "");
  for (const key of draftKeys()) {
    if (!key.startsWith(base)) continue;
    const path = key.slice(base.length);
    const next = remapPath(path, from, to);
    if (next === path) continue;
    const d = read(key);
    try {
      localStorage.removeItem(key);
      if (d) localStorage.setItem(base + next, JSON.stringify(d));
    } catch {
      // left under the old name: offered if a note comes back there
    }
  }
}

/** Drops drafts kept longer than `maxAge` ago: note text should not stay in app data for ever. */
export function pruneDrafts(maxAge = DRAFT_MAX_AGE_MS, now = Date.now()): void {
  for (const key of draftKeys()) {
    const d = read(key);
    if (d && now - d.at <= maxAge) continue;
    try {
      localStorage.removeItem(key);
    } catch {
      // stays until the next look
    }
  }
}
