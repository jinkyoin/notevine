// SCR-04, FR-EDT-12, FR-EDT-15: the field of a sheet or table cell in the editor. Text wraps inside the cell and the row grows
// with it: a hidden copy of the text (the sizer) sets the cell's height, the textarea lies over it. Columns get a width of
// their own (see columnWidth), so typing never lays out the whole table again: a large sheet stays quick.
import { breaksToLines, linesToBreaks } from "../lib/cellBreak";

function div(cls: string) {
  const e = document.createElement("div");
  e.className = cls;
  return e;
}

/** A cell's field in its wrapper (sizer first). `cls`: the field's own class. */
export function makeField(cls: string): { wrap: HTMLDivElement; field: HTMLTextAreaElement } {
  const wrap = div("cm-cell-wrap");
  const field = document.createElement("textarea");
  field.className = `cm-cell-field ${cls}`;
  field.rows = 1;
  field.spellcheck = false;
  const sizer = div("cm-cell-size");
  sizer.textContent = "\u200b";
  wrap.append(sizer, field);
  return { wrap, field };
}

/** Has the sizer hold the field's text again. */
export function syncSizer(field: HTMLTextAreaElement) {
  const sizer = field.previousElementSibling;
  // The zero-width space gives a last empty line its height.
  if (sizer) sizer.textContent = field.value + "​";
}

/**
 * For a grid's `scroll` events (capturing: they don't bubble). The text grows before the cell does: a field must not stay
 * scrolled down a line. Not asked while typing, which would lay a large sheet out once more at every key.
 */
export function keepTop(e: Event) {
  const field = e.target;
  if (field instanceof HTMLTextAreaElement && field.scrollTop) field.scrollTop = 0;
}

/** Shows the stored text `text` in the field: `<br>` as a line break. */
export function setField(field: HTMLTextAreaElement, text: string) {
  const value = breaksToLines(text);
  if (field.value === value) return;
  field.value = value;
  syncSizer(field);
}

/** The field's text as it is stored. */
export const fieldText = (field: HTMLTextAreaElement) => linesToBreaks(field.value);

/**
 * Whether the caret is on the first (`up`) or last line of the field's text as it wraps: only there do the up and down
 * keys leave the cell. Measured on the sizer, which holds the same text at the same width. Without layout (tests), by
 * the line breaks alone.
 */
export function onEdgeLine(field: HTMLTextAreaElement, up: boolean): boolean {
  const at = up ? field.selectionStart : field.selectionEnd;
  const value = field.value;
  const logical = up ? !value.slice(0, at).includes("\n") : !value.slice(at).includes("\n");
  const sizer = field.previousElementSibling as HTMLElement | null;
  const text = sizer?.firstChild;
  const box = sizer?.getBoundingClientRect();
  if (!logical || !sizer || !(text instanceof Text) || !box?.height) return logical;
  const range = document.createRange();
  let rect: DOMRect | undefined;
  try {
    range.setStart(text, Math.min(at, text.length));
    range.collapse(true);
    rect = range.getClientRects()[0];
    if (!rect && at < text.length) {
      range.setEnd(text, at + 1);
      rect = range.getClientRects()[0];
    }
  } catch {
    return logical;
  }
  if (!rect) return logical;
  const line = parseFloat(getComputedStyle(sizer).lineHeight) || rect.height || 18;
  return up ? rect.top - box.top < line * 0.75 + 3 : box.bottom - rect.bottom < line * 0.75 + 3;
}

/**
 * A grid's font as a canvas takes it (`css`, `bold` for the heading at 600, `heavy` for the total row at 700) and the
 * width of one digit in each as numbers are drawn (tabular-nums: every digit as wide), 0 where it couldn't be measured.
 */
export type Font = { css: string; bold: string; heavy: string; size: number; digit: [number, number, number] };
let ctx: CanvasRenderingContext2D | null | undefined;

/**
 * The font of a grid's cells (class `cls`, inside `host`), as it is now: the user may change the app's font and the
 * note's zoom.
 */
export function gridFont(host: HTMLElement = document.body, cls = "cm-sheet"): Font {
  const probe = div(cls);
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  host.append(probe);
  const s = getComputedStyle(probe);
  const size = parseFloat(s.fontSize) || 13;
  const family = s.fontFamily || "sans-serif";
  // A canvas can't draw tabular digits, which are wider than most of the font's own: measure ten of them on the page.
  const digit = [400, 600, 700].map((weight) => {
    const span = document.createElement("span");
    span.style.cssText = `font-weight:${weight};font-variant-numeric:tabular-nums;white-space:pre`;
    span.textContent = "0123456789";
    probe.append(span);
    return span.getBoundingClientRect().width / 10;
  }) as Font["digit"];
  probe.remove();
  return { css: `${size}px ${family}`, bold: `600 ${size}px ${family}`, heavy: `700 ${size}px ${family}`, size, digit };
}

export const sameFont = (a: Font, b: Font) => JSON.stringify(a) === JSON.stringify(b);

/** Room around a cell's text: its padding (6px each side) and the focus ring. */
const ROOM = 14;

/**
 * A number as a cell shows it (`1,234.5`, `-3`, `12%`, `1,200원`): drawn with tabular digits and never wrapped (App.css
 * `.num`). It takes every text the sheet counts as a number (parseNumber), so no `.num` cell is measured as text.
 */
export const NUMBER_TEXT = /^[-+]?\(?[\d,.]*\d[\d,.]*%?\)?(?:\s*원)?$/;

/**
 * The width of a column holding `texts` (stored text), in px: as wide as its longest line, from 4em to 20em, past which
 * the text wraps in the cell. A number is measured with tabular digits, as it is drawn, so it is never cut or wrapped.
 * `bold`: which of them are drawn bold (`true`: the heading at 600, `"heavy"`: the total row at 700).
 */
export function columnWidth(texts: string[], font: Font, bold: (i: number) => boolean | "heavy" = () => false): number {
  if (ctx === undefined) {
    // jsdom has no canvas: the width then comes from the number of characters.
    const jsdom = typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent);
    ctx = jsdom ? null : document.createElement("canvas").getContext("2d");
  }
  const max = 20 * font.size;
  const measure = (line: string) => (ctx ? ctx.measureText(line).width : line.length * font.size * 0.6);
  let widest = 0;
  // Numbers don't wrap: their column is as wide as they are, even past 20em.
  let number = 0;
  texts.forEach((text, i) => {
    if (!text) return;
    const weight = bold(i);
    if (ctx) ctx.font = weight === "heavy" ? font.heavy : weight ? font.bold : font.css;
    for (const line of breaksToLines(text).split("\n")) {
      if (NUMBER_TEXT.test(line)) {
        // No character is wider than 1em: skip those that can't be the widest.
        if (line.length * font.size <= number) continue;
        const digits = line.replace(/\D/g, "").length;
        const tabular = font.digit[weight === "heavy" ? 2 : weight ? 1 : 0];
        number = Math.max(number, measure(line), tabular ? measure(line.replace(/\d/g, "")) + digits * tabular : 0);
        continue;
      }
      if (widest >= max) continue;
      // A line can't be wider than a full-width character each: skip measuring those that can't be the widest.
      if (line.length * font.size * 1.1 <= widest) continue;
      widest = Math.max(widest, measure(line));
    }
  });
  return Math.ceil(Math.max(4 * font.size, Math.min(max, widest + ROOM), number + ROOM));
}
