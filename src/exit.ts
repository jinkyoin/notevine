// 앱을 끝내는 모든 경로(종료, 업데이트 설치·재시작)가 함께 쓰는 저장 확인 (NFR-REL-01, FR-VLT-07).
import { editorsUnsaved, useApp } from "./store";
import { boardsUnsaved, canvasSavesSettled } from "./lib/canvasSaves";
import { closingSaves, closingSavesSettled } from "./lib/noteSaver";
import { createExits, flushBeforeQuit, type ExitDeps } from "./lib/quit";

export const exitDeps: ExitDeps = {
  flush: () =>
    flushBeforeQuit({
      flushEditor: () => useApp.getState().flushEditor(true),
      savesSettled: async () => void (await Promise.all([canvasSavesSettled(), closingSavesSettled()])),
    }),
  // All are asked: asking takes in a sheet cell or a board's card being written.
  unsaved: () => [editorsUnsaved(), boardsUnsaved(), closingSaves()].some(Boolean),
  lockInput: (on) => {
    useApp.setState({ exitLocked: on });
    document.body.inert = on; // also sheet cells and cards, which hold text of their own while written
  },
};

/** The one way of ending the app that is on. Every quit, install and restart goes through it. */
export let exits = createExits(exitDeps.lockInput);

/** Only for tests: an app that ended leaves its way of ending on. */
export function resetExitsForTest() {
  exits = createExits(exitDeps.lockInput);
}
