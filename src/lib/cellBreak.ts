// FR-EDT-12, FR-EDT-13: a line break inside a table or sheet cell is stored as `<br>`, as GFM tables do (and as the web
// clip already writes). The editor's cells show it as a real line break; the rows keep the stored text, so a cell is
// only rewritten when its text was changed. The PC and the Android app use the same file.

/** `<br>`, `<br/>`, `<br />`, any case. */
export const BR = /<br\s*\/?>/gi;

/** The stored text of a cell as typed in its field: `<br>` becomes a line break. */
export const breaksToLines = (text: string): string => text.replace(BR, "\n");

/** The text typed in a cell's field as stored: each line break becomes `<br>`. */
export const linesToBreaks = (text: string): string => text.replace(/\r\n?|\n/g, "<br>");

/** A cell's stored text without the blank lines at its ends (a cell copied in a spreadsheet comes with one at its end). */
export const trimBreaks = (text: string): string => text.replace(/^(?:\s*<br\s*\/?>)+\s*|\s*(?:<br\s*\/?>\s*)+$/gi, "");

/** In HTML already escaped (`&lt;br&gt;`), the `<br>` of a cell made a line break again. Nothing else can come through. */
export const escapedBreaks = (html: string): string => html.replace(/&lt;br\s*\/?&gt;/gi, "<br>");
