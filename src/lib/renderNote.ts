// SCR-04 읽기 모드: 노트 마크다운을 서식이 적용된 HTML로 바꾼다.
// [[링크]]·![[그림]]·==강조==·#태그 같은 Notevine 문법을 더하고, 클릭 처리에 쓸 data-* 속성을 단다.
// 결과는 신뢰하지 않는 HTML이므로 화면에 넣기 전에 반드시 정화(DOMPurify)한다.
// 수식($…$, $$…$$)과 ```mermaid 블록은 원문만 data-* 속성에 담아 두고, 정화가 끝난 뒤 읽기 화면이 그린다.
import { Marked, type Token, type TokenizerAndRendererExtension, type Tokens } from "marked";
import { tx } from "../i18n";
import { calloutHead, type CalloutHead } from "./callout";
import { escapedBreaks } from "./cellBreak";
import { computeTotals, displayCell, formatNumber, parseSheet } from "./sheet";
import { evaluateSheet } from "./sheetFormula";
import { mergeEnd, mergeTops } from "./sheetMerge";
import { VIDEO_FILE, youtubeId, youtubeStart } from "./video";

const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/;

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function splitTarget(inner: string) {
  const bar = inner.indexOf("|");
  const head = bar < 0 ? inner : inner.slice(0, bar);
  const hash = head.indexOf("#");
  return {
    target: (hash < 0 ? head : head.slice(0, hash)).trim(),
    heading: hash < 0 ? null : head.slice(hash + 1).trim() || null,
    alias: bar < 0 ? null : inner.slice(bar + 1).trim(),
  };
}

