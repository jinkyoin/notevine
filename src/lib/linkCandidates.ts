// 연결 후보 모아 보기 (SCR-32, FR-LNK-10): 노트마다 찾은 "링크 안 된 언급"을 한 목록으로 묶는 순수 함수.
// 같은 이름의 노트가 여럿이면 이름 하나로 묶어 어느 노트로 이을지 고르게 하고, 흔한 말일 수 있는 것은
// 골라 두지 않는다.
import type { Mention, NoteRef } from "../api";

/** More places than this and the name may be an everyday word: shown, not picked. */
export const COMMON = 10;

export interface Place {
  key: string;
  path: string;
  title: string;
  line: number;
  before: string;
  text: string;
  after: string;
  /** The mention to link, by the note it would lead to. */
  to: Map<string, Mention>;
}

export interface Group {
  key: string;
  name: string;
  /** Notes the places may lead to; more than one when notes share the name. */
  targets: string[];
  places: Place[];
  /** Why its places aren't picked at first. */
  doubt: "same" | "common" | "number" | null;
}

const fold = (s: string) => s.trim().normalize("NFC").toLowerCase();
const utf8 = new TextEncoder();
const bytes = (s: string) => utf8.encode(s).length;

/** Guide notes and templates are left out, as in the graph. */
export function linkable(path: string, scope: string, templates: string): boolean {
  return (!scope || path.startsWith(scope + "/")) && !/(^|\/)_안내\.md$/.test(path) && (!templates || scope === templates || !path.startsWith(templates + "/"));
}

/** `found`: each note's unlinked mentions. `scope`: only places in this folder ("" = all). */
export function groupCandidates(notes: NoteRef[], found: Map<string, Mention[]>, scope: string, templates: string): Group[] {
  const owners = new Map<string, Set<string>>();
  const titles = new Map(notes.map((n) => [n.path, n.title]));
  for (const n of notes) {
    for (const name of [n.title, ...(n.aliases ?? [])]) {
      const k = fold(name);
      owners.set(k, (owners.get(k) ?? new Set()).add(n.path));
    }
  }

  const places = new Map<string, Place>();
  for (const [target, mentions] of found) {
    for (const m of mentions) {
      if (!linkable(m.path, scope, templates)) continue;
      const key = `${m.path}\n${m.line}\n${m.at}\n${m.text}`;
      const p = places.get(key) ?? { key, path: m.path, title: m.title, line: m.line, before: m.before, text: m.text, after: m.after, to: new Map() };
      p.to.set(target, m);
      places.set(key, p);
    }
  }

  // "LX" inside "LX홀딩스": the longer name is the one meant.
  const lines = new Map<string, { p: Place; from: number; to: number }[]>();
  for (const p of places.values()) {
    const from = [...p.to.values()][0].at;
    const k = `${p.path}\n${p.line}`;
    lines.set(k, [...(lines.get(k) ?? []), { p, from, to: from + bytes(p.text) }]);
  }
  for (const list of lines.values()) {
    for (const a of list) {
      if (list.some((b) => b.from <= a.from && a.to <= b.to && b.to - b.from > a.to - a.from)) places.delete(a.p.key);
    }
  }

  const groups = new Map<string, Group>();
  for (const p of places.values()) {
    const name = fold(p.text);
    const shared = (owners.get(name)?.size ?? 0) > 1;
    const [target] = p.to.keys();
    const key = shared ? `name:${name}` : `note:${target}`;
    const g = groups.get(key) ?? { key, name: shared ? p.text : (titles.get(target) ?? p.text), targets: [], places: [], doubt: null };
    for (const t of p.to.keys()) if (!g.targets.includes(t)) g.targets.push(t);
    g.places.push(p);
    groups.set(key, g);
  }
  const order = new Intl.Collator("ko", { numeric: true });
  for (const g of groups.values()) {
    g.targets.sort(order.compare);
    g.places.sort((a, b) => order.compare(a.path, b.path) || a.line - b.line || [...a.to.values()][0].at - [...b.to.values()][0].at);
    g.doubt = g.key.startsWith("name:") ? "same" : /^[\d\s.\-_~()/]+$/.test(g.name) ? "number" : g.places.length > COMMON ? "common" : null;
  }
  return [...groups.values()].sort((a, b) => Number(!!a.doubt) - Number(!!b.doubt) || order.compare(a.name, b.name));
}

/**
 * Where `m` is once the links in `done` are in: links put in earlier on its line move it.
 * (The backend links a mention only where it finds it again, so a wrong guess is skipped.)
 */
export function moved(m: Mention, done: Mention[]): Mention {
  const by = done.filter((d) => d.path === m.path && d.line === m.line && d.at < m.at).reduce((n, d) => n + bytes(d.link) - bytes(d.text), 0);
  return by ? { ...m, at: m.at + by } : m;
}
