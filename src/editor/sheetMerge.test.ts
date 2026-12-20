// @vitest-environment jsdom
// FR-EDT-12: merging cells up and down in the sheet grid.
import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import cases from "../lib/sheetMerge.cases.json";
import { flushSheetEdits, sheetBlock, sheetMergeEnv, type MergeAnswer } from "./sheetBlock";

const F = "```";
let view: EditorView;
let asked: { kept: string; cleared: number; formulas: boolean }[];
let answer: () => Promise<MergeAnswer>;
let refused: number;

function open(source: string) {
  asked = [];
  refused = 0;
  answer = async () => null;
  const doc = `앞\n\n${F}sheet\n${source}\n${F}\n`;
  const env = sheetMergeEnv.of({
    ask: (kept, cleared, formulas) => {
      asked.push({ kept, cleared, formulas });
      return answer();
    },
    allowed: () => true,
    refused: () => void refused++,
  });
  const state = EditorState.create({ doc, selection: { anchor: 0 }, extensions: [markdown({ base: markdownLanguage }), history(), sheetBlock, env] });
  ensureSyntaxTree(state, doc.length, 5000);
  view = new EditorView({ state, parent: document.body });
  view.dispatch({ selection: { anchor: 0 } });
}
afterEach(() => {
  view.destroy();
  view.dom.remove();
});

const source = () => view.state.doc.toString().split("\n").slice(3, -2).join("\n");
const cell = (r: number, c: number) => view.dom.querySelector<HTMLTextAreaElement>(`textarea[data-r="${r}"][data-c="${c}"]`)!;
const at = () => {
  const a = document.activeElement as HTMLTextAreaElement;
  return [Number(a.dataset.r), Number(a.dataset.c)];
};
const key = (k: string, o: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...o });
  document.activeElement!.dispatchEvent(e);
  return e;
};
const mouse = (type: string, target: Element, o: MouseEventInit = {}) => {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons: 1, ...o });
  target.dispatchEvent(e);
  return e;
};
const button = () => view.dom.querySelector<HTMLButtonElement>("button[data-act=merge]")!;
const on = () => !button().hidden && button().getAttribute("aria-disabled") !== "true";
const picked = () => [...view.dom.querySelectorAll<HTMLTextAreaElement>("td.cm-sheet-picked textarea")].map((i) => `${i.dataset.r},${i.dataset.c}`);
const settle = () => new Promise((r) => setTimeout(r));
const type = (input: HTMLTextAreaElement, text: string) => {
  input.focus();
  input.value = text;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};
const pick = (c: number, from: number, to: number) => {
  cell(from, c).focus();
  while (!picked().includes(`${to},${c}`)) key("ArrowDown", { shiftKey: true });
};
const remove = (act: string, i: number) => view.dom.querySelector<HTMLButtonElement>(`button[data-act=${act}][data-i="${i}"]`)!.click();

type Do = {
  merge?: { col: number; from: number; to: number; text?: string };
  unmerge?: { col: number; row: number };
  deleteRow?: { row: number };
  deleteColumn?: { col: number };
  addRow?: boolean;
  type?: { row: number; col: number; text: string };
};

describe("shared cases: editing", () => {
  for (const c of cases.edit)
    it(c.name, async () => {
      open(c.source);
      const d = c.do as Do;
      if (d.merge) {
        answer = async () => d.merge!.text as MergeAnswer;
        cell(d.merge.from, d.merge.col).focus();
        mouse("mousedown", cell(d.merge.to, d.merge.col) ?? cell(d.merge.from, d.merge.col), { shiftKey: true });
        button().click();
        await settle();
        expect(asked.length > 0).toBe(c.asks);
      } else if (d.unmerge) {
        cell(d.unmerge.row, d.unmerge.col).focus();
        button().click();
      } else if (d.deleteRow) remove("delrow", d.deleteRow.row);
      else if (d.deleteColumn) remove("delcol", d.deleteColumn.col);
      else if (d.addRow) view.dom.querySelector<HTMLButtonElement>("button[data-act=addrow]")!.click();
      else if (d.type) {
        type(cell(d.type.row, d.type.col), d.type.text);
        cell(d.type.row, d.type.col).blur();
      }
      expect(source()).toBe(c.saved);
      undo(view);
      expect(source()).toBe(c.source);
    });
});

const S = "부서 | 이름\n영업 | 김\n{^} | 이\n{^} | 박\n총무 | 최";

