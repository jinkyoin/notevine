// 웹 그림을 첨부로 받기 (FR-ATT-06, SCR-04): 고른 웹 그림을 받아 첨부 폴더에 저장하고 링크를
// 첨부로 바꾼다. 사용자가 고를 때만 받는다. 받지 못한 그림은 링크를 그대로 두고 이유를 알린다.
import { api, errorMessage } from "./api";
import { tx } from "./i18n";
import { findWebImages, replaceSaved, type WebImage } from "./lib/webImages";
import { useApp } from "./store";

/** The note being changed: its text, whether it is still the same note, and an undoable edit. */
export interface EditTarget {
  text(): string;
  alive(): boolean;
  apply(fn: (text: string) => string): void;
}

/** At most this many pictures a run (like the web clip); running again takes the rest. */
export const MAX_PER_RUN = 50;
const WORKERS = 4;

export interface FetchOptions {
  /** The user already agreed to an address without https (the paste question said so). */
  allowHttp?: boolean;
}

/** The open note in the main editor (command palette). */
export function openNoteTarget(): EditTarget | null {
  const st = useApp.getState();
  const path = st.openPath;
  const edit = st.editText;
  if (!path || !/\.md$/i.test(path) || !st.editorApi) return null;
  return {
    text: () => {
      let text = "";
      edit((t) => ((text = t), null));
      return text;
    },
    alive: () => useApp.getState().openPath === path && useApp.getState().editText === edit,
    apply: (fn) => void edit((t) => fn(t)),
  };
}

/** Command: all web pictures of the open note. */
export async function fetchAllWebImages(): Promise<void> {
  const target = openNoteTarget();
  const toast = useApp.getState().toast;
  if (!target) return;
  const images = findWebImages(target.text());
  if (!images.length) {
    toast(tx("이 노트에는 웹 주소로 넣은 그림이 없습니다. 그림 주소를 노트에 붙여 넣으면 첨부로 받을 수 있습니다"));
    return;
  }
  await fetchWebImages(images, target);
}

let busy = false;

/** Fetches the pictures of `targets` and points them at the saved attachments. */
export async function fetchWebImages(targets: WebImage[], edit: EditTarget, opts: FetchOptions = {}): Promise<void> {
  const st = useApp.getState();
  if (busy) {
    st.toast(tx("웹 그림을 받는 중입니다. 끝난 뒤 다시 해 보세요"), "error");
    return;
  }
  // The note folder and attachments folder of this run, fixed at its start: a picture is
  // never saved into a note folder opened later (the backend checks the root again).
  const root = st.vault?.root;
  const folder = st.config.attachment_folder;
  if (!root) return;
  const sameSpot = () => useApp.getState().vault?.root === root && edit.alive();
  let urls = [...new Set(targets.map((t) => t.url))];
  let skippedHttp = 0;
  const http = urls.filter((u) => /^http:/i.test(u));
  let allowHttp = !!opts.allowHttp;
  if (http.length && !allowHttp) {
    const one = urls.length === 1;
    const choice = await st.askChoice(
      tx("보안 연결(https)이 아닌 주소입니다"),
      one
        ? tx("이 그림은 암호화되지 않은 연결(http)로 받게 됩니다. 중간에서 바뀔 수 있습니다. 그래도 받을까요?")
        : tx("그림 {0}개는 암호화되지 않은 연결(http)로 받게 됩니다. 중간에서 바뀔 수 있습니다. 그래도 받을까요?", http.length),
      tx("받기"),
      one ? tx("그만두기") : tx("https 그림만 받기"),
    );
    if (!choice || (one && choice === "alt")) return;
    if (choice === "ok") allowHttp = true;
    else {
      skippedHttp = http.length;
      urls = urls.filter((u) => !/^http:/i.test(u));
    }
  }
  const later = Math.max(0, urls.length - MAX_PER_RUN);
  urls = urls.slice(0, MAX_PER_RUN);
  if (!urls.length) return;
  if (!sameSpot()) {
    useApp.getState().toast(tx("그사이 노트나 노트 폴더가 바뀌어 그림을 받지 않았습니다"), "error");
    return;
  }

  busy = true;
  let stopped = 0;
  const saved = new Map<string, string>();
  const failed = new Map<string, string>();
  try {
    if (urls.length > 1) st.toast(tx("웹 그림 {0}개를 받는 중입니다…", urls.length));
    const queue = [...urls];
    const work = async () => {
      while (queue.length) {
        // Checked before each picture: the rest stop once the note or note folder changed.
        if (!sameSpot()) {
          stopped += queue.length;
          queue.length = 0;
          return;
        }
        const url = queue.shift()!;
        try {
          saved.set(url, await api.fetchWebImage(url, folder, allowHttp, root));
        } catch (e) {
          failed.set(url, errorMessage(e));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(WORKERS, urls.length) }, work));
  } finally {
    busy = false;
  }

  const toast = useApp.getState().toast;
  if (stopped) toast(tx("그사이 노트나 노트 폴더가 바뀌어 그림 {0}개는 받지 않았습니다", stopped), "error");
  if (saved.size) void useApp.getState().refreshTree();
  let missing = 0;
  if (saved.size) {
    if (sameSpot()) {
      edit.apply((text) => {
        const r = replaceSaved(text, targets, saved);
        missing = r.missing.length;
        return r.text;
      });
    } else {
      toast(tx("그사이 다른 노트로 바뀌어 링크는 그대로 두었습니다 · 받은 그림은 {0}에 있습니다", [...saved.values()][0]), "error");
      return;
    }
  }
  if (saved.size === 1 && urls.length === 1) toast(tx("그림을 첨부로 받았습니다 · {0}", [...saved.values()][0]));
  else if (saved.size) toast(tx("웹 그림 {0}개를 첨부로 받았습니다", saved.size));
  if (failed.size === 1) toast(tx("그림을 받지 못해 링크를 그대로 두었습니다: {0}", [...failed.values()][0]), "error");
  else if (failed.size) toast(tx("그림 {0}개를 받지 못해 링크를 그대로 두었습니다 · 첫 이유: {1}", failed.size, [...failed.values()][0]), "error");
  if (missing) toast(tx("그사이 노트가 바뀌어 링크 {0}개는 바꾸지 않았습니다", missing), "error");
  if (skippedHttp) toast(tx("https가 아닌 그림 {0}개는 받지 않았습니다", skippedHttp));
  if (later) toast(tx("한 번에 {0}개까지 받습니다 · 다시 실행하면 나머지 {1}개를 받습니다", MAX_PER_RUN, later));
}

/** A picture address was pasted: fetch it as an attachment, or keep the address? */
export async function askPastePicture(url: string): Promise<boolean> {
  const http = /^http:/i.test(url);
  const choice = await useApp
    .getState()
    .askChoice(
      tx("웹 그림을 첨부로 받을까요?"),
      tx("붙여 넣은 주소의 그림을 받아 첨부 폴더에 저장하고, 주소를 첨부 그림으로 바꿉니다.") +
        (http ? " " + tx("이 주소는 암호화되지 않은 연결(http)이라 중간에서 바뀔 수 있습니다.") : ""),
      tx("첨부로 받기"),
      tx("주소로 두기"),
    );
  return choice === "ok";
}
