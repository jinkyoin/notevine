// FR-PRP-07: 조건 표의 결과. 노트가 저장되거나 다른 프로그램이 바꾸거나 색인이 다시 만들어지면 다시 읽는다.
// 결과는 그것을 읽은 노트 폴더와 요청에 묶어 두고, 지금 요청과 맞을 때만 보인다(다른 폴더·조건의
// 옛 결과가 새 결과를 기다리는 동안 보이지 않게). today는 읽을 때의 날짜로 푼다.
import { useEffect, useMemo, useState } from "react";
import { api, type TableResult } from "../api";
import { useApp } from "../store";
import { toRequest, type QuerySpec } from "../lib/queryBlock";

const pad = (n: number) => String(n).padStart(2, "0");
/** Today (local) as YYYY-MM-DD. */
export const localDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** Today's date, changing by itself at local midnight (so `today` conditions move on with an idle table). */
function useToday(): string {
  const [day, setDay] = useState(localDay);
  useEffect(() => {
    const now = new Date();
    const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    // A second past midnight; never sooner than a second from now (clock changes).
    const t = setTimeout(() => setDay(localDay()), Math.max(1000, next - now.getTime() + 1000));
    return () => clearTimeout(t);
  }, [day]);
  // A render after midnight (a save, a change) sees the new day even before the timer fires.
  const now = localDay();
  return now === day ? day : now;
}

export interface QueryResultState {
  /** The result of the current request, or null while it is read (or when it failed). */
  result: TableResult | null;
  error: string | null;
  /** A read is under way: rows on screen (from before a save) may be out of date and aren't followed. */
  pending: boolean;
  warnings: string[];
  /** The note folder the result was read in (null with no result): row paths are relative to it. */
  root: string | null;
}

/** A note folder switch is being checked or carried out: the backend may already be on the next folder. */
export const switchingNow = (s: { switchLocked: boolean; switching: string | null }) => s.switchLocked || !!s.switching;

/**
 * Whether a row path read in `root` may be opened now: the same folder is still on screen and no
 * switch is under way (`openVault` puts the backend on the next folder before the screen follows).
 */
export function rowsFollowable(root: string | null): boolean {
  const s = useApp.getState();
  return !!root && !switchingNow(s) && (s.vault?.root ?? "") === root;
}

/** The result of a spec, read again whenever notes change. Not read while `active` is false (a hidden table). */
export function useQueryResult(spec: QuerySpec | null, active = true): QueryResultState {
  const savedSeq = useApp((s) => s.savedSeq);
  const externalSeq = useApp((s) => s.externalSeq);
  const notes = useApp((s) => s.notes);
  const root = useApp((s) => s.vault?.root ?? "");
  const templates = useApp((s) => s.config.template_folder);
  const day = useToday();
  // While the folder switches, nothing is read and no answer is taken: it may come from the next folder.
  const switching = useApp(switchingNow);
  const req = useMemo(
    () => (spec ? toRequest(spec, { today: new Date(`${day}T12:00:00`), templateFolder: templates }) : null),
    [spec, templates, day],
  );
  // Which note folder and request a result belongs to.
  const key = req && root ? `${root}\u0000${JSON.stringify(req.query)}` : "";
  const [state, setState] = useState<{ key: string; result: TableResult | null; error: string | null } | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  useEffect(() => {
    if (!req || !key || !active || switching) return;
    let live = true;
    setReading(key);
    api
      .queryTable(req.query)
      .then(
        (result) => live && rowsFollowable(root) && setState({ key, result, error: null }),
        (e) => live && rowsFollowable(root) && setState({ key, result: null, error: String(e) }),
      )
      .finally(() => live && setReading((r) => (r === key ? null : r)));
    return () => {
      live = false;
    };
    // `req` is compared through `key`; the sequence numbers mark a change in the notes.
  }, [key, savedSeq, externalSeq, notes, active, switching]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = !!state && state.key === key && !!key;
  return {
    result: mine ? state.result : null,
    error: mine ? state.error : null,
    pending: !mine || reading === key || switching,
    warnings: req?.warnings ?? [],
    root: mine ? root : null,
  };
}