describe("picking cells of a column", () => {
  it("drags from one cell to another, and stays in the column it began in", () => {
    open("가 | 나\n1 | 2\n3 | 4\n5 | 6");
    mouse("mousedown", cell(1, 0));
    cell(1, 0).focus();
    mouse("mousemove", cell(1, 0));
    expect(picked()).toEqual([]);
    mouse("mousemove", cell(2, 1));
    expect(picked()).toEqual(["1,0", "2,0"]);
    mouse("mousemove", cell(3, 0));
    expect(picked()).toEqual(["1,0", "2,0", "3,0"]);
    mouse("mousemove", cell(1, 0));
    expect(picked()).toEqual([]);
    mouse("mousemove", cell(2, 0), { buttons: 0 }); // the button was let go outside
    expect(picked()).toEqual([]);
  });

  it("never takes in the heading", () => {
    open("가 | 나\n1 | 2\n3 | 4");
    mouse("mousedown", cell(2, 0));
    cell(2, 0).focus();
    mouse("mousemove", cell(0, 0));
    expect(picked()).toEqual([]);
    cell(0, 0).focus();
    mouse("mousedown", cell(2, 0), { shiftKey: true });
    expect(picked()).toEqual([]);
    cell(0, 0).focus();
    key("ArrowDown", { shiftKey: true }); // from the heading: moves, as before
    expect(at()).toEqual([1, 0]);
    key("ArrowUp", { shiftKey: true });
    expect([picked(), at()]).toEqual([[], [1, 0]]);
  });

  it("grows and shrinks with Shift+Up and Shift+Down, a merged cell as one", () => {
    open(S);
    cell(4, 0).focus();
    key("ArrowUp", { shiftKey: true });
    expect(picked()).toEqual(["1,0", "4,0"]);
    expect(at()).toEqual([4, 0]);
    key("ArrowDown", { shiftKey: true });
    expect(picked()).toEqual([]);
  });

  it("leaves Shift+Left and Shift+Right to the text", () => {
    open(S);
    cell(1, 1).focus();
    expect(key("ArrowLeft", { shiftKey: true }).defaultPrevented).toBe(false);
  });

  it("ends with Escape, typing, another key, or leaving the cell", () => {
    open("가 | 나\n1 | 2\n3 | 4\n5 | 6");
    const again = () => pick(0, 1, 2);
    again();
    expect(key("Escape").defaultPrevented).toBe(true);
    expect(picked()).toEqual([]);
    again();
    type(cell(1, 0), "새 글");
    expect(picked()).toEqual([]);
    again();
    key("ArrowDown");
    expect([picked(), at()]).toEqual([[], [2, 0]]);
    again();
    cell(1, 0).blur();
    expect(picked()).toEqual([]);
  });

  it("doesn't start while a letter is being composed", () => {
    open("가 | 나\n1 | 2\n3 | 4");
    cell(1, 0).focus();
    cell(1, 0).dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    key("ArrowDown", { shiftKey: true });
    expect(mouse("mousedown", cell(2, 0), { shiftKey: true }).defaultPrevented).toBe(false);
    expect(picked()).toEqual([]);
  });
});

describe("the merge button", () => {
  it("shows only while a cell has the focus, and says what it would do", () => {
    open(S);
    expect(button().hidden).toBe(true);
    cell(4, 0).focus();
    expect([button().hidden, on(), button().textContent]).toEqual([false, false, "칸 합치기"]);
    button().click();
    expect(source()).toBe(S);
    key("ArrowUp", { shiftKey: true });
    expect([on(), button().textContent]).toEqual([true, "칸 합치기"]);
    cell(1, 0).focus();
    expect([on(), button().textContent]).toEqual([true, "칸 나누기"]);
    cell(1, 0).blur();
    expect(button().hidden).toBe(true);
  });

  it("keeps text typed just before", () => {
    open("가 | 나\n | 2\n | 4".replace(/\n \|/g, "\n|  |").replace(/(\d)$/gm, "$1 |"));
    type(cell(1, 0), "쓰던 글");
    key("ArrowDown", { shiftKey: true });
    button().click();
    expect(source()).toBe("가 | 나\n쓰던 글 | 2\n{^} | 4");
    expect(at()).toEqual([1, 0]);
  });
});

describe("text in more than one of the cells", () => {
  const two = "가 | 나\n영업 | 1\n영업 | 2\n | 3".replace("\n |", "\n|  |") + " |";

  it("is asked about, with what stays and how many are cleared", async () => {
    open(two);
    pick(0, 1, 3);
    button().click();
    await settle();
    expect(asked).toEqual([{ kept: "영업", cleared: 1, formulas: false }]);
  });

  it("stays as it is, with the cells still picked, when the question is closed", async () => {
    open(two);
    pick(0, 1, 2);
    let close = (_: MergeAnswer) => {};
    answer = () => new Promise((r) => (close = r));
    button().click();
    cell(1, 0).blur(); // the dialog takes the focus
    close(null);
    await settle();
    expect(source()).toBe(two);
    expect([picked(), at()]).toEqual([["1,0", "2,0"], [1, 0]]);
  });

  it("is not touched when the note changed meanwhile, and that is said", async () => {
    open(two);
    pick(0, 1, 2);
    let close = (_: MergeAnswer) => {};
    answer = () => new Promise((r) => (close = r));
    button().click();
    view.dispatch({ changes: { from: 0, insert: "바깥 " } });
    const now = source();
    close("top");
    await settle();
    expect([source(), refused]).toEqual([now, 1]);
  });

  it("joins a formula in error as it was typed, not as a formula", async () => {
    open("가 | 나\n1 | =B9\n2 | 글");
    pick(1, 1, 2);
    answer = async () => "join";
    button().click();
    await settle();
    expect(asked[0].formulas).toBe(true);
    expect(source()).toBe("가 | 나\n1 | '=B9 글\n2 | {^}");
  });

  it("keeps the first formula whole with 'top'", async () => {
    open("가 | 나\n1 | =2*3\n2 | 글");
    pick(1, 1, 2);
    answer = async () => "top";
    button().click();
    await settle();
    expect(source()).toBe("가 | 나\n1 | =2*3\n2 | {^}");
  });
});

