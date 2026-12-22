// 웹 그림을 첨부로 받기 (FR-ATT-06): 노트의 `![](https://…)` 찾기, 붙여 넣거나 끌어 놓은
// 그림 주소 알아보기, 받은 첨부로 링크 바꾸기. 화면·네트워크와 무관한 순수 함수만 둔다.
import { markdownLanguage } from "@codemirror/lang-markdown";
import type { MarkdownParser } from "@lezer/markdown";
import { koDate } from "../editor/koDate";

/** A web picture in a note: `![alt](https://… "title")` at [from, to). */
export interface WebImage {
  from: number;
  to: number;
  /** The whole `![…](…)` text, to check it is still there before replacing it. */
  token: string;
  alt: string;
  url: string;
}

/** Pictures that can be taken (SVG never is: see web_image.rs), for paste and drop. */
const PICTURE_EXT = /\.(png|jpe?g|gif|webp|avif)$/i;

/**
 * The text of a Markdown image node that points at the web: plain or `<…>`, optional title.
 * The description may hold brackets (`![현장.[사진｜포토]](…)`), but not another picture or link.
 */
const WEB_IMAGE_TOKEN = /^!\[((?:(?!\]\()[^\n])*)\]\((?:<(https?:\/\/[^>\n]+)>|(https?:\/\/[^\s)]+))(?:\s+"[^"\n]*")?\)$/i;

/**
 * The same Markdown parser as the editor's (GFM, Korean dates): a picture counts only when
 * the parser sees an image there, so code blocks (fenced or indented), code spans and
 * escaped `\![…](…)` are left alone.
 */
const PARSER = (markdownLanguage.parser as MarkdownParser).configure([koDate]);

/** The web picture an image node's text `token` at `from` is, or null (a local file, a reference). */
export function webImageToken(token: string, from: number): WebImage | null {
  const m = WEB_IMAGE_TOKEN.exec(token);
  const url = m && (m[2] ?? m[3]);
  return m && url ? { from, to: from + token.length, token, alt: m[1], url: url.trim() } : null;
}

/** Every web picture of the note, in order, outside code and the properties block. */
export function findWebImages(text: string): WebImage[] {
  const start = frontmatterLength(text);
  const body = text.slice(start);
  const out: WebImage[] = [];
  PARSER.parse(body).iterate({
    enter: (n) => {
      if (n.name !== "Image") return;
      const w = webImageToken(body.slice(n.from, n.to), start + n.from);
      if (w) out.push(w);
    },
  });
  return out;
}

function frontmatterLength(text: string): number {
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return m ? m[0].length : 0;
}

/** The web picture under (or touching) position `pos`, if any. */
export function webImageAt(text: string, pos: number): WebImage | null {
  return findWebImages(text).find((w) => pos >= w.from && pos <= w.to) ?? null;
}

/** Whether a web address names a picture by its ending (before `?` and `#`). */
export function looksLikePicture(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && PICTURE_EXT.test(decodeURIComponent(u.pathname));
  } catch {
    return false;
  }
}

/** Pasted text that is just one picture address, or null. */
export function pastedPictureAddress(text: string): string | null {
  const t = text.trim();
  if (!t || /\s/.test(t)) return null;
  return looksLikePicture(t) ? t : null;
}

/**
 * The picture address of something dragged from a web page: the `<img src>` of its HTML,
 * else a picture address in its link list. Null when it isn't a web picture.
 */
export function droppedPictureAddress(html: string, uriList: string): string | null {
  const img = /<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  const src = img && (img[1] ?? img[2] ?? img[3] ?? "").replace(/&amp;/g, "&").trim();
  if (src && /^https?:\/\//i.test(src)) return src;
  const first = uriList
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#"));
  return first && looksLikePicture(first) ? first : null;
}

/** The embed for a saved picture: `![[첨부/a.png|설명]]` (a number after the bar would read as width). */
export function embedFor(rel: string, alt: string): string {
  const label = alt.replace(/[|[\]]/g, " ").trim();
  return label && !/^\d+$/.test(label) ? `![[${rel}|${label}]]` : `![[${rel}]]`;
}

/** Text for a picture address pasted or dropped on its own. */
export function webImageMarkdown(url: string): string {
  return /[\s()<>]/.test(url) ? `![](<${url}>)` : `![](${url})`;
}

export interface Replaced {
  text: string;
  /** Targets replaced, and those no longer found (the note changed meanwhile). */
  done: WebImage[];
  missing: WebImage[];
}

/**
 * Replaces each target whose address was saved with its embed. A target is looked for
 * where it was, else at the nearest place the same picture still is (a real image, not
 * code or an escaped example); one that is gone is left alone. Nothing else changes.
 */
export function replaceSaved(text: string, targets: WebImage[], saved: Map<string, string>): Replaced {
  const edits: { from: number; to: number; insert: string; target: WebImage }[] = [];
  const taken: [number, number][] = [];
  const missing: WebImage[] = [];
  const overlaps = (a: number, b: number) => taken.some(([x, y]) => a < y && b > x);
  // Only pictures the parser still sees now: the same text that has since landed in code
  // or behind an escape is left alone.
  const real = new Set(findWebImages(text).map((w) => `${w.from}:${w.token}`));
  // A bare address the user just pasted (not `![…](…)`) is taken where it was pasted.
  const isReal = (at: number, token: string) => !token.startsWith("![") || real.has(`${at}:${token}`);
  for (const t of targets) {
    const rel = saved.get(t.url);
    if (!rel) continue;
    let at = -1;
    if (text.slice(t.from, t.to) === t.token && !overlaps(t.from, t.to) && isReal(t.from, t.token)) at = t.from;
    else {
      let best = Infinity;
      for (let i = text.indexOf(t.token); i >= 0; i = text.indexOf(t.token, i + 1)) {
        if (!overlaps(i, i + t.token.length) && isReal(i, t.token) && Math.abs(i - t.from) < best) {
          best = Math.abs(i - t.from);
          at = i;
        }
      }
    }
    if (at < 0) {
      missing.push(t);
      continue;
    }
    taken.push([at, at + t.token.length]);
    edits.push({ from: at, to: at + t.token.length, insert: embedFor(rel, t.alt), target: t });
  }
  edits.sort((a, b) => b.from - a.from);
  let out = text;
  for (const e of edits) out = out.slice(0, e.from) + e.insert + out.slice(e.to);
  return { text: out, done: edits.map((e) => e.target).reverse(), missing };
}

/** Smallest single change turning `a` into `b`, so the editor keeps the cursor and undo sensible. */
export function minimalChange(a: string, b: string): { from: number; to: number; insert: string } {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return { from: start, to: endA, insert: b.slice(start, endB) };
}
