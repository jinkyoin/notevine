// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { parseSheet } from "../lib/sheet";
import { evaluateSheet } from "../lib/sheetFormula";
import { findSheetBlocks, flushSheetEdits, restoreSheetSpots, sheetBlock, sheetEdit, sheetSpots } from "./sheetBlock";
import { gridTextNow } from "./gridEdits";

// Counted, to see how often typing in a cell evaluates the sheet (computeTotals evaluates it too).
vi.mock("../lib/sheetFormula", async (real) => {
  const mod = await real<typeof import("../lib/sheetFormula")>();
  return { ...mod, evaluateSheet: vi.fn(mod.evaluateSheet) };
});

/**
 * Redraws as a browser does: the focused cell gets a focusout as it is taken off the page (jsdom sends none). What its
 * handler threw is returned.
 */
function redrawErrors(v: EditorView, act: () => void): string[] {
  const table = v.dom.querySelector("table")!;
  const replace = table.replaceChildren.bind(table);
  let sent = 0;
  table.replaceChildren = (...nodes) => {
    const f = document.activeElement;
    if (f && table.contains(f)) sent += Number(f.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    replace(...nodes);
  };
  const errors: string[] = [];
  const onError = (e: ErrorEvent) => {
    e.preventDefault();
    errors.push(e.message);
  };
  window.addEventListener("error", onError);
  try {
    act();
  } finally {
    window.removeEventListener("error", onError);
  }
  expect(sent).toBeGreaterThan(0);
  return errors;
}

function stateOf(doc: string) {
  const state = EditorState.create({ doc, extensions: markdown({ base: markdownLanguage }) });
  expect(ensureSyntaxTree(state, doc.length, 5000)).not.toBeNull();
  // Publish the completed parse to the immutable state before reading it.
  // A cold parser may leave the initial state's tree incomplete under load.
  return state.update({}).state;
}

const FENCE = "```";

describe("findSheetBlocks", () => {
  it("finds a top-level sheet block and its body", () => {
    const doc = `앞\n\n${FENCE}sheet\na | b\n1 | 2\n${FENCE}\n\n뒤`;
    const state = stateOf(doc);
    const blocks = findSheetBlocks(state);
    expect(blocks).toHaveLength(1);
    const [b] = blocks;
    expect(state.sliceDoc(b.bodyFrom, b.bodyTo)).toBe("a | b\n1 | 2");
    expect(state.sliceDoc(b.from, b.to)).toBe(`${FENCE}sheet\na | b\n1 | 2\n${FENCE}`);
  });

  it("finds several blocks in order", () => {
    const doc = `${FENCE}sheet\na\n${FENCE}\n\n글\n\n${FENCE}sheet\nb | c\n${FENCE}\n`;
    const state = stateOf(doc);
    const bodies = findSheetBlocks(state).map((b) => state.sliceDoc(b.bodyFrom, b.bodyTo));
    expect(bodies).toEqual(["a", "b | c"]);
  });

  it("ignores blocks in lists or quotes, ~~~ fences, four-backtick fences, other languages and empty blocks", () => {
    const docs = [
      `- ${FENCE}sheet\n  a | b\n  ${FENCE}\n`,
      `> ${FENCE}sheet\n> a | b\n> ${FENCE}\n`,
      "~~~sheet\na | b\n~~~\n",
      "````sheet\na | b\n````\n",
      `${FENCE}js\na | b\n${FENCE}\n`,
      `${FENCE}sheet\n${FENCE}\n`,
      `${FENCE}sheet\n   \n${FENCE}\n`,
      `${FENCE}sheet\na | b\n`, // never closed
    ];
    for (const doc of docs) expect(findSheetBlocks(stateOf(doc)), doc).toEqual([]);
  });
});

describe("sheetEdit", () => {
  const doc = `앞\n\n${FENCE}sheet\na | b\n1 | 2\n${FENCE}\n\n뒤`;

  it("returns null when the rows are what the block already holds", () => {
    const state = stateOf(doc);
    const [b] = findSheetBlocks(state);
    expect(sheetEdit(state, b, [["a", "b"], ["1", "2"]])).toBeNull();
    // Padding a cell with spaces doesn't change what's stored either.
    expect(sheetEdit(state, b, [["a ", " b"], ["1", "2"]])).toBeNull();
  });

  it("returns null for unnormalized source text with the same content", () => {
    const state = stateOf(`${FENCE}sheet\na|b\n| 1|2 |\n${FENCE}`);
    const [b] = findSheetBlocks(state);
    expect(sheetEdit(state, b, [["a", "b"], ["1", "2"]])).toBeNull();
  });

  it("changes only the body when a cell changed", () => {
    const state = stateOf(doc);
    const [b] = findSheetBlocks(state);
    const rows = [["a", "b"], ["1", "=A2*3"]];
    const spec = sheetEdit(state, b, rows);
    expect(spec).not.toBeNull();
    const next = state.update(spec!).state;
    const text = next.doc.toString();
    expect(text.startsWith(`앞\n\n${FENCE}sheet\n`)).toBe(true);
    expect(text.endsWith(`\n${FENCE}\n\n뒤`)).toBe(true);
    const nb = findSheetBlocks(stateOf(text))[0];
    expect(parseSheet(text.slice(nb.bodyFrom, nb.bodyTo))).toEqual(rows);
    // Every changed range lies inside the old body.
    state.update(spec!).changes.iterChangedRanges((fromA, toA) => {
      expect(fromA).toBeGreaterThanOrEqual(b.bodyFrom);
      expect(toA).toBeLessThanOrEqual(b.bodyTo);
    });
  });

  it("keeps a cell holding | and an empty edge cell", () => {
    const state = stateOf(doc);
    const [b] = findSheetBlocks(state);
    const rows = [["a", "b"], ["x | y", ""]];
    const next = state.update(sheetEdit(state, b, rows)!).state;
    const nb = findSheetBlocks(stateOf(next.doc.toString()))[0];
    expect(parseSheet(next.sliceDoc(nb.bodyFrom, nb.bodyTo))).toEqual(rows);
  });
});

describe("sheet widget", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view?.dom.remove();
    view = null;
  });

  function mount(doc: string, anchor = 0) {
    const state = EditorState.create({ doc, selection: { anchor }, extensions: [markdown({ base: markdownLanguage }), history(), sheetBlock] });
    ensureSyntaxTree(state, doc.length, 5000);
    view = new EditorView({ state, parent: document.body });
    // The tree was parsed before the view existed; rebuild the decorations with it.
    view.dispatch({ selection: { anchor } });
    return view;
  }
  const cells = (v: EditorView) => [...v.dom.querySelectorAll<HTMLTextAreaElement>("textarea.cm-sheet-cell")];
  const type = (input: HTMLTextAreaElement, text: string) => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };

  const NL = "\n";
  const doc = `글\n\n${FENCE}sheet\n항목 | 금액\n가 | 1,000\n나 | =B2*2\n${FENCE}\n`;

  it("shows the grid with results and a total row; the raw text when the cursor is inside", () => {
    const v = mount(doc);
    const inputs = cells(v);
    expect(inputs.map((i) => i.value)).toEqual(["항목", "금액", "가", "1,000", "나", "2,000"]);
    const total = v.dom.querySelector("tr.cm-sheet-total")!;
    expect(total.textContent).toContain("합계");
    expect(total.textContent).toContain("3,000");
    v.dispatch({ selection: { anchor: doc.indexOf("가") } });
    expect(cells(v)).toHaveLength(0);
    expect(v.dom.querySelectorAll(".cm-sheet-raw").length).toBe(5);
  });

  it("doesn't touch the note on focus and blur without a change, even for unnormalized text", () => {
    const raw = `${FENCE}sheet\n항목|금액\n|가|1000|\n${FENCE}\n\n끝`;
    const v = mount(raw, raw.length);
    const [, , , amount] = cells(v);
    amount.focus();
    type(amount, "1000");
    amount.blur();
    expect(v.state.doc.toString()).toBe(raw);
  });

  it("updates totals while typing, writes on blur, and undo restores the text", () => {
    const v = mount(doc, doc.length);
    const amount = cells(v)[3];
    amount.focus();
    type(amount, "5,000");
    expect(v.state.doc.toString()).toBe(doc); // not written yet
    expect(v.dom.querySelector("tr.cm-sheet-total")!.textContent).toContain("15,000");
    expect(cells(v)[5].value).toBe("10,000"); // the formula cell follows
    amount.blur();
    expect(v.state.doc.toString()).toBe(doc.replace("1,000", "5,000"));
    undo(v);
    expect(v.state.doc.toString()).toBe(doc);
  });

  it("shows the formula while focused", () => {
    const v = mount(doc, doc.length);
    const f = cells(v)[5];
    f.focus();
    expect(f.value).toBe("=B2*2");
    f.blur();
    expect(f.value).toBe("2,000");
  });

  it("doesn't write while composing; commits when composition ends after a blur", () => {
    const v = mount(doc, doc.length);
    const name = cells(v)[2];
    name.focus();
    name.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    type(name, "한");
    name.blur();
    expect(v.state.doc.toString()).toBe(doc);
    name.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    expect(v.state.doc.toString()).toBe(doc.replace("가 |", "한 |"));
  });

  it("adds a row with Enter on the last row, copying the row above's formulas one row down, and deletes a row with its button", () => {
    const v = mount(doc, doc.length);
    const last = cells(v)[4];
    last.focus();
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(parseSheet(v.state.doc.toString().split("\n").slice(3, 7).join("\n"))).toEqual([
      ["항목", "금액"],
      ["가", "1,000"],
      ["나", "=B2*2"],
      ["", "=B3*2"],
    ]);
    expect(cells(v)).toHaveLength(8);
    const del = v.dom.querySelectorAll<HTMLButtonElement>("button.cm-sheet-delrow")[3];
    expect(del.title).toBe("지운 행·열을 가리키던 수식은 #참조가 됩니다");
    del.click();
    expect(v.state.doc.toString()).toBe(doc);
  });

  it("a new row copies formulas from the row above with their references moved, and nothing else", () => {
    const raw = `${FENCE}sheet${NL}이름 | 수량 | 단가 | 금액${NL}가 | 3 | 1,200 | =B2*C2${NL}${FENCE}${NL}`;
    const v = mount(raw, raw.length);
    const last = cells(v)[7];
    last.focus();
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(parseSheet(v.state.doc.toString().split(NL).slice(1, 4).join(NL))).toEqual([
      ["이름", "수량", "단가", "금액"],
      ["가", "3", "1,200", "=B2*C2"],
      ["", "", "", "=B3*C3"],
    ]);
    // And once more, from the new row.
    const again = cells(v)[11];
    again.focus();
    again.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(v.state.doc.toString()).toContain("=B4*C4");
  });

  // Reported bug: after a row was deleted, a new row got formulas pointing at another row than its own.
  describe("formula references follow deleted rows and columns", () => {
    const body = (v: EditorView) => {
      const text = v.state.doc.toString();
      const lines = text.split(NL);
      return parseSheet(lines.slice(1, lines.lastIndexOf(FENCE)).join(NL));
    };
    const sheet = (...rows: string[]) => `${FENCE}sheet${NL}${rows.join(NL)}${NL}${FENCE}${NL}`;
    const delRow = (v: EditorView, r: number) => v.dom.querySelectorAll<HTMLButtonElement>("button.cm-sheet-delrow")[r].click();
    const delCol = (v: EditorView, c: number) => v.dom.querySelectorAll<HTMLButtonElement>("button.cm-sheet-delcol")[c].click();
    const enterOnLastRow = (v: EditorView) => {
      const all = cells(v);
      const last = all[all.length - 1];
      last.focus();
      last.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    };
    const priced = sheet(
      "이름 | 수량 | 단가 | 금액",
      "가 | 1 | 100 | =B2*C2",
      "나 | 2 | 100 | =B3*C3",
      "다 | 3 | 100 | =B4*C4",
      "라 | 4 | 100 | =B5*C5",
    );

    it("deleting a middle row moves the references below it up, and a new row then refers to its own row", () => {
      const v = mount(priced, priced.length);
      delRow(v, 2); // 나
      expect(body(v).map((r) => r[3])).toEqual(["금액", "=B2*C2", "=B3*C3", "=B4*C4"]);
      expect(cells(v).map((i) => i.value).filter((_, i) => i % 4 === 3)).toEqual(["금액", "100", "300", "400"]);
      enterOnLastRow(v);
      expect(body(v)[4]).toEqual(["", "", "", "=B5*C5"]);
    });

    it("deleting the first data row or the last row keeps every other formula on its own row", () => {
      const first = mount(priced, priced.length);
      delRow(first, 1);
      expect(body(first).map((r) => r[3])).toEqual(["금액", "=B2*C2", "=B3*C3", "=B4*C4"]);
      enterOnLastRow(first);
      expect(body(first)[4][3]).toBe("=B5*C5");
      first.destroy();
      const last = mount(priced, priced.length);
      delRow(last, 4);
      expect(body(last).map((r) => r[3])).toEqual(["금액", "=B2*C2", "=B3*C3", "=B4*C4"]);
      enterOnLastRow(last);
      expect(body(last)[4][3]).toBe("=B5*C5");
    });

    it("references above the deleted row stay; a reference to the deleted row becomes #참조", () => {
      const raw = sheet("이름 | 값 | 누계", "가 | 1 | =B2", "나 | 2 | =C2+B3", "다 | 3 | =C3+B4", "라 | 4 | =C4+B5");
      const v = mount(raw, raw.length);
      delRow(v, 2); // 나: 다's =C3+B4 pointed at it
      expect(body(v).map((r) => r[2])).toEqual(["누계", "=B2", "=#참조+B3", "=C3+B4"]);
      expect(cells(v).map((i) => i.value).filter((_, i) => i % 3 === 2)).toEqual(["누계", "1", "#참조", "#참조"]);
      expect(v.dom.querySelector("tr.cm-sheet-total")!.textContent).toContain("#오류");
    });

    it("deleting a column moves the references right of it left; a reference to it becomes #참조", () => {
      const raw = sheet("이름 | 메모 | 수량 | 단가 | 금액", "가 | x | 2 | 100 | =C2*D2", "나 | y | 3 | 100 | =C3*D3+B3");
      const v = mount(raw, raw.length);
      delCol(v, 1); // 메모
      expect(body(v).map((r) => r[3])).toEqual(["금액", "=B2*C2", "=B3*C3+#참조"]);
      enterOnLastRow(v);
      expect(body(v)[3]).toEqual(["", "", "", "=B4*C4+#참조"]);
    });

    it("deleting the row then undoing it brings the formulas back as they were", () => {
      const v = mount(priced, priced.length);
      delRow(v, 2);
      undo(v);
      expect(v.state.doc.toString()).toBe(priced);
    });
  });

  it("a new row under a header-only sheet is empty (the header's cells are not copied)", () => {
    const raw = `${FENCE}sheet${NL}이름 | =A1${NL}${FENCE}${NL}`;
    const v = mount(raw, raw.length);
    const last = cells(v)[1];
    last.focus();
    last.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(parseSheet(v.state.doc.toString().split(NL).slice(1, 3).join(NL))).toEqual([["이름", "=A1"], ["", ""]]);
    expect(cells(v)).toHaveLength(4);
    expect(cells(v)[3].value).toBe("");
  });

  it("deleting the last row while one of its cells is focused doesn't throw", () => {
    const v = mount(doc, doc.length);
    const errors: unknown[] = [];
    const onError = (e: ErrorEvent) => errors.push(e.error);
    window.addEventListener("error", onError);
    try {
      cells(v)[4].focus();
      v.dom.querySelectorAll<HTMLButtonElement>("button.cm-sheet-delrow")[2].click();
      expect(errors).toEqual([]);
      expect(v.state.doc.toString()).toBe(`글\n\n${FENCE}sheet\n항목 | 금액\n가 | 1,000\n${FENCE}\n`);
    } finally {
      window.removeEventListener("error", onError);
    }
  });

  it("a focusout from a cell whose row is gone is a no-op", () => {
    const v = mount(doc, doc.length);
    const input = cells(v)[4];
    input.focus();
    input.dataset.r = "9"; // the row no longer exists
    expect(() => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))).not.toThrow();
  });

  describe("the column of the focused cell goes away", () => {
    const three = `${FENCE}sheet\n항목 | 수량 | 금액\n가 | 1 | =B2*1000000\n${FENCE}\n`;
    const two = `${FENCE}sheet\n항목 | 수량\n가 | 1\n${FENCE}\n`;
    const widths = (v: EditorView) => [...v.dom.querySelectorAll<HTMLElement>("colgroup col")].map((c) => c.style.width);
    const same = (v: EditorView, text: string) => {
      expect(v.state.doc.toString()).toBe(text);
      const shown = widths(v);
      const total = v.dom.querySelector("table")!.style.width;
      v.destroy();
      const fresh = mount(text, text.length);
      expect(shown).toEqual(widths(fresh));
      expect(total).toBe(fresh.dom.querySelector("table")!.style.width);
    };

    for (const [c, left] of [
      [0, `${FENCE}sheet\n수량 | 금액\n1 | =A2*1000000\n${FENCE}\n`],
      [1, `${FENCE}sheet\n항목 | 금액\n가 | =#참조*1000000\n${FENCE}\n`],
      [2, two],
    ] as const)
      it(`column ${c + 1} deleted with × while the last one has the focus`, () => {
        const v = mount(three, three.length);
        cells(v)[5].focus();
        expect(redrawErrors(v, () => v.dom.querySelectorAll<HTMLButtonElement>("button.cm-sheet-delcol")[c].click())).toEqual([]);
        same(v, left);
      });

    it("an added column undone", () => {
      const v = mount(two, two.length);
      v.dom.querySelector<HTMLButtonElement>('button[data-act="addcol"]')!.click();
      cells(v)[5].focus();
      expect(redrawErrors(v, () => undo(v))).toEqual([]);
      same(v, two);
    });

    it("an outside edit", () => {
      const v = mount(three, three.length);
      cells(v)[5].focus();
      expect(redrawErrors(v, () => v.dispatch({ changes: { from: 0, to: three.length, insert: two } }))).toEqual([]);
      same(v, two);
    });
  });

  it("keeps typed text when the grid goes away before the cell is left", async () => {
    const v = mount(doc, doc.length);
    const amount = cells(v)[3];
    amount.focus();
    type(amount, "7");
    // The cursor moves into the block (no blur first): the widget is removed with the text unsaved.
    v.dispatch({ selection: { anchor: doc.indexOf("가") } });
    await new Promise((r) => setTimeout(r, 0));
    expect(v.state.doc.toString()).toBe(doc.replace("1,000", "7"));
  });

  it("flushSheetEdits writes a focused cell's text synchronously, before the editor is destroyed", () => {
    const v = mount(doc, doc.length);
    const amount = cells(v)[3];
    amount.focus();
    type(amount, "9,000");
    // Editor's save(): flush, read the text, then (on unmount) destroy.
    flushSheetEdits(v);
    const saved = v.state.doc.toString();
    expect(document.activeElement).toBe(amount); // flushing doesn't kick the user out of the cell
    v.destroy();
    expect(saved).toBe(doc.replace("1,000", "9,000"));
  });

  it("flushSheetEdits still writes when the editor is already off the page (unmount cleanup)", () => {
    const two = `${doc}\n${FENCE}sheet\nx | y\n${FENCE}\n`;
    const v = mount(two, 0);
    const amount = cells(v)[3];
    amount.focus();
    type(amount, "8,000");
    v.dom.remove(); // React removes the DOM before running the cleanup that saves
    flushSheetEdits(v);
    expect(v.state.doc.toString()).toBe(two.replace("1,000", "8,000"));
  });

  it("flushSheetEdits leaves a cell being composed alone, unless the editor is closing", () => {
    const v = mount(doc, doc.length);
    const name = cells(v)[2];
    name.focus();
    name.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    type(name, "한");
    flushSheetEdits(v);
    expect(v.state.doc.toString()).toBe(doc);
    expect(document.activeElement).toBe(name);
    v.dom.remove(); // as on unmount
    flushSheetEdits(v, true);
    expect(v.state.doc.toString()).toBe(doc.replace("가 |", "한 |"));
  });

  it("gridTextNow (PDF, print) puts a cell not yet left into the note and reads it, focus kept", () => {
    const v = mount(doc, doc.length);
    const name = cells(v)[2];
    name.focus();
    type(name, "최신글");
    expect(gridTextNow(v)).toBe(doc.replace("가 |", "최신글 |"));
    expect(v.state.doc.toString()).toBe(doc.replace("가 |", "최신글 |"));
    expect(document.activeElement).toBe(name);
  });

  it("gridTextNow reads a cell being composed without writing it or breaking the composition", () => {
    const two = `${doc}\n${FENCE}sheet\nx | y\n1 | 2\n${FENCE}\n`;
    const v = mount(two, 0);
    // A cell left with its text not written yet in the first grid, one being composed in the second.
    const amount = cells(v)[3];
    amount.focus();
    type(amount, "5");
    const second = cells(v)[8];
    second.focus(); // leaving the first writes it, as the user would
    second.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    type(second, "한");
    const before = v.state.doc.toString();
    const text = gridTextNow(v);
    expect(text).toBe(two.replace("1,000", "5").replace("1 | 2", "한 | 2"));
    // The document has no half-typed syllable, and the cell keeps the focus and its composition.
    expect(v.state.doc.toString()).toBe(before);
    expect(document.activeElement).toBe(second);
    second.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    second.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    expect(v.state.doc.toString()).toBe(text);
  });

  it("off the page, a block changed in the meantime is not overwritten", async () => {
    const v = mount(doc, doc.length);
    const amount = cells(v)[3];
    amount.focus();
    type(amount, "8,000");
    v.dom.remove();
    // Destroyed: the grid no longer follows the document, and its deferred write is pending.
    v.destroy();
    // The block's text changes before that write runs (e.g. an outside update).
    const at = v.state.doc.toString().indexOf("나 |");
    v.dispatch({ changes: { from: at, to: at + 1, insert: "다" } });
    const changed = v.state.doc.toString();
    flushSheetEdits(v);
    await new Promise((r) => setTimeout(r, 0));
    expect(v.state.doc.toString()).toBe(changed);
  });

  it("off the page and destroyed, the deferred write still lands when the block is unchanged", async () => {
    const v = mount(doc, doc.length);
    const amount = cells(v)[3];
    amount.focus();
    type(amount, "8,000");
    v.dom.remove();
    v.destroy();
    await new Promise((r) => setTimeout(r, 0));
    expect(v.state.doc.toString()).toBe(doc.replace("1,000", "8,000"));
  });

  it("flushSheetEdits does nothing when no cell changed", () => {
    const v = mount(doc, doc.length);
    cells(v)[3].focus();
    let dispatched = 0;
    const orig = v.dispatch.bind(v);
    v.dispatch = ((...a: Parameters<typeof orig>) => (dispatched++, orig(...a))) as typeof v.dispatch;
    flushSheetEdits(v);
    expect(dispatched).toBe(0);
  });

  it("writes the cell before an app shortcut (Ctrl/Alt key) runs", () => {
    const v = mount(doc, doc.length);
    const amount = cells(v)[3];
    amount.focus();
    type(amount, "4");
    amount.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
    expect(v.state.doc.toString()).toBe(doc.replace("1,000", "4"));
    expect(document.activeElement).toBe(amount);
  });

  it("updates a few hundred rows without rebuilding the grid or writing per keystroke", () => {
    const lines = Array.from({ length: 300 }, (_, i) => `품목${i} | ${i} | 1,000 | =B${i + 2}*C${i + 2}`);
    const big = `${FENCE}sheet\n항목 | 수량 | 단가 | 금액\n${lines.join("\n")}\n${FENCE}\n`;
    const v = mount(big, big.length);
    const originalCells = cells(v);
    const input = originalCells[5];
    input.focus();
    let dispatched = 0;
    const orig = v.dispatch.bind(v);
    v.dispatch = ((...a: Parameters<typeof orig>) => (dispatched++, orig(...a))) as typeof v.dispatch;
    // jsdom mount time varies with runner load. Guard the expensive regressions
    // directly: typing must reuse inputs and avoid whole-document transactions.
    for (let i = 0; i < 10; i++) {
      type(input, String(i));
      const current = cells(v);
      expect(current).toHaveLength(301 * 4);
      expect(current.every((cell, n) => cell === originalCells[n])).toBe(true);
      expect(current[7].value).toBe(i === 0 ? "0" : `${i},000`);
    }
    expect(dispatched).toBe(0);
    expect(document.activeElement).toBe(input);
    expect(v.state.doc.toString()).toBe(big);
    expect([...v.dom.querySelectorAll("tr.cm-sheet-total td")].map((td) => td.textContent)).toEqual(["합계", "44,859", "300,000", "44,859,000"]);
    flushSheetEdits(v);
    expect(dispatched).toBe(1);
    const [block] = findSheetBlocks(v.state);
    expect(parseSheet(v.state.sliceDoc(block.bodyFrom, block.bodyTo))[1]).toEqual(["품목0", "9", "1,000", "=B2*C2"]);
  }, 15000); // Allow the large jsdom fixture to finish on shared Windows runners.

  describe("composing while the grid changes shape", () => {
    const sheet = `글\n\n${FENCE}sheet\n항목 | 메모\n가 | old\n나 | x\n${FENCE}\n`;
    const acts: [string, string][] = [
      ["adding a row", 'button[data-act="addrow"]'],
      ["adding a column", 'button[data-act="addcol"]'],
      ["deleting another row", 'button[data-act="delrow"][data-i="2"]'],
      ["deleting a column", 'button[data-act="delcol"][data-i="0"]'],
      ["switching to the source", 'button[data-act="raw"]'],
    ];
    for (const [name, sel] of acts) {
      it(`writes the text being composed before ${name}`, () => {
        const v = mount(sheet, sheet.length);
        const memo = cells(v)[3];
        memo.focus();
        memo.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        type(memo, "한글");
        v.dom.querySelector<HTMLButtonElement>(sel)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        expect(v.state.doc.toString()).toContain("한글");
        expect(v.state.doc.toString()).not.toContain("old");
      });
    }
  });

  describe("line breaks in a cell (FR-EDT-12)", () => {
    const multi = `${FENCE}sheet\n항목 | 메모\n가 | 첫<br/>둘\n나 | =1+1\n${FENCE}\n`;

    it("shows <br> as a line break and leaves the cell as written when it is not changed", () => {
      const v = mount(multi, multi.length);
      const memo = cells(v)[3];
      expect(memo.value).toBe("첫\n둘");
      for (const c of cells(v)) {
        c.focus();
        c.dispatchEvent(new Event("input", { bubbles: true }));
        c.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      }
      flushSheetEdits(v, true);
      expect(v.state.doc.toString()).toBe(multi);
    });

    it("keeps Shift+Enter for a new line, stored as <br>; Enter goes below", () => {
      const v = mount(multi, multi.length);
      const memo = cells(v)[3];
      memo.focus();
      const shift = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
      memo.dispatchEvent(shift);
      expect(shift.defaultPrevented).toBe(false);
      type(memo, "첫\n둘\n셋");
      const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      memo.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(true);
      expect(v.state.doc.toString()).toBe(multi.replace("첫<br/>둘", "첫<br>둘<br>셋"));
      expect(document.activeElement).toBe(cells(v)[5]);
    });

    it("refuses a line break in a formula", () => {
      const v = mount(multi, multi.length);
      const f = cells(v)[5];
      f.focus();
      expect(f.value).toBe("=1+1");
      const shift = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
      f.dispatchEvent(shift);
      expect(shift.defaultPrevented).toBe(true);
    });

    it("random sheets stay the same to the byte when every cell is entered and left", () => {
      let seed = 5;
      const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff);
      const parts = ["가", "a", " ", "\\|", "\\\\", "<br>", "<br/>", "<BR>", "<br />", "{^}", "=1+1", "=A1", "1,000", "'=x", "**b**"];
      const pick = () => parts[Math.floor(rand() * parts.length)];
      for (let n = 0; n < 30; n++) {
        const width = 1 + Math.floor(rand() * 3);
        const row = () => Array.from({ length: width }, () => pick() + (rand() < 0.5 ? pick() : "")).join(rand() < 0.5 ? " | " : "|");
        const body = ["항목 | 값", ...Array.from({ length: 1 + Math.floor(rand() * 3) }, row)].join("\n");
        const sheet = `글\n\n${FENCE}sheet\n${body}\n${FENCE}\n`;
        const v = mount(sheet, sheet.length);
        for (const c of cells(v)) {
          c.focus();
          c.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
          c.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        }
        flushSheetEdits(v, true);
        expect(v.state.doc.toString(), sheet).toBe(sheet);
        v.destroy();
        v.dom.remove();
        view = null;
      }
    }, 30_000); // 30 random sheets: slow when every core runs a test file at once

    it("moves up a row only from the cell's first line", () => {
      const v = mount(multi, multi.length);
      const memo = cells(v)[3];
      memo.focus();
      memo.setSelectionRange(memo.value.length, memo.value.length);
      const inside = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
      memo.dispatchEvent(inside);
      expect(inside.defaultPrevented).toBe(false);
      memo.setSelectionRange(0, 0);
      const out = new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true });
      memo.dispatchEvent(out);
      expect(out.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(cells(v)[1]);
    });
  });

  describe("line breaks at the ends of a cell are not stored", () => {
    const sheet = (...rows: string[]) => `${FENCE}sheet\n${rows.join("\n")}\n${FENCE}\n`;
    const d = sheet("품목 | 수량 | 금액", "가 | 2 | =B2*10", "나 | 3 | =B3*10");
    const line = (v: EditorView, n: number) => v.state.doc.toString().split("\n")[n];
    const total = (v: EditorView) => v.dom.querySelector("tr.cm-sheet-total")!.textContent;

    it("a number or formula pasted with one stays a number or formula, also while still in the cell", () => {
      const v = mount(d, d.length);
      const [qty, sum] = [cells(v)[4], cells(v)[5]];
      qty.focus();
      type(qty, "1200\n");
      expect(qty.value).toBe("1200\n"); // what is typed stays until the cell is left
      expect(total(v)).toBe("합계1,20312,030");
      sum.focus();
      flushSheetEdits(v);
      expect(line(v, 2)).toBe("가 | 1200 | =B2*10");
      expect(qty.value).toBe("1200");
      type(sum, "\n=B2*2\n\n");
      cells(v)[0].focus();
      flushSheetEdits(v);
      expect(line(v, 2)).toBe("가 | 1200 | =B2*2");
      expect(sum.value).toBe("2,400");
    });

    it("the break between two lines is stored once there is text after it", () => {
      const v = mount(d, d.length);
      const name = cells(v)[3];
      name.focus();
      type(name, "가\n");
      flushSheetEdits(v); // a save in the middle of typing
      expect(line(v, 2)).toBe("가 | 2 | =B2*10");
      expect(document.activeElement).toBe(name);
      expect(name.value).toBe("가\n");
      type(name, "가\n\n나\n");
      flushSheetEdits(v);
      expect(line(v, 2)).toBe("가<br><br>나 | 2 | =B2*10");
      type(name, "\n");
      flushSheetEdits(v);
      expect(line(v, 2)).toBe("|  | 2 | =B2*10 |");
      type(name, "{^}\n");
      flushSheetEdits(v);
      expect(line(v, 2)).toBe("'{^} | 2 | =B2*10");
    });

    it("a cell written so elsewhere stays as it is until its text changes", () => {
      const other = sheet("품목 | 수량", "가<br> | 2");
      const v = mount(other, other.length);
      const name = cells(v)[2];
      name.focus();
      type(name, name.value);
      cells(v)[3].focus();
      flushSheetEdits(v);
      expect(v.state.doc.toString()).toBe(other);
    });
  });

  describe("numbers are not wrapped (FR-EDT-13)", () => {
    const widths = (v: EditorView) => [...v.dom.querySelectorAll<HTMLElement>("colgroup col")].map((c) => parseFloat(c.style.width));

    it("marks a number's cell, sizer included, and makes its column wide enough for the total", () => {
      // jsdom measures a line as 0.6em a character: "1,000,000" (the total) is wider than "500000".
      const d = `${FENCE}sheet\n항목 | 금액 | 메모\n가 | 500000 | 글\n나 | 500000 | 글\n${FENCE}\n`;
      const v = mount(d, d.length);
      const amount = cells(v)[4];
      expect(amount.classList.contains("num")).toBe(true);
      expect(amount.parentElement!.classList.contains("num")).toBe(true);
      expect(cells(v)[5].parentElement!.classList.contains("num")).toBe(false);
      expect(v.dom.querySelector("tr.cm-sheet-total")!.textContent).toContain("1,000,000");
      expect(widths(v)[2]).toBeGreaterThanOrEqual(Math.ceil("1,000,000".length * 13 * 0.6 + 14));
    });

    it("widens a formula's column while another cell is typed in", () => {
      const d = `${FENCE}sheet\n항목 | 수량 | 금액\n가 | 1 | =B2*1000\n${FENCE}\n`;
      const v = mount(d, d.length);
      const before = widths(v)[3];
      const qty = cells(v)[4];
      qty.focus();
      type(qty, "123456789");
      expect(cells(v)[5].value).toBe("123,456,789,000");
      expect(widths(v)[3]).toBeGreaterThan(before);
      expect(widths(v)[3]).toBeGreaterThanOrEqual(Math.ceil("123,456,789,000".length * 13 * 0.6 + 14));
    });

    it("shows a focused formula as text, wrapped, and its number again on focusout", () => {
      const d = `${FENCE}sheet\n항목 | 값 | 합\n가 | 1 | =B2+B2+B2+B2+B2+B2+B2+B2+B2+B2+B2+B2+B2+B2+B2+B2\n${FENCE}\n`;
      const v = mount(d, d.length);
      const sum = cells(v)[5];
      const isNum = () => sum.classList.contains("num") || sum.parentElement!.classList.contains("num");
      expect(sum.classList.contains("num")).toBe(true);
      const before = widths(v)[3];
      sum.focus();
      expect(sum.value.startsWith("=")).toBe(true);
      expect(isNum()).toBe(false);
      // Its column widens for the formula, up to 20em, past which it wraps.
      expect(widths(v)[3]).toBe(20 * 13);
      type(sum, `${sum.value}+1`);
      expect(isNum()).toBe(false);
      // Typing elsewhere refreshes every cell: the focused formula stays text.
      sum.blur();
      expect(sum.value).toBe("17");
      expect(sum.classList.contains("num")).toBe(true);
      expect(sum.parentElement!.classList.contains("num")).toBe(true);
      expect(widths(v)[3]).toBe(before);
    });

    it("measures an amount in 원 as a number: its column is as wide as it, past 20em", () => {
      const won = "111,111,111,111,111,111,111,111,111원";
      const d = `${FENCE}sheet\n항목 | 금액\n가 | ${won}\n${FENCE}\n`;
      const v = mount(d, d.length);
      expect(cells(v)[3].classList.contains("num")).toBe(true);
      expect(widths(v)[2]).toBeGreaterThanOrEqual(Math.ceil(won.length * 13 * 0.6 + 14));
      expect(widths(v)[2]).toBeGreaterThan(20 * 13);
    });

    it("evaluates the sheet once per keystroke", () => {
      const d = `${FENCE}sheet\n항목 | 수량 | 금액 | 세금\n가 | 1 | =B2*1000 | =C2/10\n나 | 2 | =B3*1000 | =C3/10\n${FENCE}\n`;
      const v = mount(d, d.length);
      const qty = cells(v)[5];
      qty.focus();
      const count = vi.mocked(evaluateSheet);
      count.mockClear();
      type(qty, "3");
      expect(count).toHaveBeenCalledTimes(1);
      expect(cells(v)[6].value).toBe("3,000");
    });
  });
});