// Its input is one line high then, and follows along as the box scrolls (see placeTall).
describe("a merged cell higher than its box", () => {
  const tall = () => {
    open(S);
    const td = cell(1, 0).closest("td")!;
    td.classList.add("tall"); // jsdom: no layout
    return td;
  };

  it("is edited wherever it is clicked", () => {
    const td = tall();
    expect(mouse("mousedown", td).defaultPrevented).toBe(true); // or the focus would go again
    expect(at()).toEqual([1, 0]);
    expect(cell(1, 0).selectionStart).toBe(2);
  });

  it("starts and ends picking anywhere in it", () => {
    const td = tall();
    mouse("mousedown", td);
    mouse("mousemove", cell(4, 1));
    expect(picked()).toEqual(["1,0", "4,0"]);
    cell(4, 0).focus();
    expect(picked()).toEqual([]);
    expect(mouse("mousedown", td, { shiftKey: true }).defaultPrevented).toBe(true);
    expect([picked(), at()]).toEqual([["1,0", "4,0"], [4, 0]]);
  });

  it("takes the focus on Shift+click from another column, as any cell", () => {
    const td = tall();
    cell(1, 1).focus();
    mouse("mousedown", td, { shiftKey: true });
    expect([picked(), at()]).toEqual([[], [1, 0]]);
  });

  it("keeps the text selected in it when clicked beside it with Shift", () => {
    const td = tall();
    cell(1, 0).focus();
    cell(1, 0).setSelectionRange(0, 1);
    expect(mouse("mousedown", td, { shiftKey: true }).defaultPrevented).toBe(true);
    expect([cell(1, 0).selectionStart, cell(1, 0).selectionEnd, at()]).toEqual([0, 1, [1, 0]]);
  });
});

describe("moving past a merged cell", () => {
  it("Tab and Shift+Tab go through the cells in sight, and never round in a circle", () => {
    open(S);
    cell(1, 0).focus();
    const seen = [at()];
    for (let i = 0; i < 5; i++) seen.push((key("Tab"), at()));
    expect(seen).toEqual([[1, 0], [1, 1], [2, 1], [3, 1], [4, 0], [4, 1]]);
    for (let i = 0; i < 5; i++) key("Tab", { shiftKey: true });
    expect(at()).toEqual([1, 0]);
  });

  it("Enter, Down and Up take it as one cell", () => {
    open(S);
    cell(1, 0).focus();
    key("ArrowDown");
    expect(at()).toEqual([4, 0]);
    key("ArrowUp");
    expect(at()).toEqual([1, 0]);
    key("Enter");
    expect(at()).toEqual([4, 0]);
  });

  it("Enter in one that reaches the last row adds a row", () => {
    open("가 | 나\n1 | 2\n{^} | 3");
    cell(1, 0).focus();
    key("Enter");
    expect(source()).toBe("가 | 나\n1 | 2\n{^} | 3\n|  |  |");
    expect(at()).toEqual([3, 0]);
  });
});

describe("the note changed from outside", () => {
  it("drops the picked cells and draws the merged ones anew from the text", () => {
    open("가 | 나\n1 | 2\n3 | 4\n5 | 6");
    pick(0, 2, 3);
    const text = view.state.doc.toString();
    const from = text.indexOf("3 | 4");
    view.dispatch({ changes: { from, to: from + 1, insert: "{^}" } });
    expect(picked()).toEqual([]);
    expect(cell(1, 0).closest("td")!.rowSpan).toBe(2);
    expect(at()).toEqual([1, 0]); // the cell it was in is part of that one now
  });

  it("keeps the picked cells when only other text changed", () => {
    open("가 | 나\n1 | 2\n3 | 4");
    pick(0, 1, 2);
    view.dispatch({ changes: { from: 0, insert: "더 " } });
    expect(picked()).toEqual(["1,0", "2,0"]);
  });
});

it("looking at a merged sheet, and saving, changes nothing", () => {
  const raw = "|부서|이름|\n|영업|김|\n| {^} |이|";
  open(raw);
  cell(1, 0).focus();
  cell(1, 0).blur();
  flushSheetEdits(view);
  expect(source()).toBe(raw);
});
