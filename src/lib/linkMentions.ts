// 링크 안 된 언급을 링크로 바꾼다 (FR-LNK-08·10): 백링크 패널(SCR-07)과 연결 후보 창(SCR-32)이 같이 쓴다.
// 편집기에 열린 노트는 그 편집기 글에 넣고(저장은 편집기가), 닫힌 노트는 백엔드가 파일을 다시 확인해 쓴다.
import { api, type Mention } from "../api";
import { useApp } from "../store";
import { liveEditors } from "./liveEditors";
import { closingSaves, closingSavesSettled } from "./noteSaver";
import { tx } from "../i18n";

export interface LinkResult {
  linked: number;
  skipped: number;
  /** Notes that could not be changed, some with why. */
  failed: string[];
}

/** Whether `text` has fewer of the links of `list` than `written`, the text put on disk with them. */
function lacksLinks(text: string, written: string, list: Mention[]): boolean {
  const count = (s: string, link: string) => s.split(link).length - 1;
  return [...new Set(list.map((m) => m.link))].some((link) => count(text, link) < count(written, link));
}

/**
 * Links `items`, mentions of the note `path` listed in note folder `root`. `here`: whether the
 * screen that asked and its folder are still there; once not, it stops with `vault_changed`.
 */
export async function linkMentionsOf(root: string, path: string, items: Mention[], withShort: boolean, here: () => boolean): Promise<LinkResult> {
  const changed = { code: "vault_changed", message: "" };
  const asked = (list: Mention[]) => list.map(({ path, line, at, text }) => ({ path, line, at, text }));
  const byNote = new Map<string, Mention[]>();
  for (const m of items) byNote.set(m.path, [...(byNote.get(m.path) ?? []), m]);
  let linked = 0;
  let skipped = 0;
  const failed: string[] = [];
  const told: string[] = [];
  try {
    /**
     * Puts the links into every editor showing `note` (both panes), not on disk: what is typed
     * meanwhile and saves on their way stay the editors', and Ctrl+Z takes the links back.
     * All or none: an editor left without them would write its text back over the others'.
     * `written`: the text a disk write just put in the note, for an editor opened meanwhile. Its
     * links were counted already; what is left to say is that they will not last.
     */
    const inEditors = async (note: string, list: Mention[], written?: string): Promise<void> => {
      const count = written === undefined;
      // The text before goes into the history first, as for a note changed on disk.
      if (count) {
        for (const e of liveEditors(root, note)) {
          if (!(await e.save(true))) {
            skipped += list.length;
            failed.push(note);
            return;
          }
        }
      }
      // Typing (or a pane opening) between asking and putting it in: ask again.
      for (let tries = 0; tries < 3; tries++) {
        if (!here()) throw changed;
        const editors = liveEditors(root, note);
        const before = editors.map((e) => e.text());
        if (!editors.length || before.some((t) => t === null)) break;
        const plans = await Promise.all(before.map((t) => api.linkMentionsText(root, path, t!, asked(list), withShort)));
        if (!here()) throw changed;
        const now = liveEditors(root, note);
        if (now.length !== editors.length || now.some((e, i) => e !== editors[i] || e.text() !== before[i])) continue;
        if (plans.some((r) => r.linked !== plans[0].linked)) break; // a mention typed over in one pane only
        editors.forEach((e, i) => e.replace(before[i]!, plans[i].text));
        if (count) {
          linked += plans[0].linked;
          skipped += plans[0].skipped;
        }
        if (plans[0].linked) for (const e of editors) await e.save(true);
        // Lines added above a mention, or the mention changed: not found where it was listed, and
        // the editor's next save takes its link out. (Skipped alone says little: an editor that
        // read the new text skips all of them too, as links.)
        if (!count && plans.some((r) => r.skipped && lacksLinks(r.text, written, list)))
          failed.push(tx("{0}(그사이 고친 글이라 편집기 글에 일부 링크를 넣지 못했습니다. 다시 바꾸기를 누르세요)", note));
        return;
      }
      if (count) {
        skipped += list.length;
        return;
      }
      if (!liveEditors(root, note).length) {
        // Closed again: what its last save left on disk tells whether the links are still there.
        await closingSavesSettled();
        if (!here()) throw changed;
        if (liveEditors(root, note).length) return inEditors(note, list, written); // and opened again
        const left = await api.readNote(note).catch(() => null);
        if (!here()) throw changed;
        if (left === null) failed.push(note);
        else if (lacksLinks(left, written, list))
          failed.push(tx("{0}(편집기를 닫을 때 저장한 글에 링크가 빠졌습니다. 다시 바꾸기를 누르세요)", note));
        return;
      }
      // A repair that kept meeting typing: the note on disk has the links, the editor's text
      // doesn't, and its next save would take them out. Said, not left silent.
      failed.push(tx("{0}(입력 중이라 편집기 글에는 넣지 못했습니다. 다시 바꾸기를 누르세요)", note));
    };

    const todo = new Map(byNote);
    while (todo.size) {
      for (const [note, list] of [...todo]) {
        if (!liveEditors(root, note).length) continue;
        todo.delete(note);
        await inEditors(note, list);
      }
      if (!todo.size) break;
      // A closed editor's last save may still be on its way: the backend reads the note after it.
      await closingSavesSettled();
      if (!here()) throw changed;
      // Sorted again after every wait: a note opened meanwhile goes through its editor.
      if ([...todo.keys()].some((note) => liveEditors(root, note).length)) continue;
      const sent = new Map(todo);
      todo.clear();
      const r = await api.linkMentions(root, path, asked([...sent.values()].flat()), withShort);
      linked += r.linked;
      skipped += r.skipped;
      failed.push(...r.failed);
      told.push(...r.notes);
      // An editor that opened one of these notes while the request ran may hold the text from
      // before the write (and typing since): the same links go into it too, so its next save
      // keeps them. One that read the new text finds nothing to change.
      // One already closed again may still be saving.
      for (const [i, note] of r.notes.entries()) {
        if (liveEditors(root, note).length || closingSaves()) await inEditors(note, sent.get(note) ?? [], r.texts[i]);
      }
    }
  } finally {
    // The app's own write: the watcher stays quiet, so an editor that opened one of the notes
    // meanwhile is told directly (it reads it again, or its next save meets the change).
    if (told.length && useApp.getState().vault?.root === root)
      useApp.setState({ externalSeq: useApp.getState().externalSeq + 1, externalPaths: told });
    if (linked) useApp.getState().noteSaved();
  }
  return { linked, skipped, failed };
}
