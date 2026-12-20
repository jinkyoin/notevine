// SCR-31 목차 패널과 SCR-04 제목 접기(FR-EDT-13·14)에 쓰는 화면 없는 계산.
// 제목은 headings.ts와 같은 규칙: ATX(`#`~`######`)만, 코드 블록·맨 위 속성(frontmatter) 안은 제목이 아니다.
import { fenceScanner } from "./fence";
import { noteHeadings } from "./headings";

export interface OutlineItem {
  /** 1-based line of the heading. */
  line: number;
  /** 1–6 (`#` count). */
  level: number;
  /** Heading text as written (after the `#`s). */
  text: string;
  /** What the panel shows: the text without markdown marks. */
  label: string;
  /** Indent in the panel: how many shallower headings it sits under (0 = top). */
  depth: number;
}

/** Heading text → what a reader sees: links by their shown name, no emphasis marks or block id. */
export function outlineLabel(text: string): string {
  return text
    .replace(/[ \t]\^[A-Za-z0-9-]+[ \t]*$/, "") // block id
    .replace(/!?\[\[([^\]|#]*)(?:#([^\]|]*))?(?:\|([^\]]*))?\]\]/g, (_, target: string, heading?: string, alias?: string) => alias || target || heading || "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/(\*\*|==|~~)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\p{L}\p{N}])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}])/gu, "$1")
    .replace(/\*(?=\S)(.+?)(?<=\S)\*/g, "$1")
    // `_` inside a word (snake_case) is not emphasis.
    .replace(/(?<![\p{L}\p{N}])_(?=\S)(.+?)(?<=\S)_(?![\p{L}\p{N}])/gu, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** The note's headings for the outline panel, in order. */
export function outlineItems(text: string): OutlineItem[] {
  const stack: number[] = [];
  return noteHeadings(text).map((h) => {
    while (stack.length && stack[stack.length - 1] >= h.level) stack.pop();
    const depth = stack.length;
    stack.push(h.level);
    return { line: h.line + 1, level: h.level, text: h.text, label: outlineLabel(h.text) || "#".repeat(h.level), depth };
  });
}

/** Two outlines that show the same thing (so the panel need not draw again). */
export function sameOutline(a: OutlineItem[], b: OutlineItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.line !== y.line || x.level !== y.level || x.text !== y.text) return false;
  }
  return true;
}

/** Index of the last item at or above `line` (1-based), or -1 when `line` is above them all. */
export function currentItem(items: { line: number }[], line: number): number {
  let lo = 0;
  let hi = items.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].line <= line) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** A heading line (`## 제목`): its level, else 0. Same pattern as headings.ts. */
export function headingLevel(line: string): number {
  const m = /^\s{0,3}(#{1,6})[ \t]/.exec(line);
  return m ? m[1].length : 0;
}

/**
 * Last line (1-based) of the section under the heading on line `start`: the line before the next
 * heading of the same or a higher level, or the last line. `#` lines inside code fences don't count.
 * `lineText(n)` gives line n (1-based); `lines` is the line count.
 */
export function sectionEnd(lineText: (n: number) => string, lines: number, start: number, level: number): number {
  const isCode = fenceScanner();
  for (let n = start + 1; n <= lines; n++) {
    const t = lineText(n);
    if (isCode(t)) continue;
    const l = headingLevel(t);
    if (l && l <= level) return n - 1;
  }
  return lines;
}

/**
 * Every heading section in one pass: [heading line, last line] pairs (1-based), nested ones included.
 * `from` is the first body line (below the properties). Sections with nothing under them are left out.
 */
export function allSections(lineAt: Iterable<string>, from = 1): { line: number; level: number; end: number }[] {
  const out: { line: number; level: number; end: number }[] = [];
  const open: { line: number; level: number }[] = [];
  const isCode = fenceScanner();
  let n = 0;
  const close = (level: number, end: number) => {
    while (open.length && open[open.length - 1].level >= level) {
      const h = open.pop()!;
      if (end > h.line) out.push({ line: h.line, level: h.level, end });
    }
  };
  for (const t of lineAt) {
    n++;
    if (n < from) continue;
    if (isCode(t)) continue;
    const l = headingLevel(t);
    if (!l) continue;
    close(l, n - 1);
    open.push({ line: n, level: l });
  }
  close(1, n);
  return out.sort((a, b) => a.line - b.line);
}

/**
 * Pairs the outline items with the read view's heading elements (top-level h1–h6, in order).
 * A heading written `제목\n---` is in the view but not in the outline: such elements are skipped.
 * Returns, for each item, the element index or -1.
 */
export function matchHeadings(items: { level: number; label: string }[], els: { level: number; text: string }[]): number[] {
  const key = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
  const out: number[] = [];
  let j = 0;
  for (const it of items) {
    const want = key(it.label);
    // The same text and level close ahead wins; else the next element of that level.
    let pick = -1;
    for (let k = j; k < els.length && k < j + 8; k++) {
      if (els[k].level === it.level && key(els[k].text) === want) {
        pick = k;
        break;
      }
    }
    if (pick < 0) for (let k = j; k < els.length; k++) if (els[k].level === it.level) {
      pick = k;
      break;
    }
    out.push(pick);
    if (pick >= 0) j = pick + 1;
  }
  return out;
}

/**
 * Pairs the outline items with the read view's heading elements by where they are written:
 * `heads` (renderedHeadings) says, for each heading the view draws, its line, whether it is a `#`
 * heading and the text it shows. A `제목\n---` or HTML heading never takes an item, even with the
 * same text and level. When the view has other headings than `heads` (an HTML heading inside a
 * paragraph, a view not yet drawn again), each of `heads` takes, in order, the next element with its
 * level and shown text. One that finds none (its text changed after drawing, as with a formula) takes
 * nothing; its element, whose text is not the one looked for, is not taken by a later one either.
 * `levels` and `texts` are the elements' levels and texts, in order. Returns, for each item, the
 * element index or -1.
 */
export function pairByLine(
  items: { line: number; level: number }[],
  heads: { line: number; level: number; atx: boolean; text?: string }[],
  levels: number[],
  texts: string[] = [],
): number[] {
  const key = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
  let at: number[];
  if (heads.length === levels.length && heads.every((h, k) => h.level === levels[k])) at = heads.map((_, k) => k);
  else {
    at = [];
    let j = 0;
    for (const h of heads) {
      const want = key(h.text ?? "");
      let k = j;
      while (k < levels.length && !(levels[k] === h.level && key(texts[k] ?? "") === want)) k++;
      if (k < levels.length) j = k + 1;
      at.push(k < levels.length ? k : -1);
    }
  }
  const byLine = new Map<number, number>();
  heads.forEach((h, k) => h.atx && byLine.set(h.line, k));
  return items.map((it) => {
    const k = byLine.get(it.line);
    return k !== undefined && heads[k].level === it.level ? at[k] : -1;
  });
}
