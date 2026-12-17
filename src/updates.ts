// 앱 업데이트. 받은 파일은 서명을 확인한 뒤에만 설치된다(공개키는 tauri.conf.json).
// 인터넷에 접속하는 기능이므로 사용자가 누르거나 켰을 때만 확인한다(NFR-SEC-02).
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { errorMessage } from "./api";
import { useApp } from "./store";
import { exitDeps, exits } from "./exit";
import { exitWhenSaved } from "./lib/quit";
import { tx } from "./i18n";

/** Looks for a new version and offers it. `quiet`: at start-up, says nothing unless there is one. */
export async function checkForUpdate(quiet: boolean): Promise<void> {
  const { toast, ask, flushEditor } = useApp.getState();
  try {
    const update = await check();
    if (!update) {
      if (!quiet) toast(tx("최신 버전입니다"));
      return;
    }
    const notes = update.body?.trim() ? `\n\n${update.body.trim()}` : "";
    const ok = await ask(tx("새 버전 {0}", update.version), tx("지금 받아 설치하고 Notevine을 다시 시작할까요?{0}", notes), tx("설치"));
    if (!ok) return;
    const notSaved = () => toast(tx("저장하지 못한 편집이 있어 업데이트를 설치하지 않았습니다"), "error");
    // Installing restarts the app: unsaved edits would be lost. Not worth a download if they can't be saved now.
    if ((await flushEditor()) === false) return notSaved();
    toast(tx("업데이트를 받는 중입니다…"));
    await update.download();
    // The user may quit during the download: then this waits, and runs only if that quit failed.
    const result = await exits.run("update", async () => {
      // On Windows the installer ends the app from inside install(), so what was typed during the
      // download is saved before it.
      if (!(await exitWhenSaved(exitDeps, () => update.install()))) {
        notSaved();
        return "failed";
      }
      // Elsewhere it comes back, and the app ends with the restart: checked again.
      exitDeps.lockInput(false);
      let restarting = false;
      const saved = await exitWhenSaved(exitDeps, async () => {
        // Asked to quit meanwhile: the app ends, and does not come back by itself.
        if (exits.quitWaiting()) return;
        restarting = true;
        await relaunch();
      });
      if (restarting) return "quit";
      if (saved) toast(tx("업데이트를 설치했습니다. 다음에 앱을 켤 때 적용됩니다"));
      else toast(tx("업데이트를 설치했지만 저장하지 못한 편집이 있어 다시 시작하지 않았습니다. 저장한 뒤 앱을 다시 시작하세요"), "error");
      return "failed";
    });
    if (result === "held") toast(tx("종료를 확인하는 중이어서 업데이트를 설치하지 않았습니다. 업데이트를 다시 확인하면 설치할 수 있습니다"));
    void update.close().catch(() => {}); // lets the downloaded file go
  } catch (e) {
    if (!quiet) toast(tx("업데이트를 확인하지 못했습니다: {0}", errorMessage(e)), "error");
  }
}
