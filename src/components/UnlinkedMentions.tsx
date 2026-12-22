// SCR-07 백링크 패널의 "링크 안 된 언급": 이 노트의 이름이나 다른 이름(aliases)이 [[ ]] 없이 적힌 곳. FR-LNK-08.
// 줄마다 [링크로 바꾸기], 묶음에 [모두 바꾸기]. 편집기에 열린 노트는 그 편집기 글에 넣고(저장은 편집기가),
// 닫힌 노트는 백엔드가 파일을 다시 확인해 쓰고 히스토리에 남긴다. 둘 다 목록을 만든 노트 폴더에서만 한다.
import { useEffect, useRef, useState } from "react";
import { api, errorMessage, type Mention, type Mentions } from "../api";
import { useApp } from "../store";
import { linkMentionsOf, type LinkResult } from "../lib/linkMentions";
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
    let done: LinkResult;
    setBusy(true);
    try {
      done = await linkMentionsOf(root, path, items, withShort, here);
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
      if (alive.current) {
        setBusy(false);
        setSeq((n) => n + 1);
      }
    }
    const { linked, skipped, failed } = done;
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
