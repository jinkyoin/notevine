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

/** Ends the app. No typing from here on; if ending fails, createExits takes the lock off. */
function exitNow(d: ExitDeps, exit: () => Promise<void>): Promise<void> {
  d.lockInput(true);
  return exit();
}

/**
 * How a way of ending the app came out. quit: the app is ending. held: the user was told or asked,
 * and it stays open. failed: it could not end.
 */
export type ExitResult = "quit" | "held" | "failed";
export type ExitKind = "quit" | "update";

export interface Exits {
  /**
   * Runs `job` when no other way of ending the app is on, else after that one. More requests of a
   * kind already waiting are the same request: they come back as "held" at once.
   */
  run(kind: ExitKind, job: () => Promise<ExitResult>): Promise<ExitResult>;
  /** The user asked to quit while another way of ending is on. */
  quitWaiting(): boolean;
}

/**
 * The app ends one way at a time: quitting (tray, window) or an update (its installer, then the
 * restart). Only the one that is on has typing locked, and the lock goes off when it comes back
 * without ending the app. Then the one waiting starts from its own check for unsaved text, a quit
 * before an update. Nothing starts after "held": the user just chose to stay, and what was asked
 * before that answer is settled by it.
 */
export function createExits(lockInput: (on: boolean) => void): Exits {
  let on = false;
  const waiting = new Map<ExitKind, { start(): void; drop(): void }>();

  const take = async (job: () => Promise<ExitResult>): Promise<ExitResult> => {
    on = true;
    let result: ExitResult = "failed";
    try {
      result = await job();
      return result;
    } finally {
      // While the app is ending nothing else starts, and typing stays locked.
      if (result !== "quit") {
        lockInput(false);
        on = false;
        if (result === "held") {
          const dropped = [...waiting.values()];
          waiting.clear();
          for (const w of dropped) w.drop();
        } else {
          const kind = waiting.has("quit") ? "quit" : "update";
          const next = waiting.get(kind);
          waiting.delete(kind);
          next?.start();
        }
      }
    }
  };

  return {
    run(kind, job) {
      if (!on) return take(job);
      if (waiting.has(kind)) return Promise.resolve("held");
      return new Promise((resolve, reject) => {
        waiting.set(kind, { start: () => void take(job).then(resolve, reject), drop: () => resolve("held") });
      });
    },
    quitWaiting: () => waiting.has("quit"),
  };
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

/** The quit from the tray or the window; run it through createExits. */
export function createQuit(deps: QuitDeps): () => Promise<"quit" | "held"> {
  return async () => {
    if (await exitWhenSaved(deps, () => deps.destroy())) return "quit";
    if (deps.locked()) {
      await deps.holdLocked();
      return "held";
    }
    if (!(await deps.confirmDiscard())) return "held";
    await exitNow(deps, () => deps.destroy());
    return "quit";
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