describe("where a grid is scrolled", () => {
  let view: EditorView;
  const A = `${FENCE}sheet\na | b\n1 | 2\n3 | 4\n${FENCE}`;
  const B = `${FENCE}sheet\nc | d\n5 | 6\n${FENCE}`;
  const open = (doc: string) => {
    const state = EditorState.create({ doc, selection: { anchor: 0 }, extensions: [markdown({ base: markdownLanguage }), history(), sheetBlock] });
    ensureSyntaxTree(state, doc.length, 5000);
    view = new EditorView({ state, parent: document.body });
    view.dispatch({ selection: { anchor: 0 } });
  };
  const boxes = () => [...view.dom.querySelectorAll<HTMLElement>(".cm-sheet > .sheet-box")];
  const scroll = (i: number, left: number, top: number) => {
    const box = boxes()[i];
    Object.defineProperty(box, "clientHeight", { value: 300, configurable: true }); // jsdom: no layout
    Object.assign(box, { scrollLeft: left, scrollTop: top });
    box.dispatchEvent(new Event("scroll"));
  };
  afterEach(() => {
    view.destroy();
    view.dom.remove();
  });

  it("stays when a row is deleted, a column is added and an edit is undone", () => {
    open(`앞\n\n${A}\n`);
    const [box] = boxes();
    scroll(0, 70, 90);
    view.dom.querySelectorAll<HTMLButtonElement>("button.cm-sheet-delrow")[1].click();
    expect([box.scrollLeft, box.scrollTop]).toEqual([70, 90]);
    undo(view);
    expect(boxes()).toEqual([box]);
    expect([box.scrollLeft, box.scrollTop]).toEqual([70, 90]);
    view.dom.querySelector<HTMLButtonElement>("button.cm-sheet-addcol")!.click();
    expect(box.scrollTop).toBe(90);
  });

  it("is remembered while the raw text is edited, and follows its sheet when another comes before it", () => {
    open(`앞\n\n${A}\n\n글\n`);
    scroll(0, 70, 90);
    view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf("1 | 2") } });
    expect(boxes()).toEqual([]);
    view.dispatch({ changes: { from: view.state.selection.main.head, insert: "9" } });
    view.dispatch({ selection: { anchor: 0 } });
    expect(sheetSpots(view)).toEqual([{ left: 70, top: 90 }]);
    view.dispatch({ changes: { from: 2, insert: `\n${B}\n\n` } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    expect(findSheetBlocks(view.state)).toHaveLength(2);
    expect(sheetSpots(view)).toEqual([{ left: 0, top: 0 }, { left: 70, top: 90 }]);
  });

  // Reported bug: with as many sheets as before, the spots were handed out in order.
  it("stays with its sheet when one edit removes a sheet and puts in another", () => {
    const C = `${FENCE}sheet\ne | f\n7 | 8\n${FENCE}`;
    open(`앞\n\n${A}\n\n글\n\n${B}\n\n끝\n`);
    scroll(0, 10, 20);
    scroll(1, 70, 90);
    const text = view.state.doc.toString();
    const a = text.indexOf(A);
    view.dispatch({ changes: [{ from: a, to: a + A.length }, { from: text.indexOf("끝"), insert: `${C}\n\n` }] });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    view.dispatch({ selection: { anchor: 0 } });
    expect(findSheetBlocks(view.state)).toHaveLength(2);
    expect(sheetSpots(view)).toEqual([{ left: 70, top: 90 }, { left: 0, top: 0 }]);
  });

  it("is kept in order when the whole text is replaced", () => {
    open(`앞\n\n${A}\n\n${B}\n`);
    scroll(0, 10, 20);
    scroll(1, 70, 90);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: `새 앞\n\n${A}\n\n${B}\n` } });
    ensureSyntaxTree(view.state, view.state.doc.length, 5000);
    expect(sheetSpots(view)).toEqual([{ left: 10, top: 20 }, { left: 70, top: 90 }]);
  });

  it("is given back when the note opens again", () => {
    open(`앞\n\n${A}\n\n${B}\n`);
    scroll(1, 5, 6);
    const saved = sheetSpots(view);
    view.destroy();
    view.dom.remove();
    open(`앞\n\n${A}\n\n${B}\n`);
    restoreSheetSpots(view, saved);
    expect(sheetSpots(view)).toEqual([{ left: 0, top: 0 }, { left: 5, top: 6 }]);
  });

  it("the buttons stand outside the part that scrolls", () => {
    open(`앞\n\n${A}\n`);
    for (const act of ["raw", "addrow"]) expect(view.dom.querySelector(`[data-act=${act}]`)!.closest(".sheet-box")).toBeNull();
  });
});
