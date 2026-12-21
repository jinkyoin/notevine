// @vitest-environment jsdom
// SCR-04, FR-EDT-12, NFR-PRF-04: 큰 시트에서 글을 칠 때. 열이 넓어지면 브라우저가 표 전체를 다시 배치하고 그리므로, 키마다 넓히지 않는다.
// 시간은 PC 부하에 흔들리므로, 시간이 아니라 열 너비가 바뀐 횟수를 센다.
// @ts-expect-error type error without @types/node package
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { sheetBlock } from "./sheetBlock";

const FENCE = "```";
const views: EditorView[] = [];

function open(rows: string[]) {
  const doc = `앞\n\n${FENCE}sheet\n${rows.join("\n")}\n${FENCE}\n\n뒤\n`;
  const state = EditorState.create({ doc, extensions: [markdown({ base: markdownLanguage }), sheetBlock] });
  ensureSyntaxTree(state, doc.length, 5000);
  const view = new EditorView({ state: state.update({}).state, parent: document.body });
  views.push(view);
  const cell = (r: number, c: number) => view.dom.querySelector<HTMLTextAreaElement>(`textarea[data-r="${r}"][data-c="${c}"]`)!;
  const widths = () => [...view.dom.querySelectorAll<HTMLElement>(".cm-sheet col")].map((c) => parseFloat(c.style.width));
  /** `text`를 한 글자씩 이어 치고, 열 너비가 바뀐 키의 수를 센다. */
  const type = (r: number, c: number, text: string) => {
    let changes = 0;
    for (const ch of text) {
      const before = widths().join();
      cell(r, c).value += ch;
      cell(r, c).dispatchEvent(new Event("input", { bubbles: true }));
      if (widths().join() !== before) changes++;
    }
    return changes;
  };
  return { view, cell, widths, type };
}
/** 170행이면 513칸으로, 여유를 두는 크기(LARGE)를 막 넘는다. */
const rows = (n: number) => ["품목 | 수량 | 금액", ...Array.from({ length: n }, (_, i) => `품목${i} | ${i + 1} | =B${i + 2}*2`)];
const press = (t: Element) => {
  const e = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  t.dispatchEvent(e);
  return e.defaultPrevented;
};

afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
  document.body.replaceChildren();
  document.head.replaceChildren();
});

describe("a column typed in", () => {
  it("is widened for many keys at once in a large sheet, not at each of them", () => {
    const { cell, type } = open(rows(170));
    cell(100, 1).focus();
    expect(type(100, 1, "1234567890123456")).toBeLessThanOrEqual(4); // 그 열, 결과 열과 합계가 함께 넓어진다
  });

  it("is as wide as its text, at each key, in a small one", () => {
    const { cell, type } = open(rows(20));
    cell(5, 1).focus();
    expect(type(5, 1, "1234567890123456")).toBeGreaterThan(8);
  });

  it("is as wide as its text again when the cell is left, those of results and totals too", () => {
    const { view, cell, widths, type } = open(rows(170));
    cell(100, 1).focus();
    type(100, 1, "12345678");
    const typing = widths();
    cell(100, 1).blur();
    const left = widths();
    expect(left[2]).toBeLessThan(typing[2]);
    expect(left[3]).toBeLessThan(typing[3]);
    expect(parseFloat(view.dom.querySelector<HTMLElement>(".cm-sheet-grid")!.style.width)).toBe(left.reduce((a, b) => a + b));
    // 같은 글로 새로 그린 시트와 같다
    expect(left).toEqual(open(view.state.doc.toString().split("\n").slice(3, -4)).widths());
  });

  it("stays where it is when the cell is left with the mouse (a press must not move the cell under it), until a key leaves one", () => {
    for (const n of [170, 20]) {
      const { view, cell, widths, type } = open(rows(n));
      const down = (t: Element) => t.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      const before = widths();
      cell(5, 1).focus();
      type(5, 1, "12345678");
      cell(5, 1).value = "1"; // 열에서 가장 긴 글을 줄였다
      cell(5, 1).dispatchEvent(new Event("input", { bubbles: true }));
      const typing = widths();
      down(cell(7, 2));
      cell(7, 2).focus();
      expect(widths()).toEqual(typing);
      down(document.body); // 시트 밖
      cell(7, 2).blur();
      expect(widths()).toEqual(typing);
      down(cell(7, 1));
      cell(7, 1).focus();
      cell(7, 1).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      expect(document.activeElement).toBe(cell(8, 1));
      expect(widths()).toEqual(before);
      view.contentDOM.blur();
    }
  });

  it("gets no room past the 20em at which text wraps", () => {
    const { cell, widths, type } = open(rows(170));
    cell(100, 0).focus();
    type(100, 0, "가나다라 ".repeat(8));
    expect(widths()[1]).toBe(260);
  });

  it("always holds the whole number typed, also one wider than 20em", () => {
    const { cell, widths, type } = open(rows(170));
    cell(100, 1).focus();
    cell(100, 1).value = "1".repeat(50);
    type(100, 1, "1111111111");
    expect(widths()[2]).toBeGreaterThanOrEqual(60 * 13 * 0.6);
  });
});

describe("a press on a row number, a column letter or a total", () => {
  const places = ["tbody th", "thead th:nth-child(3)", "thead th", ".cm-sheet-total td:nth-child(3)"];
  it("leaves the focus in the cell typed in: taken away, the sheet's source was shown", () => {
    const { view, cell } = open(rows(5));
    cell(2, 1).focus();
    for (const at of places) expect(press(view.dom.querySelector(`.cm-sheet ${at}`)!), at).toBe(true);
    expect(press(cell(3, 1))).toBe(false); // 다른 칸은 누르면 초점을 받는다
  });

  it("lets a total be selected while no cell has the focus, but not a number or a letter", () => {
    const { view } = open(rows(5));
    expect(places.map((at) => press(view.dom.querySelector(`.cm-sheet ${at}`)!))).toEqual([true, true, true, false]);
  });
});

describe("the fields of a sheet", () => {
  it("are all on the page: the browser undoes typing only in those, and a screen reader finds them", () => {
    const style = document.createElement("style");
    // 칸에 관한 규칙만
    style.textContent = [...(readFileSync("src/App.css", "utf8") as string).replace(/\/\*[^]*?\*\//g, "").matchAll(/[^{}]*\.cm-(?:cell|sheet)[^{}]*\{[^{}]*\}/g)].map((m) => m[0]).join("\n");
    document.head.append(style);
    const { view, cell } = open(rows(10));
    const hidden = () => [...view.dom.querySelectorAll("textarea")].filter((f) => getComputedStyle(f).display === "none" || getComputedStyle(f).visibility === "hidden").length;
    expect(hidden()).toBe(0);
    cell(1, 1).focus();
    cell(2, 1).focus();
    expect(hidden()).toBe(0);
  });
});
