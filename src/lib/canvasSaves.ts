// 캔버스 저장 대기열: 모든 보드 저장을 차례로 실행한다. 노트 폴더를 바꾸기 전에 남은 저장이
// 끝나기를 기다릴 수 있게 store와 CanvasView가 함께 쓴다(FR-VLT-07). store가 지연 로드되는
// CanvasView를 불러오지 않도록 따로 둔다.

let chain: Promise<void> = Promise.resolve();

/** Runs `save` after every board save already queued; the result is that save's. */
export function queueCanvasSave(save: () => Promise<void>): Promise<void> {
  const run = chain.then(save);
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
