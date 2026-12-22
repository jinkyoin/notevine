// SCR-04 편집기의 저장 큐 (NFR-REL-01). 쓰기는 한 번에 하나씩 차례로 하고, 편집마다 세대(gen)를 매겨
// 저장 실패·"저장하지 않고 진행"·편집기 닫힘이 겹쳐도 가장 새 글이 노트나 보관본(drafts)에 남게 한다.
import { nextGen, type KeepResult } from "./drafts";

export interface SaverDeps {
  /** The editor's text now; null while it has none (still loading). */
  text(): string | null;
  /** Writes the text to the note; throws when it could not. */
  write(text: string, force: boolean): Promise<void>;
  /** Keeps text of edit `gen` aside (drafts). */
  keep(text: string, gen: number): KeepResult;
  /** The note now holds edit `gen`: a kept text no newer than it can go. */
  drop(gen: number): void;
  state(s: "saving" | "saved" | "error"): void;
  /** A write failed (tell the user). */
  failed(e: unknown): void;
}

export interface Saver {
  /** The text changed by the user. */
  edited(): void;
  /** Writes unsaved edits (all, with `force`). False: they could not be written. */
  save(force?: boolean): Promise<boolean>;
  /** Edits not yet on disk, or a write still running. */
  pending(): boolean;
  readonly dirty: boolean;
  /** Another save waits behind the running write: it holds text of its own, not yet on disk. */
  readonly queued: boolean;
  readonly disposed: boolean;
  /**
   * The user goes on without saving: the text is kept aside and no longer counts as unsaved.
   * False: it could not be kept either, so it stays unsaved (and the user must not lose it).
   */
  discard(): boolean;
  /** A kept text was put back in: it stays kept until a write of it lands. */
  restored(): void;
  /** The editor goes away: a last write; if that fails, the text is kept aside. */
  dispose(): Promise<boolean>;
  /**
   * Holds every save from now on (they wait, nothing is written) until the returned function is
   * called. While the note is read again after another program changed it, the backend already
   * counts the disk text as the note's own: a write then would overwrite it without a conflict (P4).
   * Saves asked meanwhile run on release ("write"), with the editor's text as it is then. "clean":
   * the edits held went elsewhere (a conflict copy, a draft) and must not be written over the note.
   * "failed": they must not be written over the note either, and found no other place on disk or
   * in app data: the saves waiting report failure (false).
   */
  hold(): (how?: "write" | "clean" | "failed") => void;
}

/** Last saves of closed editors still on their way. Their editors are gone: only this list knows them. */
const closing = new Set<Promise<boolean>>();

/** True while a closed editor's text is neither in its note nor kept aside yet. */
export function closingSaves(): boolean {
  return closing.size > 0;
}

/**
 * Settles when no closed editor's save is on its way, also ones closed while it waited.
 * False: one of them could not be written.
 */
export async function closingSavesSettled(): Promise<boolean> {
  let ok = true;
  while (closing.size) ok = (await Promise.all(closing)).every(Boolean) && ok;
  return ok;
}

export function createSaver(deps: SaverDeps): Saver {
  let dirty = false;
  let disposed = false;
  let writing = 0;
  /** The edit the editor holds now. */
  let gen = 0;
  /** Edits up to this one were kept aside by discard: their failed writes don't count any more. */
  let keptGen = -1;
  /** A restored text's edit: its kept copy goes once a write of it (or later) lands. */
  let restoreGen: number | null = null;
  let saving: Promise<boolean> = Promise.resolve(true);
  /** Open holds (see hold). */
  let holds = 0;
  /** A save was asked while held: with force if any was. Null: none. */
  let heldForce: boolean | null = null;
  let heldWaiting: ((ok: boolean) => void)[] = [];
  /** A hold was released as "failed": the saves waiting report failure. */
  let heldFailed = false;

  const save = (force = false): Promise<boolean> => {
    const text = deps.text();
    if (text === null || (!dirty && !force)) return saving;
    if (holds > 0) {
      heldForce = heldForce === true || force;
      return new Promise<boolean>((resolve) => heldWaiting.push(resolve));
    }
    const mine = gen;
    dirty = false;
    writing++;
    deps.state("saving");
    saving = saving
      .then(() => deps.write(text, force))
      .then(() => {
        if (restoreGen !== null && mine >= restoreGen) {
          deps.drop(mine);
          restoreGen = null;
        }
        if (!disposed && !dirty) deps.state("saved");
        return true;
      })
      .catch((e) => {
        deps.failed(e);
        deps.state("error");
        // Kept aside already (or a newer edit was): this old failure changes nothing.
        if (mine > keptGen) {
          dirty = true;
          // The editor is gone: the text lives on only as a draft (an older one never replaces a newer).
          if (disposed) deps.keep(text, mine);
        }
        return false;
      })
      .finally(() => writing--);
    return saving;
  };

  return {
    edited() {
      dirty = true;
      gen = nextGen();
    },
    save,
    pending: () => dirty || writing > 0,
    get dirty() {
      return dirty;
    },
    get queued() {
      return writing > 1;
    },
    get disposed() {
      return disposed;
    },
    discard() {
      const text = deps.text();
      if (dirty && text !== null) {
        if (deps.keep(text, gen) === "failed") return false;
        dirty = false;
      }
      keptGen = gen;
      // The failed write before this is settled by the choice: a flush now reports saved.
      saving = saving.then(() => true);
      return true;
    },
    restored() {
      restoreGen = gen;
    },
    dispose() {
      const last = save();
      disposed = true;
      closing.add(last);
      void last.finally(() => closing.delete(last));
      return last;
    },
    hold() {
      holds++;
      let released = false;
      return (how = "write") => {
        if (released) return;
        released = true;
        if (how !== "write") {
          dirty = false;
          if (heldForce !== null) heldForce = false;
        }
        if (how === "failed") heldFailed = true;
        if (--holds > 0) return;
        const failed = heldFailed;
        heldFailed = false;
        if (heldForce === null) return;
        const force = heldForce;
        const waiting = heldWaiting;
        heldForce = null;
        heldWaiting = [];
        if (failed) {
          deps.state("error");
          for (const resolve of waiting) resolve(false);
          return;
        }
        const done = save(force);
        for (const resolve of waiting) void done.then(resolve);
      };
    },
  };
}
