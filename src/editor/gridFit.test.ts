// @vitest-environment jsdom
// SCR-04, FR-EDT-12, FR-EDT-15: a grid's columns are measured again once the note is styled and when fonts were loaded.
import { afterEach, beforeEach, expect, it, describe, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { sheetBlock } from "./sheetBlock";
import { findTables, TABLE_GRID_MAX_CELLS, tableBlock } from "./tableBlock";
import { splitRow } from "../lib/mdTable";

vi.mock("../lib/mdTable", async (real) => {
  const mod = await real<typeof import("../lib/mdTable")>();
  return { ...mod, splitRow: vi.fn(mod.splitRow) };
});

const FENCE = "```";
const NUMBER = "98,765,432,100";
const DOCS = {
  sheet: `글\n\n${FENCE}sheet\n항목 | 금액\n가 | ${NUMBER}\n나 | =B2*0\n${FENCE}\n\n끝`,
  table: `글\n\n| 항목 | 금액 |\n| --- | --- |\n| 가 | ${NUMBER} |\n| 나 | 1 |\n\n끝`,
};
const stateOf = (doc: string) => {
  const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), sheetBlock, tableBlock] });
  ensureSyntaxTree(state, doc.length, 10_000);
  return state;
};
// jsdom has no layout: CodeMirror's measuring asks ranges for rectangles.
Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

describe.each(["sheet", "table"] as const)("a %s's columns", (kind) => {
  let view: EditorView;
  let style: HTMLStyleElement;
  const fonts = new EventTarget();
  const size = (px: number) => (style.textContent = `.cm-sheet, .cm-sheet.cm-table { font-size: ${px}px; }`);
  const frames = async () => {
    for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
  };
  const col = () => parseFloat(view.dom.querySelectorAll<HTMLElement>("colgroup col")[2].style.width);
  const want = (px: number) => Math.ceil(NUMBER.length * px * 0.6 + 14); // as jsdom measures
  const sum = () => [...view.dom.querySelectorAll<HTMLElement>("colgroup col")].reduce((w, c) => w + parseFloat(c.style.width), 0);

  beforeEach(() => {
    Object.defineProperty(document, "fonts", { value: fonts, configurable: true });
    document.head.append((style = document.createElement("style")));
    size(14);
    view = new EditorView({ state: stateOf(DOCS[kind]), parent: document.body });
    view.dispatch({ selection: { anchor: 0 } }); // the tree was parsed before the view was there
  });
  afterEach(() => {
    view.destroy();
    view.dom.remove();
    style.remove();
    delete (document as { fonts?: unknown }).fonts;
  });

  it("are measured again once the view has its styles", async () => {
    expect(col()).toBe(want(14));
    size(16); // as CodeMirror's theme, put on the page after the first widgets
    await frames();
    expect(col()).toBe(want(16));
    expect(parseFloat(view.dom.querySelector("table")!.style.width)).toBe(sum());
  });

  it("are measured again when fonts were loaded, the cell typed in and its composition left alone", async () => {
    await frames();
    const field = view.dom.querySelectorAll<HTMLTextAreaElement>("textarea")[kind === "sheet" ? 5 : 3];
    field.focus();
    field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    field.value = kind === "sheet" ? "=B2*1+" : `${NUMBER},한`;
    field.setSelectionRange(2, 2);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    const typed = field.value;
    size(18);
    fonts.dispatchEvent(new Event("loadingdone"));
    await frames();
    expect(col()).toBe(kind === "sheet" ? want(18) : Math.ceil(typed.length * 18 * 0.6 + 14));
    expect(document.activeElement).toBe(field);
    expect([field.value, field.selectionStart]).toEqual([typed, 2]);
    expect(view.state.doc.toString()).toBe(DOCS[kind]);
  });

  it("are left alone after the editor closed", async () => {
    await frames();
    const before = col();
    view.destroy();
    size(20);
    fonts.dispatchEvent(new Event("loadingdone"));
    await frames();
    expect(col()).toBe(before);
  });
});

it("a table too big for a grid is told by its heading and its number of rows, not split into cells at every key", () => {
  const rows = TABLE_GRID_MAX_CELLS; // with the heading, one row over, whatever its width
  const state = stateOf(`| a | b |\n| --- | --- |\n${"| 1 | 2 |\n".repeat(rows)}`);
  const split = vi.mocked(splitRow);
  split.mockClear();
  expect(findTables(state)).toEqual([]);
  expect(split.mock.calls.length).toBeLessThanOrEqual(1);
});
