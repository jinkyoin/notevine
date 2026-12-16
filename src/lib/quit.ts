// 끝내기 전에 저장을 확인한다. 저장하지 못한 편집이 있으면 바로 끝내지 않는다:
// 풀린 상태에서는 묻고, 잠긴 상태에서는 보류한다 (NFR-SEC-04).
import { boardsFailed } from "./canvasSaves";
import { hasUnstoredBoards } from "./keptBoards";
import { hasUnkept } from "./emergency";

/** How long ending the app waits for saves in all, before it counts them as failed. */
export const EXIT_WAIT_MS = 10_000;
/** Between two rounds of saving, so a round that ends at once can't keep the window busy. */
const ROUND_GAP_MS = 20;

export interface ExitDeps {
  /** Saves the open notes; false (or a throw) means something could not be saved. */
  flush(): Promise<boolean | void>;
  /** Something is not on disk now: typed while `flush` waited, or a save still on its way. */
  unsaved(): boolean;
  /** Takes no more typing (true), or takes it again. */
  lockInput(on: boolean): void;
}

/** The result of `p`; false when it fails or takes longer than `ms`. */
function within(p: Promise<boolean | void>, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    void p.then(
      (r) => r !== false,
      () => false,
    ).then((r) => {
      clearTimeout(timer);
      resolve(r);
    });
  });
}

/** Ends the app. No typing from here on, unless ending fails. */
async function exitNow(d: ExitDeps, exit: () => Promise<void>): Promise<void> {
  d.lockInput(true);
  try {
    await exit();
  } catch (e) {
    d.lockInput(false);
    throw e;
  }
}

/**
 * Saves until nothing is unsaved, then ends the app with `exit`. A save may wait seconds for a file
 * another program holds, and the user types on meanwhile: one flush is not enough. The last look
 * for unsaved text, the lock and the call of `exit` are one synchronous step, so nothing can be
 * typed in between. False: something could not be saved, or not within EXIT_WAIT_MS (a file locked
 * for good, a user who keeps typing); `exit` was not called and the app goes on as it was.
 */
export async function exitWhenSaved(d: ExitDeps, exit: () => Promise<void>): Promise<boolean> {
  const until = Date.now() + EXIT_WAIT_MS;
  for (let left = EXIT_WAIT_MS; left > 0; left = until - Date.now()) {
    if (!(await within(d.flush(), left))) return false;
    if (!d.unsaved()) {
      // Kept only in memory, as app data refused it: a board (FR-VLT-07) or an editor's text (P6).
      if (hasUnstoredBoards() || hasUnkept()) return false;
      await exitNow(d, exit);
      return true;
    }
    await new Promise((r) => setTimeout(r, ROUND_GAP_MS));
  }
  return false;
}

export interface QuitDeps extends ExitDeps {
  locked(): boolean;
  /** Asks whether to quit and lose the unsaved edits. */
  confirmDiscard(): Promise<boolean>;
  /** Tells, over the lock screen, that the app did not quit. */
  holdLocked(): Promise<void>;
  destroy(): Promise<void>;
}

/** One quit at a time: a second request while one is deciding does nothing. */
export function createQuit(deps: QuitDeps): () => Promise<"quit" | "held" | "busy"> {
  let busy = false;
  return async () => {
    if (busy) return "busy";
    busy = true;
    try {
      if (await exitWhenSaved(deps, () => deps.destroy())) return "quit";
      if (deps.locked()) {
        await deps.holdLocked();
        return "held";
      }
      if (!(await deps.confirmDiscard())) return "held";
      await exitNow(deps, () => deps.destroy());
      return "quit";
    } finally {
      busy = false;
    }
  };
}

export interface QuitFlushDeps {
  /** Saves the open notes (flushEditor). */
  flushEditor(): Promise<boolean | void>;
  /** Saves on their way of boards (a kept board's copy too) and of closed editors. */
  savesSettled(): Promise<void>;
}

/**
 * One round of saving before the app ends: notes, then boards (FR-VLT-07). False: one could not be
 * saved.
 */
export async function flushBeforeQuit(d: QuitFlushDeps): Promise<boolean> {
  const saved = await d.flushEditor();
  await d.savesSettled();
  return saved !== false && !boardsFailed();
}
