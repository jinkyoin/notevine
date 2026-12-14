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

  const save = (force = false): Promise<boolean> => {
    const text = deps.text();
    if (text === null || (!dirty && !force)) return saving;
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
      return last;
    },
  };
}