const wiki: TokenizerAndRendererExtension = {
  name: "wiki",
  level: "inline",
  start: (src) => src.match(/!?\[\[/)?.index,
  tokenizer(src) {
    const m = /^(!?)\[\[([^[\]\n]+?)\]\]/.exec(src);
    if (!m) return undefined;
    const { target, heading, alias } = splitTarget(m[2]);
    // [[#제목]] points at a heading in the same note.
    if (!target && !heading) return undefined;
    return { type: "wiki", raw: m[0], embed: m[1] === "!", target, heading, alias };
  },
  renderer(t) {
    const { embed, target, heading, alias } = t as unknown as {
      embed: boolean;
      target: string;
      heading: string | null;
      alias: string | null;
    };
    if (embed && VIDEO_FILE.test(target)) return `<video data-embed="${esc(target)}" controls preload="metadata"></video>`;
    if (embed && IMAGE.test(target)) {
      const width = alias && /^\d+$/.test(alias) ? ` width="${alias}"` : "";
      return `<img data-embed="${esc(target)}" alt="${esc(alias && !width ? alias : target)}"${width}>`;
    }
    const h = heading ? ` data-heading="${esc(heading)}"` : "";
    // Only the name shows; the folder is in the link, not in the text read.
    const name = target.slice(target.lastIndexOf("/") + 1);
    const label = alias || (heading ? (target ? `${name} › ${heading}` : heading) : name);
    const link = `<a href="#" class="wikilink" data-target="${esc(target)}"${h}>${esc(label)}</a>`;
    // ![[노트]] / ![[노트#제목]]: the read view puts the note's text under the link.
    // Other files (![[견적서.xlsx]]) stay links.
    const file = /\.[a-z0-9]{1,8}$/i.test(target) && !/\.md$/i.test(target);
    if (embed && !file) return `<span class="note-embed" data-note-embed="${esc(target)}"${h}>${link}</span>`;
    return link;
  },
};

const highlight: TokenizerAndRendererExtension = {
  name: "highlight",
  level: "inline",
  start: (src) => src.indexOf("=="),
  tokenizer(src) {
    const m = /^==(?=\S)([^\n]*?\S)==/.exec(src);
    if (!m) return undefined;
    return { type: "highlight", raw: m[0], tokens: this.lexer.inlineTokens(m[1]) };
  },
  renderer(t) {
    return `<mark>${this.parser.parseInline((t as Tokens.Generic).tokens!)}</mark>`;
  },
};

const PUNCT = /[\p{P}\p{S}]/u;

/**
 * `**전이 학습(transfer learning)**의`: the standard rule won't close bold when the text
 * ends with punctuation and a letter follows the marker (or open it when the text starts
 * with punctuation after a letter), and Korean puts a particle right there. Such a pair
 * is taken as bold/italic too; every other one is left to the standard rule.
 */
/**
 * `~~ text~~`: GFM only strikes when no space touches the inner side of the tildes, so a
 * note written as "~~ 할 일~~" (or made by selecting a word with its space) showed the
 * tildes. Such a pair is struck too; the space inside is dropped.
 */
const looseStrike: TokenizerAndRendererExtension = {
  name: "looseStrike",
  level: "inline",
  start: (src) => src.indexOf("~~"),
  tokenizer(src) {
    const m = /^~~(?!~)([^\n]*?)~~(?!~)/.exec(src);
    const inner = m?.[1].trim();
    if (!m || !inner || inner.includes("~~")) return undefined;
    return { type: "looseStrike", raw: m[0], tokens: this.lexer.inlineTokens(inner) };
  },
  renderer(t) {
    return `<del>${this.parser.parseInline((t as Tokens.Generic).tokens!)}</del>`;
  },
};

const cjkEmphasis: TokenizerAndRendererExtension = {
  name: "cjkEmphasis",
  level: "inline",
  start: (src) => src.indexOf("*"),
  tokenizer(src) {
    const m = /^(\*\*|\*(?!\*))(?=\S)([^\n]*?\S)\1(?!\*)/.exec(src);
    if (!m) return undefined;
    const inner = m[2];
    if (!PUNCT.test(inner[0]) && !PUNCT.test(inner[inner.length - 1])) return undefined;
    if (m[1] === "*" && inner.includes("*")) return undefined;
    return { type: "cjkEmphasis", raw: m[0], strong: m[1] === "**", tokens: this.lexer.inlineTokens(inner) };
  },
  renderer(t) {
    const tagName = (t as unknown as { strong: boolean }).strong ? "strong" : "em";
    return `<${tagName}>${this.parser.parseInline((t as Tokens.Generic).tokens!)}</${tagName}>`;
  },
};

const tag: TokenizerAndRendererExtension = {
  name: "tag",
  level: "inline",
  // Only a "#" at the start or after whitespace begins a tag ("a#b" stays text).
  start(src) {
    const m = /(^|\s)#[^\s#]/.exec(src);
    return m ? m.index + m[1].length : undefined;
  },
  tokenizer(src) {
    const m = /^#([^\s#.,;:!?()[\]{}<>"'`]+)/.exec(src);
    if (!m) return undefined;
    return { type: "tag", raw: m[0], name: m[1] };
  },
  renderer(t) {
    const name = (t as unknown as { name: string }).name;
    return `<a href="#" class="tag" data-tag="${esc(name)}">#${esc(name)}</a>`;
  },
};

/** Formula source for data-tex, percent-encoded: DOMPurify drops attributes holding "-->" or "]>". */
const texAttr = (tex: string) => encodeURIComponent(tex);

/** `$$ … $$` on lines of their own: a display formula. */
const mathBlock: TokenizerAndRendererExtension = {
  name: "mathBlock",
  level: "block",
  start: (src) => src.match(/^ {0,3}\$\$/m)?.index,
  tokenizer(src) {
    const m = /^ {0,3}\$\$([\s\S]+?)\$\$[ \t]*(?:\n|$)/.exec(src);
    if (!m || !m[1].trim()) return undefined;
    return { type: "mathBlock", raw: m[0], tex: m[1].trim() };
  },
  renderer(t) {
    const tex = (t as unknown as { tex: string }).tex;
    return `<div class="math math-block" data-tex="${texAttr(tex)}">${esc(`$$${tex}$$`)}</div>\n`;
  },
};

/**
 * `$x^2$` inside a line. Like pandoc, the opening `$` is followed and the closing one
 * preceded by a non-space, and the closing one is not followed by a digit, so
 * "$5 and $10" stays text. `\$` is a plain dollar sign.
 */
const mathInline: TokenizerAndRendererExtension = {
  name: "mathInline",
  level: "inline",
  start(src) {
    const m = /(?<!\\)\$/.exec(src);
    return m?.index;
  },
  tokenizer(src) {
    const m = /^\$\$(?!\s)([^\n]*?\S)\$\$|^\$(?![\s$])((?:\\.|[^\\$\n])*?[^\s\\])\$(?!\d)/.exec(src);
    if (!m) return undefined;
    return { type: "mathInline", raw: m[0], tex: m[1] ?? m[2], display: m[1] !== undefined };
  },
  renderer(t) {
    const { tex, display } = t as unknown as { tex: string; display: boolean };
    const cls = display ? "math math-block" : "math";
    return `<span class="${cls}" data-tex="${texAttr(tex)}">${esc(display ? `$$${tex}$$` : `$${tex}$`)}</span>`;
  },
};

/** ` ^id` ending a line marks a block ([[노트#^id]]): hidden, kept as a jump target. */
const blockId: TokenizerAndRendererExtension = {
  name: "blockId",
  level: "inline",
  start(src) {
    return /[ \t]\^[A-Za-z0-9-]+[ \t]*(?:\n|$)/.exec(src)?.index;
  },
  tokenizer(src) {
    const m = /^[ \t]\^([A-Za-z0-9-]+)[ \t]*(?=\n|$)/.exec(src);
    return m ? { type: "blockId", raw: m[0], id: m[1].toLowerCase() } : undefined;
  },
  renderer(t) {
    return `<span class="block-id" data-block="${esc((t as unknown as { id: string }).id)}"></span>`;
  },
};

/**
 * A line starting with a Korean-style date ("2026. 06. 22 ~ …") is text, not a list
 * numbered from 2026 whose marker juts out to the left.
 */
const koDate: TokenizerAndRendererExtension = {
  name: "koDate",
  level: "block",
  tokenizer(src) {
    const m = /^ {0,3}\d{4}\. {0,2}\d{1,2}\. {0,2}\d{1,2}\b[^\n]*(?:\n|$)/.exec(src);
    if (!m) return undefined;
    const text = m[0].trim();
    return { type: "paragraph", raw: m[0], text, tokens: this.lexer.inline(text) };
  },
};

/** ```sheet block → read-only table. Every cell goes through esc(), then its `<br>` is a line break again; formulas show only their result, other cells show the typed text. */
function renderSheetHtml(body: string): string | false {
  const rows = parseSheet(body);
  if (rows.length === 0) return false;
  const grid = evaluateSheet(rows);
  const tops = mergeTops(rows);
  const cell = (tag: "th" | "td", cls: string, text: string, span = 1) =>
    `<${tag}${cls ? ` class="${cls}"` : ""}${span > 1 ? ` rowspan="${span}"` : ""}>${escapedBreaks(esc(text))}</${tag}>`;
  const line = (r: number) =>
    "<tr>" +
    grid[r]
      .map((e, c) => {
        if (tops[r][c] !== r) return ""; // part of the merged cell above
        const raw = rows[r][c] ?? "";
        const text = raw.startsWith("=") ? displayCell(e) : raw;
        // sheet-title, sheet-first: what stays in place when a large sheet scrolls (App.css).
        if (r === 0) return cell("th", c ? "sheet-title" : "sheet-title sheet-first", text);
        const cls = e.kind === "number" ? "num" : e.kind === "error" ? "err" : "";
        return cell("td", c ? cls : `${cls} sheet-first`.trim(), text, mergeEnd(tops, r, c) - r + 1);
      })
      .join("") +
    "</tr>";
  const head = `<thead>${line(0)}</thead>`;
  const bodyRows = grid.slice(1).map((_, i) => line(i + 1)).join("");
  const totals = computeTotals(rows);
  const totalRow = totals
    ? '<tr class="sheet-total">' +
      totals
        .map((t, c) => {
          if (c === 0) return cell("td", "sheet-first", tx("합계"));
          if (t.kind === "sum") return cell("td", "num", formatNumber(t.value));
          if (t.kind === "error") return cell("td", "err", "#오류");
          return cell("td", "", "");
        })
        .join("") +
      "</tr>"
    : "";
  return `<div class="sheet-box"><table class="sheet-block">${head}<tbody>${bodyRows}${totalRow}</tbody></table></div>
`;
}

function makeMarked() {
  const m = new Marked({ gfm: true, breaks: true });
  m.use({
    extensions: [koDate, mathBlock, wiki, highlight, cjkEmphasis, looseStrike, tag, mathInline, blockId],
    renderer: {
      // Clickable task boxes: data-task is the n-th task in the note (see toggleTask).
      // ```mermaid blocks show as code until drawn. The source stays in the <code> text, not an
      // attribute: DOMPurify drops attributes containing "-->", and every arrow has one.
      code({ text, lang }) {
        const kind = (lang ?? "").trim().toLowerCase();
        if (kind === "sheet") return renderSheetHtml(text);
        if (kind !== "mermaid") return false;
        return `<div class="mermaid-block" data-mermaid=""><pre><code>${esc(text)}</code></pre></div>\n`;
      },
      // "> [!중요] 제목": a colored box (see callout.ts) instead of a plain quote.
      blockquote({ tokens }) {
        const callout = quoteCallout(tokens);
        if (!callout) return false;
        const { head, rest } = callout;
        const body = this.parser.parse([...(rest.trim() ? m.lexer(rest) : []), ...tokens.slice(1)]);
        const title = head.title ? (m.parseInline(head.title, { async: false }) as string) : esc(head.type.label);
        const { kind, icon } = head.type;
        return (
          `<div class="callout callout-${kind}"><div class="callout-title"><span class="callout-icon">${esc(icon)}</span>` +
          `${title}</div>${body.trim() ? `<div class="callout-body">${body}</div>` : ""}</div>\n`
        );
      },
      checkbox({ checked }) {
        return `<input type="checkbox" class="task"${checked ? " checked" : ""}> `;
      },
      image({ href, title, text }) {
        const t = title ? ` title="${esc(title)}"` : "";
        // ![제목](YouTube address): a box the read view turns into the YouTube player.
        const yt = youtubeId(href);
        if (yt) return `<span class="nv-video" data-youtube="${yt}" data-start="${youtubeStart(href)}" data-title="${esc(text)}"></span>`;
        if (VIDEO_FILE.test(href) && !/^[a-z][a-z0-9+.-]*:/i.test(href)) {
          return `<video data-embed="${esc(href)}" data-md="1" controls preload="metadata"></video>`;
        }
        // Web images are not fetched (no network use without asking): show a link instead.
        if (/^https?:/i.test(href)) return `<a href="#" class="external" data-url="${esc(href)}"${t}>[그림] ${esc(text || href)}</a>`;
        if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return esc(text);
        return `<img data-embed="${esc(href)}" data-md="1" alt="${esc(text)}"${t}>`;
      },
      link({ href, title, tokens }) {
        const t = title ? ` title="${esc(title)}"` : "";
        const body = this.parser.parseInline(tokens);
        if (/^(https?:|mailto:)/i.test(href)) return `<a href="#" class="external" data-url="${esc(href)}"${t}>${body}</a>`;
        return `<a href="#" class="wikilink" data-dest="${esc(href)}"${t}>${body}</a>`;
      },
    },
  });
  return m;
}

const marked = makeMarked();

/** The callout a quote is drawn as, with the text of its first paragraph after the marker's line; null for a plain quote. */
function quoteCallout(tokens: Token[]): { head: CalloutHead; rest: string } | null {
  const first = tokens[0];
  if (first?.type !== "paragraph") return null;
  const { text } = first as Tokens.Paragraph;
  const line = text.split("\n")[0];
  const head = calloutHead(line);
  return head && { head, rest: text.slice(line.length + 1) };
}

/** A callout of a note, for plugins (FR-EXT-02). */
export interface NoteCallout {
  /** The type's name as the app shows it: an unknown `[!abc]` is a "참고". */
  type: string;
  /** Its CSS class is `callout-<kind>`, which has the type's color. */
  kind: string;
  icon: string;
  /** Written after the marker, or "". */
  title: string;
  /** What is in the box below its first line, as written, without the `>` marks. */
  text: string;
  /** The title and the text as the read view draws them: not sanitized yet. */
  titleHtml: string;
  html: string;
  /** 1-based line of the marker. */
  line: number;
}

/** The callouts the read view draws, in order, also those inside lists and other callouts. */
export function noteCallouts(text: string): NoteCallout[] {
  if (!text.includes("[!")) return [];
  const front = FRONTMATTER.exec(text)?.[0] ?? "";
  const lines = (s: string) => s.split("\n").length - 1;
  const out: NoteCallout[] = [];
  // A block's raw texts, put together, are the lines it is written on, without the marks around it.
  const walk = (tokens: Token[], start: number) => {
    let line = start;
    for (const t of tokens) {
      if (t.type === "blockquote") {
        const q = t as Tokens.Blockquote;
        const callout = quoteCallout(q.tokens);
        if (callout) {
          const { head, rest } = callout;
          const { label, kind, icon } = head.type;
          const html = marked.parser([...(rest.trim() ? marked.lexer(rest) : []), ...q.tokens.slice(1)]);
          out.push({ type: label, kind, icon, title: head.title, text: q.text.split("\n").slice(1).join("\n").trim(), titleHtml: inlineToHtml(head.title), html, line });
        }
        walk(q.tokens, line);
      } else if (t.type === "list") {
        let at = line;
        for (const item of (t as Tokens.List).items) {
          walk(item.tokens, at);
          at += lines(item.raw);
        }
      }
      line += lines(t.raw);
    }
  };
  walk(marked.lexer(text.slice(front.length)), 1 + lines(front));
  return out;
}

/** A table cell's text → HTML (not yet sanitized), formatted as the read view formats it (FR-EDT-15). */
export function inlineToHtml(text: string): string {
  return marked.parseInline(text, { async: false }) as string;
}

/** Note text → HTML (not yet sanitized). Properties (frontmatter) are left to the properties panel. */
export function noteToHtml(text: string): string {
  return marked.parse(text.replace(FRONTMATTER, ""), { async: false }) as string;
}

/** A drawn heading: where it is written (1-based line), its level, how, and its text. */
export interface DrawnHeading {
  line: number;
  level: number;
  /** Written with `#`. False for `제목\n---` and for HTML (`<h3>…</h3>`): those are not in the outline. */
  atx: boolean;
  /** As the read view shows it (its textContent there). */
  text: string;
}

/** h1–h6 at the top of some HTML, as the read view will have them. The template is inert: nothing runs or loads. */
function htmlHeadings(html: string): { level: number; text: string }[] {
  if (typeof document === "undefined") return [];
  const t = document.createElement("template");
  t.innerHTML = html;
  return [...t.content.children].filter((e) => /^H[1-6]$/.test(e.tagName)).map((e) => ({ level: Number(e.tagName[1]), text: e.textContent ?? "" }));
}

/**
 * The headings the read view draws at its top level (h1–h6 directly in it), in order, with the
 * line each is written on. Headings from HTML blocks are in the list too (not `#` headings), so
 * the outline (SCR-31) can find its heading by line, not by text another heading may share.
 */
export function renderedHeadings(text: string): DrawnHeading[] {
  const front = FRONTMATTER.exec(text)?.[0] ?? "";
  const lines = (s: string) => s.split("\n").length - 1;
  let line = 1 + lines(front);
  const out: DrawnHeading[] = [];
  // The block tokens' raw text, put together, is the note (with \r\n as \n): it counts the lines.
  for (const t of marked.lexer(text.slice(front.length))) {
    if (t.type === "html") for (const h of htmlHeadings(t.raw)) out.push({ line, ...h, atx: false });
    else if (t.type === "heading" || /<h[1-6]/i.test(t.raw)) {
      // Drawn by the same renderer as the read view (`*a*` → "a", `[[노트#제목]]` → "노트 › 제목").
      // HTML headings in a paragraph (`글 <h2>…</h2>`) come out of it to the top there too,
      // so they are in the list (not `#` headings) and keep the order the read view has.
      const shown = htmlHeadings(marked.parser([t]));
      if (t.type === "heading") {
        const h = t as Tokens.Heading;
        const own = shown[0]?.level === h.depth ? shown.shift()! : null;
        out.push({ line, level: h.depth, atx: /^ {0,3}#/.test(t.raw), text: own?.text ?? h.text });
      }
      for (const h of shown) out.push({ line, ...h, atx: false });
    }
    line += lines(t.raw);
  }
  return out;
}

/**
 * Flips the `index`-th task box ("- [ ]" ↔ "- [x]") in the note text, counting
 * the same way the rendered view does (not inside code fences or frontmatter).
 * Null when there is no such task.
 */
export function toggleTask(text: string, index: number): string | null {
  const fm = FRONTMATTER.exec(text);
  const start = fm ? fm[0].length : 0;
  const lines = text.slice(start).split("\n");
  let fence: string | null = null;
  let n = 0;
  for (let i = 0; i < lines.length; i++) {
    const f = /^\s*(```|~~~)/.exec(lines[i]);
    if (f) {
      if (!fence) fence = f[1];
      else if (f[1] === fence) fence = null;
      continue;
    }
    if (fence) continue;
    const m = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)]) \[)([ xX])\]/.exec(lines[i]);
    if (!m) continue;
    if (n++ === index) {
      lines[i] = m[1] + (m[2] === " " ? "x" : " ") + lines[i].slice(m[1].length + 1);
      return text.slice(0, start) + lines.join("\n");
    }
  }
  return null;
}
