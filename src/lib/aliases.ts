// 다른 이름(속성 aliases): `[[KYWA]]`가 그 노트로 이어지게 하는 화면 쪽 규칙. FR-LNK-06·09, SCR-04.
// 백엔드 Index::resolve와 같은 순서를 따른다: 파일 이름이 먼저, 없으면 다른 이름.
// 같은 이름이 여럿이면 얕은 폴더 → 짧은 경로 → 경로 글자순.
import type { NoteRef } from "../api";

const key = (s: string) => s.normalize("NFC").trim().toLowerCase().replace(/\.md$/, "");

/** Characters (code points), as SQLite `length()` and Rust `chars().count()` count them. */
const chars = (s: string) => [...s].length;

/** Code point order, as SQLite and Rust compare text (`<` on JS strings compares UTF-16 units). */
function compareCodePoints(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

/** Index::resolve's order: folder depth, then the path's length in characters, then the path. */
export function order(a: string, b: string): number {
  return a.split("/").length - b.split("/").length || chars(a) - chars(b) || compareCodePoints(a, b);
}

function first(notes: NoteRef[]): NoteRef | null {
  return notes.reduce<NoteRef | null>((best, n) => (!best || order(n.path, best.path) < 0 ? n : best), null);
}

/** The note a bare `[[name]]` opens: by file name, else by another name. */
export function resolveBare(notes: NoteRef[], name: string): NoteRef | null {
  const k = key(name);
  if (!k || k.includes("/")) return null;
  return first(notes.filter((n) => key(n.title) === k)) ?? first(notes.filter((n) => n.aliases?.some((a) => key(a) === k)));
}

/** Whether some note has `name` as another name. */
export function isAlias(notes: NoteRef[], name: string): boolean {
  const k = key(name);
  return !!k && notes.some((n) => n.aliases?.some((a) => key(a) === k));
}

export interface AliasHit {
  note: NoteRef;
  alias: string;
  /** 0: starts with the query, 1: contains it. */
  score: number;
}

/** Other names matching what is typed after `[[`, for completion. Nothing for an empty query. */
export function matchAliases(notes: NoteRef[], query: string): AliasHit[] {
  const q = key(query);
  if (!q) return [];
  const out: AliasHit[] = [];
  for (const note of notes) {
    for (const alias of note.aliases ?? []) {
      const a = key(alias);
      const score = a.startsWith(q) ? 0 : a.includes(q) ? 1 : -1;
      if (score >= 0) out.push({ note, alias, score });
    }
  }
  return out;
}

/**
 * Whether a link target reads as a file: `[[견적서.xlsx]]` opens in its own program, not as a
 * note (store `followLink`). `Node.js`, `ASP.NET` look like that too.
 */
export const looksLikeFile = (t: string) => /\.[a-z0-9]{1,8}$/i.test(t) && !/\.md$/i.test(t);

/**
 * Link text for choosing `alias` of `note`: `KYWA` when a bare `[[KYWA]]` opens that note,
 * else `정식이름|KYWA` (the path when the title opens another note), so the link is unambiguous.
 * An alias that looks like a file (`Node.js`) always gets the note name in front, and a note
 * name that looks like one gets `.md`, so the link never reads as an attachment.
 */
export function aliasLinkText(notes: NoteRef[], note: NoteRef, alias: string): string {
  if (!looksLikeFile(alias) && resolveBare(notes, alias)?.path === note.path) return alias;
  let name = resolveBare(notes, note.title)?.path === note.path ? note.title : note.path.replace(/\.md$/i, "");
  if (looksLikeFile(name)) name += ".md";
  return `${name}|${alias}`;
}
