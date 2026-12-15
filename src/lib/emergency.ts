// 비상 보관 (P6, NFR-REL-01). 화면 한 영역이 렌더 예외로 무너질 때, 그 영역에 있던 편집기의 저장 안 된
// 글을 그 자리에서(동기로) 보관본(lib/drafts)에 남긴다. 편집기가 닫히며 하는 마지막 저장은 비동기라서,
// 쓰기가 늦거나 앱이 그 전에 닫히면 글이 남지 않을 수 있다. 보관본은 그 노트를 다시 열 때 되살릴지 묻는다.
//
// 순서: 예외 직후(렌더 단계) 열린 편집기의 글을 찍어 두고(snapshot), 오류 화면으로 바뀐 뒤(커밋 단계)
// 화면에서 떨어져 나간 편집기의 글만 보관한다(keepDetached). 다른 영역의 멀쩡한 편집기는 그대로 둔다.
import { keepDraft, nextGen } from "./drafts";

/** An open editor's unsaved text. */
export interface Unsaved {
  root: string;
  path: string;
  text: string;
  /** False once the editor is off the page (its area failed and was replaced). */
  connected(): boolean;
}

const editors = new Set<() => Unsaved | null>();

/** An editor tells how to read its unsaved text (null: all written); the returned function forgets it. */
export function registerOpenEditor(unsaved: () => Unsaved | null): () => void {
  editors.add(unsaved);
  return () => void editors.delete(unsaved);
}

/** The unsaved text of every open editor, now. Never throws. */
export function snapshotOpenEditors(): Unsaved[] {
  const out: Unsaved[] = [];
  for (const read of editors) {
    try {
      const u = read();
      if (u) out.push(u);
    } catch {
      // A broken editor must not stop the others from being read.
    }
  }
  return out;
}

/** A text that app data refused (full, none): it lives only here until kept, copied or given up. */
export interface Unkept {
  root: string;
  path: string;
  text: string;
}

const unkept = new Set<Unkept>();
const listeners = new Set<() => void>();
/** The list changed: the recovery notice (UnkeptNotice) and error screens draw again. */
function changed() {
  for (const fn of [...listeners]) fn();
}

/** Called whenever texts are added to or leave the list; returns the unsubscribe. */
export function onUnkeptChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** Every text only in memory, oldest first. */
export function unkeptList(): Unkept[] {
  return [...unkept];
}

/** True while `u` is still only in memory. */
export function isUnkept(u: Unkept): boolean {
  return unkept.has(u);
}

/** Holds a text neither the note, a copy nor app data could take (P4 reload conflict, P6). */
export function holdUnkept(u: Unkept): Unkept {
  const item = { root: u.root, path: u.path, text: u.text };
  unkept.add(item);
  changed();
  return item;
}

/**
 * Keeps the texts of editors no longer on the page. Ones app data refuses stay in memory
 * (`unkept`): the error screen shows them, and quitting asks first (lib/quit). Never throws.
 */
export function keepDetached(snapshot: Unsaved[]): { kept: number; unkept: Unkept[] } {
  let kept = 0;
  const left: Unkept[] = [];
  for (const u of snapshot) {
    let detached: boolean;
    try {
      detached = !u.connected();
    } catch {
      detached = true; // can't tell: better kept once too often
    }
    if (!detached) continue;
    const item: Unkept = { root: u.root, path: u.path, text: u.text };
    if (keepAgain(item)) kept++;
    else {
      unkept.add(item);
      left.push(item);
    }
  }
  if (left.length) changed();
  return { kept, unkept: left };
}

/** Tries app data again; true once the text is kept there (and no longer only in memory). */
export function keepAgain(u: Unkept): boolean {
  let ok = false;
  try {
    // "stale": a newer text of the note is kept already, which is no loss either.
    ok = keepDraft(u.root, u.path, u.text, nextGen()) !== "failed";
  } catch {
    ok = false;
  }
  if (ok && unkept.delete(u)) changed();
  return ok;
}

/** The user gave it up (answered the question). */
export function forgetUnkept(u: Unkept): void {
  if (unkept.delete(u)) changed();
}

/** Some text lives only in memory: quitting would lose it. */
export function hasUnkept(): boolean {
  return unkept.size > 0;
}
