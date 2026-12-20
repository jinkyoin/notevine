// 코드 펜스(``` / ~~~) 판정. 목차·제목 접기·[[#제목]] 링크가 같은 규칙으로 코드 블록을 건너뛴다.
// CommonMark: 여는 펜스는 들여쓰기 3칸 이하에 같은 문자 3개 이상(``` 뒤 정보 글에는 `가 없어야 함).
// 닫는 펜스는 여는 것과 같은 문자로 길이가 같거나 길고, 뒤에는 공백만 온다.
// 목록 항목·인용(>) 안에서 연 펜스는 그 목록·인용이 끝나면 함께 끝난다: 펜스를 연 곳보다
// 덜 들여 쓴 글 줄이나 인용 표시가 줄어든 줄이 오면 코드가 끝나고, 그 줄은 다시 본문으로 본다.

/** An open code fence: its character and length. */
export interface Fence {
  ch: "`" | "~";
  len: number;
}

const OPEN = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE = /^\s{0,3}(`{3,}|~{3,})[ \t]*$/;
/** A list item's mark and the spaces after it: what follows starts the item's own column. */
const ITEM = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$)/;
/** One `>` mark in front of a line (up to 3 spaces before it and one after it). */
const QUOTE = /^ {0,3}>[ ]?/;

/** A heading or a rule (`---`, `* * *`): no text line carries on from it. */
const HEAD_OR_RULE = /^ {0,3}(?:#{1,6}(?:\s|$)|([-*_])[ \t]*(?:\1[ \t]*){2,}$)/;

/** The fence this line opens, or null. */
export function fenceOpen(line: string): Fence | null {
  const m = OPEN.exec(line);
  if (!m) return null;
  const ch = m[1][0] as Fence["ch"];
  if (ch === "`" && m[2].includes("`")) return null;
  return { ch, len: m[1].length };
}

/** Whether this line closes `fence`. */
export function fenceCloses(fence: Fence, line: string): boolean {
  const m = CLOSE.exec(line);
  return !!m && m[1][0] === fence.ch && m[1].length >= fence.len;
}

/** Columns of space in front of the text (a tab goes to the next multiple of 4). */
function indentOf(s: string): number {
  let col = 0;
  for (const c of s) {
    if (c === " ") col++;
    else if (c === "\t") col += 4 - (col % 4);
    else break;
  }
  return col;
}

/** `s` without up to `cols` columns of space in front. */
function dedent(s: string, cols: number): string {
  let col = 0;
  let i = 0;
  while (i < s.length && col < cols && (s[i] === " " || s[i] === "\t")) {
    col += s[i] === "\t" ? 4 - (col % 4) : 1;
    i++;
  }
  return s.slice(i);
}

/** How many `>` marks (at most `max`) a line starts with, and the rest of it. */
function quoteOf(line: string, max = Infinity): { depth: number; rest: string } {
  let depth = 0;
  let rest = line;
  for (let m: RegExpExecArray | null; depth < max && (m = QUOTE.exec(rest)); depth++) rest = rest.slice(m[0].length);
  return { depth, rest };
}

/**
 * Reads a note line by line, in order, and says for each whether it is code (inside a fence,
 * or a fence line itself) rather than text. Make a new one for each pass over a note.
 *
 * Containers are kept in the order they nest: quotes outside the lists (`> - item`), the list items
 * (`- item` and the ones inside it), and quotes inside the innermost item (`- item` / `  > quote`).
 * A quote inside an item ending does not end the item.
 */
export function fenceScanner(): (line: string) => boolean {
  /** The open fence, with what it was opened in: quotes outside the lists, the item's text column (0 outside lists), quotes inside the item. */
  let fence: (Fence & { outer: number; inner: number; child: number }) | null = null;
  /** Text columns of the list items being read, outermost first. */
  let lists: number[] = [];
  /** Quotes the lists are in. */
  let listDepth = 0;
  /** The line before can go on (paragraph text, or code in an open fence): only then a less indented text line still belongs to the item. */
  let para = false;

  /** The line read as text: updates the lists and says whether it opens a fence. */
  const text = (line: string): boolean => {
    let outer = 0;
    let rest = line;
    if (lists.length) {
      const o = quoteOf(line, listDepth);
      // The quote around the lists ended: so did they.
      if (o.depth < listDepth) lists = [];
      else {
        outer = listDepth;
        rest = o.rest;
      }
    }
    if (!lists.length) ({ depth: outer, rest } = quoteOf(line));
    if (!rest.trim()) {
      para = false;
      return false;
    }
    const ind = indentOf(rest);
    // Items whose text this line does not reach end, unless it carries on a paragraph in them: not
    // after a blank line, code, a heading or a rule, nor when the line starts a block of its own
    // (a heading, rule, quote, fence or another item).
    if (lists.length && ind < lists[lists.length - 1] && (!para || HEAD_OR_RULE.test(rest) || /^\s{0,3}(#|>|`{3}|~{3}|[-*+](\s|$)|\d{1,9}[.)](\s|$))/.test(rest))) {
      while (lists.length && ind < lists[lists.length - 1]) lists.pop();
      if (!lists.length) ({ depth: outer, rest } = quoteOf(line));
    }
    // Inside the innermost item: its text starts at `inner`.
    const inner = lists.length && ind >= lists[lists.length - 1] ? lists[lists.length - 1] : 0;
    let content = inner ? dedent(rest, inner) : rest;
    const item = HEAD_OR_RULE.test(content) ? null : ITEM.exec(content);
    if (item) {
      if (!lists.length) listDepth = outer;
      const column = inner + (indentOf(item[0].replace(/[^\s]/g, " ")) || item[0].length);
      lists.push(column);
      // "- ```": the item's text is a fence.
      const own = content.slice(item[0].length);
      const open = fenceOpen(own);
      para = !open && !!own.trim() && !HEAD_OR_RULE.test(own);
      if (open) fence = { ...open, outer: listDepth, inner: column, child: 0 };
      return !!open;
    }
    // Quotes inside the item.
    let child = 0;
    if (inner) ({ depth: child, rest: content } = quoteOf(content));
    const open = fenceOpen(content);
    // Text 4 columns in is code, unless a paragraph goes on.
    para = !open && !!content.trim() && !HEAD_OR_RULE.test(content) && (para || indentOf(content) < 4);
    if (open) fence = { ...open, outer: lists.length ? listDepth : outer, inner, child };
    return !!open;
  };

  return (line) => {
    if (fence) {
      // In code, only the containers the fence was opened in are taken off: a `>` after them is code.
      const o = quoteOf(line, fence.outer);
      let ended = o.depth < fence.outer;
      let rest = o.rest;
      if (!ended && fence.inner) {
        if (rest.trim() && indentOf(rest) < fence.inner) ended = true;
        else rest = dedent(rest, fence.inner);
      }
      if (!ended && fence.child) {
        const c = quoteOf(rest, fence.child);
        if (c.depth < fence.child) ended = true;
        else rest = c.rest;
      }
      if (!ended) {
        const closes = fenceCloses(fence, rest);
        if (closes) fence = null;
        // As in the read view, a less indented text line right after a line of code stays in the item
        // (the closing fence after it is then that code's), but not after the fence itself.
        para = !closes && !!rest.trim();
        return true;
      }
      // The list item or quote around the fence ended: so did the code. The line is read as text.
      fence = null;
    }
    return text(line);
  };
}
