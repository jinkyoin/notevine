// SCR-07 백링크 패널의 "링크 안 된 언급": 이 노트의 이름이나 다른 이름(aliases)이 [[ ]] 없이 적힌 곳. FR-LNK-08.
// 줄마다 [링크로 바꾸기], 묶음에 [모두 바꾸기]. 편집기에 열린 노트는 그 편집기 글에 넣고(저장은 편집기가),
// 닫힌 노트는 백엔드가 파일을 다시 확인해 쓰고 히스토리에 남긴다. 둘 다 목록을 만든 노트 폴더에서만 한다.
import { useEffect, useRef, useState } from "react";
import { api, errorMessage, type Mention, type Mentions } from "../api";
import { useApp } from "../store";
import { liveEditors } from "../lib/liveEditors";
import { closingSaves, closingSavesSettled } from "../lib/noteSaver";
import { openProps } from "./TabBar";
import { tx } from "../i18n";
import "./UnlinkedMentions.css";

const SHORT_KEY = "notevine.mentions.short";
const OPEN_KEY = "notevine.mentions.open";
/** After a save, wait this long for typing to pause before looking again (a save comes every second or so while typing). */
const AFTER_SAVE_MS = 1500;

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, on: boolean) {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {
    /* the choice just isn't remembered */
  }
}

/** Whether `text` has fewer of the links of `list` than `written`, the text put on disk with them. */
function lacksLinks(text: string, written: string, list: Mention[]): boolean {
  const count = (s: string, link: string) => s.split(link).length - 1;
  return [...new Set(list.map((m) => m.link))].some((link) => count(text, link) < count(written, link));
}

