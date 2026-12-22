// 캔버스 저장 대기열: 모든 보드 저장을 차례로 실행한다. 노트 폴더를 바꾸기 전에 남은 저장이
// 끝나기를 기다릴 수 있게 store와 CanvasView가 함께 쓴다(FR-VLT-07). store가 지연 로드되는
// CanvasView를 불러오지 않도록 따로 둔다.

let chain: Promise<void> = Promise.resolve();
/** Board saves queued or running. */
let queued = 0;
/** Board saves that could not be written, since the app started. */
let failures = 0;

/** A board on screen, for a quit: closing the app must not lose its changes. */
export interface ShownBoard {
  /** True while it has changes no save has taken yet; takes in the card being written first. */
  unsaved(): boolean;
  /** Its last save could not be written. */
  failed(): boolean;
}
const shown = new Set<ShownBoard>();

/** A board comes on screen; the returned function takes it off. */
export function registerBoard(board: ShownBoard): () => void {
  shown.add(board);
  return () => void shown.delete(board);
}

/** True while a board's changes are not on disk: not saved yet, or their save still on its way. */
export function boardsUnsaved(): boolean {
  return [...shown].some((b) => b.unsaved()) || queued > 0;
}

/** True when the board on screen could not be saved. */
export function boardsFailed(): boolean {
  return [...shown].some((b) => b.failed());
}

/**
 * How many board saves have failed so far. A closed board tells nobody else (`boardsFailed` is about
 * those on screen): a higher number after waiting for the saves means one of them did.
 */
export function canvasSaveFailures(): number {
  return failures;
}

/** Runs `save` after every board save already queued. `save` gives false when it could not write the board. */
export function queueCanvasSave(save: () => Promise<void | boolean>): Promise<void> {
  queued++;
  const run = chain
    .then(save)
    .then((ok) => void (ok === false && failures++))
    .finally(() => queued--);
  chain = run.catch(() => {});
  return run;
}

/** Settles when no board save is on its way, also ones queued while it waited. */
export async function canvasSavesSettled(): Promise<void> {
  let seen: Promise<void>;
  do {
    seen = chain;
    await seen;
  } while (seen !== chain);
}
