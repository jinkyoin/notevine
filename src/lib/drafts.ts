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

/**
 * More texts kept for one note, beside its draft: ones that met it there when a note or folder was
 * moved onto its name. Each is kept apart (never merged or replaced) and offered on its own.
 */
const EXTRA = "\n~";
const extraKey = (main: string, n: number) => main + EXTRA + n;

/** A note's extra kept texts (see EXTRA), oldest edit first. */
export function extraDrafts(root: string, path: string): { key: string; draft: Draft }[] {
  const main = keyOf(root, path);
  return draftKeys()
    .filter((k) => k.startsWith(main + EXTRA))
    .map((key) => ({ key, draft: read(key) }))
    .filter((e): e is { key: string; draft: Draft } => !!e.draft)
    .sort((a, b) => a.draft.gen - b.draft.gen);
}

export function dropExtraDraft(key: string): void {
  if (!key.startsWith(PREFIX) || !key.includes(EXTRA)) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // stays, offered again
  }
}

/** Writes `raw` under `key` and reads it back: true only when it is really there. */
function writeChecked(key: string, raw: string): boolean {
  try {
    localStorage.setItem(key, raw);
    return localStorage.getItem(key) === raw;
  } catch {
    return false;
  }
}

/**
 * Keeps `text` for the note without replacing anything kept for it: a text kept already (as its
 * draft or beside it) counts as kept, a different one goes beside them as an extra (extraDrafts),
 * offered on its own when the note opens. For texts from elsewhere than the open editor's edits
 * (an error screen's rescue, lib/emergency): two of them, or one and the note's draft, are
 * different versions, and the newer must not quietly take the other's place.
 */
export function keepBeside(root: string, path: string, text: string, now = Date.now()): KeepResult {
  const main = keyOf(root, path);
  const held = [read(main), ...extraDrafts(root, path).map((e) => e.draft)];
  if (held.some((d) => d?.text === text)) return "kept";
  let n = 1;
  try {
    while (localStorage.getItem(extraKey(main, n)) !== null) n++;
  } catch {
    return "failed";
  }
  const raw = JSON.stringify({ text, at: now, gen: nextGen() } satisfies Draft);
  return writeChecked(extraKey(main, n), raw) ? "kept" : "failed";
}

/** Moves that could not be finished, retried on the next run (retryDraftMoves). */
const MOVES_KEY = "notevine.draft-moves";
export interface DraftMove {
  root: string;
  from: string;
  to: string;
}

function pendingMoves(): DraftMove[] {
  try {
    const v = JSON.parse(localStorage.getItem(MOVES_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((m) => m && typeof m.root === "string" && typeof m.from === "string" && typeof m.to === "string") : [];
  } catch {
    return [];
  }
}

function setPendingMoves(moves: DraftMove[]): void {
  try {
    if (moves.length) localStorage.setItem(MOVES_KEY, JSON.stringify(moves));
    else localStorage.removeItem(MOVES_KEY);
  } catch {
    // not remembered: the caller was told the move failed
  }
}

/**
 * A note or folder was renamed or moved: its drafts (those below a folder too) follow it. Each one is
 * written at its new place and checked before the old one goes, so a failed write loses nothing: the
 * draft stays under the old name, the move is remembered for the next run, and `failed` names it.
 * A draft already at the new place is never replaced: the moved one is kept beside it (extraDrafts).
 */
export function moveDrafts(root: string, from: string, to: string): { failed: string[] } {
  const base = keyOf(root, "");
  const failed: string[] = [];
  // A move still to be retried into what moves now goes to the new place instead.
  const waiting = pendingMoves();
  const followed = waiting.map((m) => (viewKey(m.root, "") === viewKey(root, "") ? { ...m, to: remapPath(m.to, from, to) } : m));
  if (JSON.stringify(followed) !== JSON.stringify(waiting)) setPendingMoves(followed);
  for (const key of draftKeys()) {
    if (!key.startsWith(base)) continue;
    const rest = key.slice(base.length);
    const cut = rest.indexOf(EXTRA);
    const path = cut < 0 ? rest : rest.slice(0, cut);
    const next = remapPath(path, from, to);
    if (next === path) continue;
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      raw = null;
    }
    if (raw === null) continue;
    const main = base + next;
    let target = main;
    let taken = cut >= 0;
    try {
      taken = taken || localStorage.getItem(main) !== null;
    } catch {
      taken = true;
    }
    if (taken) {
      let n = 1;
      try {
        while (localStorage.getItem(extraKey(main, n)) !== null) n++;
      } catch {
        // tried below; a failed write is reported
      }
      target = extraKey(main, n);
    }
    if (!writeChecked(target, raw)) {
      failed.push(path);
      continue;
    }
    try {
      localStorage.removeItem(key);
    } catch {
      // both places hold it: the new one is offered there, the old one where the note was
    }
  }
  if (failed.length) setPendingMoves([...pendingMoves(), { root, from, to }]);
  return { failed };
}

/** Finishes moves that failed before (remembered ones, or those given). Run once a run. */
export function retryDraftMoves(moves: DraftMove[] = pendingMoves()): void {
  if (!moves.length) return;
  setPendingMoves([]);
  for (const m of moves) moveDrafts(m.root, m.from, m.to); // a move failing again is remembered again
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