export function UnlinkedMentions({ path }: { path: string }) {
  const savedSeq = useApp((s) => s.savedSeq);
  const externalSeq = useApp((s) => s.externalSeq);
  // This note's own other names: changing them changes what is looked for.
  const aliases = useApp((s) => JSON.stringify(s.notes.find((n) => n.path === path)?.aliases ?? []));
  const openNote = useApp((s) => s.openNote);
  const [found, setFound] = useState<Mentions | null>(null);
  const [withShort, setWithShort] = useState(() => readFlag(SHORT_KEY, false));
  const [open, setOpen] = useState(() => readFlag(OPEN_KEY, true));
  const [busy, setBusy] = useState(false);
  const [seq, setSeq] = useState(0);

  // Looked for only while the list is open. A new note, a ticked box or a link written here is
  // looked at right away; a save waits for a pause, so typing doesn't search on every save.
  const asked = useRef("");
  useEffect(() => {
    if (!open) {
      asked.current = "";
      return;
    }
    const key = `${path}\n${withShort}\n${seq}\n${aliases}`;
    const now = key !== asked.current;
    asked.current = key;
    let stale = false;
    const timer = window.setTimeout(
      () =>
        void api
          .unlinkedMentions(path, withShort)
          .then((m) => !stale && setFound(m))
          .catch(() => !stale && setFound(null)),
      now ? 0 : AFTER_SAVE_MS,
    );
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [open, path, withShort, savedSeq, externalSeq, aliases, seq]);
  // Another note's list must not show while this one's is looked for.
  useEffect(() => setFound(null), [path]);

  // Set false when the panel goes (a folder switch takes it away): a request still on its way stops.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);

  const link = async (items: Mention[]) => {
    const st = useApp.getState();
    // Taken before anything waits: by then another note folder may be open (FR-VLT-07).
    const root = st.vault?.root;
    if (busy || !items.length || !root || st.switchLocked) return;
    const here = () => alive.current && useApp.getState().vault?.root === root;
    const changed = { code: "vault_changed", message: "" };
    const asked = (list: Mention[]) => list.map(({ path, line, at, text }) => ({ path, line, at, text }));
    const byNote = new Map<string, Mention[]>();
    for (const m of items) byNote.set(m.path, [...(byNote.get(m.path) ?? []), m]);
    let linked = 0;
    let skipped = 0;
    const failed: string[] = [];
    const told: string[] = [];
    setBusy(true);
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
    } catch (e) {
      const code = (e as { code?: string })?.code;
      st.toast(
        code !== "vault_changed"
          ? tx("링크로 바꾸지 못했습니다: {0}", errorMessage(e))
          : useApp.getState().vault?.root === root
            ? tx("패널이 닫혀 링크로 바꾸기를 멈췄습니다") // only the panel went
            : tx("노트 폴더가 바뀌어 링크로 바꾸지 않았습니다"),
        "error",
      );
      return;
    } finally {
      // The app's own write: the watcher stays quiet, so an editor that opened one of the notes
      // meanwhile is told directly (it reads it again, or its next save meets the change).
      if (told.length && useApp.getState().vault?.root === root)
        useApp.setState({ externalSeq: useApp.getState().externalSeq + 1, externalPaths: told });
      if (linked) st.noteSaved();
      if (alive.current) {
        setBusy(false);
        setSeq((n) => n + 1);
      }
    }
    if (failed.length) st.toast(tx("링크로 바꾸지 못한 노트가 있습니다: {0}", failed.join(", ")), "error");
    else if (skipped) st.toast(tx("{0}곳을 링크로 바꿨습니다. 그사이 바뀐 {1}곳은 건너뛰었습니다", linked, skipped));
    else st.toast(tx("{0}곳을 링크로 바꿨습니다 · 바꾸기 전 내용은 히스토리에 남아 있습니다", linked));
  };

  const items = found?.items ?? [];
  const total = found?.total ?? 0;
  const groups = new Map<string, Mention[]>();
  for (const m of items) groups.set(m.path, [...(groups.get(m.path) ?? []), m]);

  const toggle = () => {
    writeFlag(OPEN_KEY, !open);
    setOpen(!open);
  };

  return (
    <div className="mentions">
      <div className="mentions-head">
        <button className="mentions-toggle" aria-expanded={open} onClick={toggle}>
          <span className="mentions-caret">{open ? "▾" : "▸"}</span>
          {tx("링크 안 된 언급")} {open && found && <span className="count">{total}</span>}
        </button>
        {open && items.length > 0 && (
          <button className="mentions-act" disabled={busy} onClick={() => void link(items)}>
            {tx("모두 바꾸기")}
          </button>
        )}
      </div>
      {open && (
        <>
          <label className="mentions-short small">
            <input
              type="checkbox"
              checked={withShort}
              onChange={(e) => {
                writeFlag(SHORT_KEY, e.target.checked);
                setWithShort(e.target.checked);
              }}
            />
            {tx("두 글자 이하 이름도 찾기")}
          </label>
          {!found ? null : groups.size === 0 ? (
            <p className="muted small pad">{tx("이 노트의 이름이나 다른 이름이 링크 없이 적힌 곳이 없습니다.")}</p>
          ) : (
            <ul className="backlinks">
              {[...groups].map(([p, list]) => (
                <li key={p}>
                  <div className="bl-title" title={p}>
                    {list[0].title}
                  </div>
                  {list.map((m) => (
                    <div key={`${m.line}:${m.at}`} className="mention-row">
                      <button
                        className="bl-line mention-line"
                        title={tx("{0}번째 줄", m.line)}
                        {...openProps((o) => openNote(m.path, m.line, undefined, o))}
                      >
                        {m.before}
                        <mark>{m.text}</mark>
                        {m.after}
                      </button>
                      <button
                        className="mentions-act"
                        disabled={busy}
                        title={tx("{0}(으)로 바꿉니다", m.link)}
                        onClick={() => void link([m])}
                      >
                        {tx("링크로 바꾸기")}
                      </button>
                    </div>
                  ))}
                </li>
              ))}
            </ul>
          )}
          {total > items.length && <p className="muted small pad">{tx("{0}곳 중 {1}곳만 보여 줍니다.", total, items.length)}</p>}
        </>
      )}
    </div>
  );
}
