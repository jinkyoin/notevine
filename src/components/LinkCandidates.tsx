// SCR-32 연결 후보 모아 보기 (FR-LNK-10): 폴더 전체에서 노트 이름이 링크 없이 적힌 곳을 모아, 고른 곳만 링크로 바꾼다.
// 찾기와 바꾸기는 백링크 패널의 "링크 안 된 언급"(FR-LNK-08)과 같은 기능을 쓴다. 노트마다 따로 물어서
// 찾는 동안에도 앱이 멈추지 않는다. 고르기 전에는 아무 노트도 고치지 않는다.
import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, type Mention } from "../api";
import { useApp } from "../store";
import { groupCandidates, linkable, moved, type Group, type Place } from "../lib/linkCandidates";
import { linkMentionsOf } from "../lib/linkMentions";
import { tx } from "../i18n";
import "./LinkCandidates.css";

const WORKERS = 4;
/** Groups drawn at first and by each [더 보기], and places of a group. */
export const GROUP_STEP = 50;
export const PLACE_STEP = 5;

const DOUBT = {
  same: () => tx("이름이 같은 노트가 여럿입니다. 이을 노트를 고르세요"),
  common: () => tx("흔한 말일 수 있어 골라 두지 않았습니다"),
  number: () => tx("날짜나 숫자일 수 있어 골라 두지 않았습니다"),
};

