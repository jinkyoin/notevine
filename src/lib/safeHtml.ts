import DOMPurify from "dompurify";
import { inlineToHtml, noteToHtml } from "./renderNote";
import { safeStyle } from "../editor/colors";

// Text/background colors (SCR-04) are the only styles kept; anything else, urls
// included, is dropped so the page can't load from the network.
DOMPurify.addHook("uponSanitizeAttribute", (_node, data) => {
  if (data.attrName !== "style") return;
  const s = safeStyle(data.attrValue);
  if (s) data.attrValue = s;
  else data.keepAttr = false;
});

/** SVG can load from the network by its own links, and an image map's links would
 * move the app window. Mermaid and math are drawn after this, by their own libraries. */
const OPTIONS = {
  FORBID_TAGS: ["style", "iframe", "object", "embed", "form", "svg", "image", "feimage", "map", "area"],
  FORBID_ATTR: ["src", "srcset", "action", "formaction", "background", "poster", "usemap"],
};

/** Sanitized HTML. Nothing in it may load from the network: `src` comes only from us. */
export function safeHtml(text: string): string {
  return DOMPurify.sanitize(noteToHtml(text), OPTIONS);
}

/** A table cell's text as sanitized HTML, for the editor's table grid (FR-EDT-13). */
export function safeInlineHtml(text: string): string {
  return DOMPurify.sanitize(inlineToHtml(text), OPTIONS);
}

/**
 * Many table cells at once, as safeInlineHtml gives each: a big table opens without setting up the sanitizer for every
 * cell. Cells with HTML of their own (a `<` other than `<br>`) may leave a tag open, so they go one by one; the rest
 * are made by marked alone, with every tag closed, and are sanitized together, each in its own span.
 */
export function safeInlineHtmlMany(texts: string[]): string[] {
  const out: string[] = new Array(texts.length);
  const batch: number[] = [];
  texts.forEach((t, i) => {
    if (/<(?!br\s*\/?>)/i.test(t)) out[i] = safeInlineHtml(t);
    else batch.push(i);
  });
  if (!batch.length) return out;
  const html = batch.map((i) => `<span>${inlineToHtml(texts[i])}</span>`).join("");
  const spans = [...DOMPurify.sanitize(html, { ...OPTIONS, RETURN_DOM_FRAGMENT: true }).children];
  batch.forEach((i, k) => {
    out[i] = spans.length === batch.length ? spans[k].innerHTML : safeInlineHtml(texts[i]);
  });
  return out;
}
