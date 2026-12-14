// 저장하지 못한 캔버스 변경의 보관 (FR-VLT-07, NFR-REL-01). 보드의 노트 폴더가 닫혀 쓰지 못한 변경을
// 노트 초안(drafts)처럼 앱 데이터(웹뷰 저장소)에 두어, 앱을 껐다 켜도 남는다. 그 폴더가 다시 열리면
// 보드 옆에 사본으로 저장하고, 사본이 만들어진 뒤에만 지운다.
import { viewKey } from "./vaultMemory";

export interface KeptBoard {
  id: string;
  /** The note folder the board belongs to, and its path there. */
  root: string;
  path: string;
  text: string;
  /** When it was kept (ms). */
  at: number;
}

const KEY = "notevine.kept-boards";
/** Ones app data refused (full, none): kept for this run only, the caller says so. */
let memory: KeptBoard[] = [];
let seq = 0;

function stored(): KeptBoard[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v)
      ? v.filter((k) => k && typeof k.id === "string" && typeof k.root === "string" && typeof k.path === "string" && typeof k.text === "string")
      : [];
  } catch {
    return [];
  }
}

/** Writes the list and reads it back: true only when it is really there. */
function store(list: KeptBoard[]): boolean {
  try {
    if (!list.length) {
      localStorage.removeItem(KEY);
      return localStorage.getItem(KEY) === null;
    }
    const raw = JSON.stringify(list);
    localStorage.setItem(KEY, raw);
    return localStorage.getItem(KEY) === raw;
  } catch {
    return false;
  }
}

/** kept: in app data, there after a restart. memory: app data refused it, gone when the app quits. */
export function keepBoard(root: string, path: string, text: string, at = Date.now()): "kept" | "memory" {
  const k: KeptBoard = { id: `${at}-${++seq}-${Math.random().toString(36).slice(2, 8)}`, root, path, text, at };
  if (store([...stored(), k])) return "kept";
  memory.push(k);
  return "memory";
}

/** True while a kept board is only in memory: quitting now loses it, so the quit asks first. */
export function hasUnstoredBoards(): boolean {
  return memory.length > 0;
}

/** The folder's kept boards, oldest first. */
export function keptBoardsOf(root: string): KeptBoard[] {
  const mine = viewKey(root, "");
  return [...stored(), ...memory].filter((k) => viewKey(k.root, "") === mine).sort((a, b) => a.at - b.at);
}

/** Forgets a kept board (its copy is saved). False: app data still holds it. */
export function dropKeptBoard(id: string): boolean {
  memory = memory.filter((k) => k.id !== id);
  const list = stored();
  if (!list.some((k) => k.id === id)) return true;
  return store(list.filter((k) => k.id !== id));
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The folder and name of the copy: "보드 (저장 못 한 변경 2026-12-14 1830)" beside the board. */
export function copyName(k: Pick<KeptBoard, "path" | "at">): { dir: string; name: string } {
  const slash = k.path.lastIndexOf("/");
  const dir = slash < 0 ? "" : k.path.slice(0, slash);
  const stem = k.path.slice(slash + 1).replace(/\.canvas$/i, "");
  const d = new Date(k.at);
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
  return { dir, name: `${stem} (저장 못 한 변경 ${stamp})` };
}

export interface RecoverDeps {
  /** Makes a board holding `text` in one write; throws `{ code: "already_exists" }` for a taken name. */
  create(dir: string, name: string, text: string): Promise<string>;
  /** True while the folder is still the one open. */
  isOpen(): boolean;
  saved(path: string): void | Promise<void>;
  failed(e: unknown): void;
}

/** How many numbered names are tried before giving up (as for kept notes). */
const MAX_TRIES = 50;

/**
 * Saves every kept board of `root` as a new board beside it. Each is forgotten only once its copy
 * is made; one that fails stays kept and is tried again the next time the folder opens. Run it in
 * the board save queue, so a folder switch or quit waits for it.
 */
export async function saveKeptBoards(root: string, deps: RecoverDeps): Promise<void> {
  for (const k of keptBoardsOf(root)) {
    const { dir, name } = copyName(k);
    try {
      let path: string | null = null;
      for (let n = 1; !path; n++) {
        if (!deps.isOpen()) return; // another folder is open: kept for next time
        path = await deps.create(dir, n > 1 ? `${name} ${n}` : name, k.text).catch((e: { code?: string }) => {
          if (e?.code !== "already_exists" || n >= MAX_TRIES) throw e;
          return null; // a board of that name is there: try the next number
        });
      }
      dropKeptBoard(k.id);
      await deps.saved(path);
    } catch (e) {
      deps.failed(e);
    }
  }
}