export function LinkCandidates() {
  // The folder view behind it, else the whole note folder; fixed while it is open.
  const [scope] = useState(() => useApp.getState().tableView ?? "");
  const [root] = useState(() => useApp.getState().vault?.root);
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [progress, setProgress] = useState({ done: 0, all: 0 });
  const [missed, setMissed] = useState(0);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** Group key → the note chosen among those sharing the name. */
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [limit, setLimit] = useState(GROUP_STEP);
  const [open, setOpen] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [seq, setSeq] = useState(0);
  const alive = useRef(true);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    alive.current = true;
    box.current?.focus();
    return () => void (alive.current = false);
  }, []);
  const here = () => alive.current && useApp.getState().vault?.root === root;
  const close = () => !busy && useApp.getState().setModal(null);

  useEffect(() => {
    let live = true;
    const { notes, config, flushEditor } = useApp.getState();
    const queue = notes.filter((n) => linkable(n.path, scope, config.template_folder)).map((n) => n.path);
    const found = new Map<string, Mention[]>();
    const all = queue.length;
    let done = 0;
    let bad = 0;
    setGroups(null);
    setProgress({ done, all });
    const work = async () => {
      for (let path = queue.shift(); path && live; path = queue.shift()) {
        try {
          const { items } = await api.unlinkedMentions(path, false);
          if (items.length) found.set(path, items);
        } catch {
          bad++;
        }
        done++;
        if (live && (done % 20 === 0 || done === all)) setProgress({ done, all });
      }
    };
    void (async () => {
      // What was just typed counts too.
      await flushEditor();
      await Promise.all(Array.from({ length: WORKERS }, work));
      if (!live) return;
      const list = groupCandidates(notes, found, scope, config.template_folder);
      setGroups(list);
      setMissed(bad);
      setChosen({});
      setOpen({});
      setPicked(new Set(list.filter((g) => !g.doubt).flatMap((g) => g.places.map((p) => p.key))));
    })();
    return () => {
      live = false;
    };
  }, [scope, seq]);

  const targetOf = (g: Group) => (g.doubt === "same" ? chosen[g.key] : g.targets[0]);
  const usable = (g: Group, p: Place) => {
    const t = targetOf(g);
    return !!t && p.to.has(t);
  };
  const count = useMemo(
    () => (groups ?? []).reduce((n, g) => n + g.places.filter((p) => picked.has(p.key) && usable(g, p)).length, 0),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [groups, picked, chosen],
  );

  const pick = (places: Place[], on: boolean) =>
    setPicked((s) => {
      const next = new Set(s);
      for (const p of places) on ? next.add(p.key) : next.delete(p.key);
      return next;
    });

  const apply = async () => {
    const st = useApp.getState();
    if (busy || !count || !groups || !root || st.switchLocked) return;
    const work = new Map<string, Mention[]>();
    for (const g of groups) {
      const t = targetOf(g);
      const items = g.places.filter((p) => picked.has(p.key) && usable(g, p)).map((p) => p.to.get(t!)!);
      if (items.length) work.set(t!, [...(work.get(t!) ?? []), ...items]);
    }
    let linked = 0;
    let skipped = 0;
    const failed: string[] = [];
    const done: Mention[] = [];
    setBusy(true);
    try {
      for (const [target, items] of work) {
        const r = await linkMentionsOf(root, target, items.map((m) => moved(m, done)), false, here);
        done.push(...items);
        linked += r.linked;
        skipped += r.skipped;
        failed.push(...r.failed);
      }
    } catch (e) {
      const gone = (e as { code?: string })?.code === "vault_changed";
      const why = gone ? tx("노트 폴더가 바뀌었거나 창이 닫혔습니다") : errorMessage(e);
      st.toast(tx("{0}곳을 바꾼 뒤 멈췄습니다: {1}", linked, why), "error");
      return;
    } finally {
      if (alive.current) {
        setBusy(false);
        setSeq((n) => n + 1);
      }
    }
    if (failed.length) st.toast(tx("링크로 바꾸지 못한 노트가 있습니다: {0}", [...new Set(failed)].join(", ")), "error");
    if (skipped) st.toast(tx("{0}곳을 링크로 바꿨습니다. 그사이 바뀐 {1}곳은 건너뛰었습니다", linked, skipped));
    else if (linked) st.toast(tx("{0}곳을 링크로 바꿨습니다 · 바꾸기 전 내용은 히스토리에 남아 있습니다", linked));
  };

  const go = (p: Place) => {
    if (busy) return;
    const st = useApp.getState();
    st.setModal(null);
    st.openNote(p.path, p.line);
  };

  // On the window: the button just pressed is disabled while linking and loses the focus.
  // Before the other Esc handlers: the folder view behind it closes on Esc too.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (!busy) useApp.getState().setModal(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busy]);

  return (
    <div className="modal-backdrop" onMouseDown={close}>
      <div ref={box} tabIndex={-1} className="modal link-cands" role="dialog" aria-label={tx("연결 후보 모아 보기")} onMouseDown={(e) => e.stopPropagation()}>
        <h2>{tx("연결 후보 모아 보기")}</h2>
        <p className="muted small">
          {tx("{0}에서 노트 이름이 링크 없이 글자로만 적힌 곳입니다. 고른 곳만 링크로 바꿉니다.", scope || tx("노트 폴더 전체"))}
        </p>
        <div className="lc-list">
          {!groups ? (
            <p className="muted pad" role="status">
              {tx("찾는 중… {0}/{1}", progress.done, progress.all)}
            </p>
          ) : !groups.length ? (
            <p className="muted pad">{tx("링크로 바꿀 곳이 없습니다.")}</p>
          ) : (
            groups.slice(0, limit).map((g) => {
              const can = g.places.filter((p) => usable(g, p));
              const on = can.filter((p) => picked.has(p.key)).length;
              const shown = open[g.key] ?? PLACE_STEP;
              return (
                <section key={g.key} className="lc-group">
                  <label className="lc-head">
                    <input
                      type="checkbox"
                      checked={can.length > 0 && on === can.length}
                      ref={(el) => void (el && (el.indeterminate = on > 0 && on < can.length))}
                      disabled={busy || !can.length}
                      onChange={(e) => pick(can, e.target.checked)}
                    />
                    <b title={g.targets.join("\n")}>{g.name}</b>
                    <span className="muted small">{tx("{0}곳", g.places.length)}</span>
                  </label>
                  {g.doubt && <p className="muted small lc-why">{DOUBT[g.doubt]()}</p>}
                  {g.doubt === "same" && (
                    <select
                      className="lc-target"
                      aria-label={tx("이을 노트")}
                      value={chosen[g.key] ?? ""}
                      disabled={busy}
                      onChange={(e) => setChosen({ ...chosen, [g.key]: e.target.value })}
                    >
                      <option value="">{tx("이을 노트 고르기")}</option>
                      {g.targets.map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </select>
                  )}
                  <ul>
                    {g.places.slice(0, shown).map((p) => (
                      <li key={p.key}>
                        <input
                          type="checkbox"
                          aria-label={`${p.title} ${p.line}`}
                          checked={picked.has(p.key) && usable(g, p)}
                          disabled={busy || !usable(g, p)}
                          onChange={(e) => pick([p], e.target.checked)}
                        />
                        <button className="lc-place" title={tx("{0} · {1}번째 줄 열기", p.path, p.line)} disabled={busy} onClick={() => go(p)}>
                          <span className="lc-note">{p.title}</span>
                          <span className="lc-text">
                            {p.before}
                            <mark>{p.text}</mark>
                            {p.after}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                  {g.places.length > shown && (
                    <button className="btn ghost small" onClick={() => setOpen({ ...open, [g.key]: shown + GROUP_STEP })}>
                      {tx("더 보기 ({0}개 남음)", g.places.length - shown)}
                    </button>
                  )}
                </section>
              );
            })
          )}
          {groups && groups.length > limit && (
            <button className="btn ghost small" onClick={() => setLimit(limit + GROUP_STEP)}>
              {tx("더 보기 ({0}개 남음)", groups.length - limit)}
            </button>
          )}
        </div>
        {missed > 0 && groups && <p className="error small">{tx("노트 {0}개는 찾지 못해 빠졌습니다", missed)}</p>}
        <div className="modal-actions">
          <button className="btn ghost" disabled={busy} onClick={close}>
            {tx("닫기")}
          </button>
          <button className="btn primary" disabled={busy || !count} onClick={() => void apply()}>
            {busy ? tx("바꾸는 중…") : tx("고른 {0}곳 링크로 바꾸기", count)}
          </button>
        </div>
      </div>
    </div>
  );
}
