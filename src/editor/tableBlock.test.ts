// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { splitRow } from "../lib/mdTable";
import { findTables, flushTableEdits, gridTableText, TABLE_GRID_MAX_CELLS, tableBlock, tableLinks, type TableLinkEnv } from "./tableBlock";
import { tableBreak } from "./tableEnter";

function stateOf(doc: string) {
  const state = EditorState.create({ doc, extensions: markdown({ base: markdownLanguage }) });
  expect(ensureSyntaxTree(state, doc.length, 5000)).not.toBeNull();
  return state.update({}).state;
}

// Some cases build tables of 1,500 cells or many random tables: slow when every core runs a test file at once.
vi.setConfig({ testTimeout: 30_000 });

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
  document.body.innerHTML = "";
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

function mount(doc: string, anchor = 0, links?: TableLinkEnv) {
  const extensions = [markdown({ base: markdownLanguage }), history(), tableBlock];
  if (links) extensions.push(tableLinks.of(links));
  const state = EditorState.create({ doc, selection: { anchor }, extensions });
  ensureSyntaxTree(state, doc.length, 5000);
  view = new EditorView({ state, parent: document.body });
  view.dispatch({ selection: { anchor } });
  return view;
}
/** The editor's parse of the text after an edit carried to its end (under load it may stop early), and the grids drawn. */
function settle(v: EditorView) {
  ensureSyntaxTree(v.state, v.state.doc.length, 5000);
  v.dispatch({});
}
const fields = (v: EditorView) => [...v.dom.querySelectorAll<HTMLTextAreaElement>("textarea.cm-table-cell")];
const field = (v: EditorView, r: number, c: number) => v.dom.querySelector<HTMLTextAreaElement>(`textarea.cm-table-cell[data-r="${r}"][data-c="${c}"]`)!;
const type = (f: HTMLTextAreaElement, text: string) => {
  f.focus();
  f.value = text;
  f.dispatchEvent(new Event("input", { bubbles: true }));
};
const key = (f: HTMLTextAreaElement, k: string, init: KeyboardEventInit = {}) => {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  f.dispatchEvent(e);
  return e;
};
const leave = (f: HTMLTextAreaElement) => f.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));

const DOC = "앞\n\n| 항목 | 내용 |\n| :--- | ---: |\n| **굵게** | [[노트]] |\n| 가<br/>나 | a \\| b |\n\n뒤";

describe("findTables (FR-EDT-15)", () => {
  it("finds a top-level table", () => {
    const state = stateOf(DOC);
    const [t] = findTables(state);
    expect(state.sliceDoc(t.from, t.to)).toBe("| 항목 | 내용 |\n| :--- | ---: |\n| **굵게** | [[노트]] |\n| 가<br/>나 | a \\| b |");
  });

  it("leaves tables in quotes and lists, broken ones, wider rows and [[link|alias]] as text", () => {
    const docs = [
      "> | a | b |\n> | --- | --- |\n> | 1 | 2 |\n",
      "- x\n\n  | a | b |\n  | --- | --- |\n  | 1 | 2 |\n",
      "| a | b |\n| --- |\n| 1 | 2 |\n",
      "| a | b |\n| --- | --- |\n| 1 | 2 | 3 |\n",
      "| a | b |\n| --- | --- |\n| [[노트|별칭]] | 2 |\n",
      "a | b\n",
    ];
    for (const doc of docs) expect(findTables(stateOf(doc)), doc).toEqual([]);
  });

  it("takes tables without outer bars and with an escaped alias", () => {
    expect(findTables(stateOf("a | b\n--- | ---\n1 | 2\n"))).toHaveLength(1);
    expect(findTables(stateOf("| a | b |\n| --- | --- |\n| [[노트\\|별칭]] | 2 |\n"))).toHaveLength(1);
  });
});

describe("table grid (SCR-04, FR-EDT-15)", () => {
  it("shows the cells as typed, line breaks as such, and the source when the cursor is inside", () => {
    const v = mount(DOC);
    expect(fields(v).map((f) => f.value)).toEqual(["항목", "내용", "**굵게**", "[[노트]]", "가\n나", "a | b"]);
    const shown = v.dom.querySelectorAll(".cm-cell-view");
    expect(shown[2].innerHTML).toContain("<strong>굵게</strong>");
    expect(shown[4].innerHTML).toMatch(/가<br\/?>나/);
    v.dispatch({ selection: { anchor: DOC.indexOf("굵게") } });
    expect(fields(v)).toHaveLength(0);
  });

  it("writes only the edited cell, with <br> and an escaped bar", () => {
    const v = mount(DOC);
    type(field(v, 1, 1), "x | y\nz");
    leave(field(v, 1, 1));
    expect(v.state.doc.toString()).toBe(DOC.replace("[[노트]]", "x \\| y<br>z"));
  });

  it("leaves a cell untouched when its text was not changed, whatever its spelling", () => {
    const v = mount(DOC);
    for (const f of fields(v)) {
      f.focus();
      f.dispatchEvent(new Event("input", { bubbles: true }));
      leave(f);
    }
    flushTableEdits(v, true);
    expect(v.state.doc.toString()).toBe(DOC);
  });

  it("lets Shift+Enter break the line and Enter go to the cell below, adding a row at the end", () => {
    const v = mount(DOC);
    const f = field(v, 2, 1);
    expect(key(f, "Enter", { shiftKey: true }).defaultPrevented).toBe(false);
    type(f, "a | b\n둘째");
    expect(key(f, "Enter").defaultPrevented).toBe(true);
    const doc = v.state.doc.toString();
    expect(doc.split("\n").length).toBe(DOC.split("\n").length + 1);
    expect(doc).toContain("| a \\| b<br>둘째 |\n|  |  |\n\n뒤");
    expect(document.activeElement).toBe(field(v, 3, 1));
  });

  it("moves with Enter to the next row and with Tab to the next cell", () => {
    const v = mount(DOC);
    key(field(v, 0, 0), "Enter");
    expect(document.activeElement).toBe(field(v, 1, 0));
    key(field(v, 1, 0), "Tab");
    expect(document.activeElement).toBe(field(v, 1, 1));
    key(field(v, 1, 1), "Tab", { shiftKey: true });
    expect(document.activeElement).toBe(field(v, 1, 0));
    expect(v.state.doc.toString()).toBe(DOC);
  });

  it("moves up and down by row only from the first or last line of a cell", () => {
    const v = mount(DOC);
    const f = field(v, 2, 0); // "가\n나"
    f.focus();
    f.setSelectionRange(f.value.length, f.value.length);
    expect(key(f, "ArrowUp").defaultPrevented).toBe(false); // the caret goes to 가 first
    f.setSelectionRange(0, 0);
    expect(key(f, "ArrowUp").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(field(v, 1, 0));
  });

  it("writes on flush, then undoes in one step", () => {
    const v = mount(DOC);
    type(field(v, 0, 0), "이름");
    flushTableEdits(v);
    expect(v.state.doc.toString()).toBe(DOC.replace("| 항목 |", "| 이름 |"));
    undo(v);
    expect(v.state.doc.toString()).toBe(DOC);
  });

  it("does not write while composing, and writes when the composition ends", () => {
    const v = mount(DOC);
    const f = field(v, 1, 0);
    f.focus();
    f.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    f.value = "한";
    f.dispatchEvent(new Event("input", { bubbles: true }));
    expect(key(f, "Enter", { isComposing: true }).defaultPrevented).toBe(false);
    leave(f);
    expect(v.state.doc.toString()).toBe(DOC);
    f.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    expect(v.state.doc.toString()).toBe(DOC.replace("**굵게**", "한"));
  });

  it("adds and removes rows and columns as whole lines", () => {
    const doc = "| a | b |\n| --- | :-: |\n| 1 | 2 |\n";
    const v = mount(doc, doc.length);
    const click = (sel: string) => v.dom.querySelector<HTMLButtonElement>(sel)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    click("button.cm-sheet-addcol");
    expect(v.state.doc.toString()).toBe("| a | b |  |\n| --- | :-: | --- |\n| 1 | 2 |  |\n");
    click('button.cm-sheet-delcol[data-i="0"]');
    expect(v.state.doc.toString()).toBe("| b |  |\n| :-: | --- |\n| 2 |  |\n");
    click("button.cm-sheet-add");
    expect(v.state.doc.toString()).toBe("| b |  |\n| :-: | --- |\n| 2 |  |\n|  |  |\n");
    click('button.cm-sheet-delrow[data-i="1"]');
    expect(v.state.doc.toString()).toBe("| b |  |\n| :-: | --- |\n|  |  |\n");
  });

  it("follows a [[link]] with Ctrl+click and never opens one by a plain click when so set", () => {
    const follow = vi.fn();
    const env: TableLinkEnv = { path: () => "a.md", follow, openPath: vi.fn(), openUrl: vi.fn(), clickMode: () => "ctrl" };
    const v = mount(DOC, 0, env);
    const link = v.dom.querySelectorAll(".cm-cell-view")[3].querySelector("a")!;
    link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    expect(follow).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(field(v, 1, 1));
    link.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, ctrlKey: true }));
    expect(follow).toHaveBeenCalledWith("노트", null);
  });
});

/** A small seeded random source, so a failure can be run again. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

describe("tables not edited stay the same to the byte (FR-EDT-15)", () => {
  const parts = ["가", "a", " ", "  ", "\\|", "\\\\", "<br>", "<br/>", "<BR>", "<br />", "{^}", "**b**", "`c`", "[[노트]]", "[[노트\\|별칭]]", "=1+1", "1,000"];
  const delims = [" --- ", ":---", " ---: ", " :-: ", "-"];

  it("opening, entering and leaving every cell and saving changes nothing", () => {
    const rand = rng(11);
    const pick = <T,>(a: T[]) => a[Math.floor(rand() * a.length)];
    for (let n = 0; n < 40; n++) {
      const width = 1 + Math.floor(rand() * 3);
      const cell = () => {
        let s = rand() < 0.15 ? "" : "";
        for (let i = Math.floor(rand() * 3); i >= 0; i--) s += pick(parts);
        return rand() < 0.1 ? " " : s;
      };
      const lead = rand() < 0.85 ? "|" : "";
      const row = (k = width) => {
        const cs = Array.from({ length: k }, cell);
        const end = lead && rand() < 0.2 ? "" : "|";
        return lead + cs.join("|") + (lead ? end : "");
      };
      const lines = [row(), lead + Array.from({ length: width }, () => pick(delims)).join("|") + (lead ? "|" : "")];
      const rows = Math.floor(rand() * 4);
      for (let i = 0; i < rows; i++) lines.push(row(rand() < 0.2 ? Math.max(1, width - 1) : width));
      const wrapper = pick(["", "> ", "- "]);
      const body = lines.map((l, i) => (wrapper === "- " && i > 0 ? "  " : wrapper) + l).join("\n");
      const doc = `글\n\n${body}\n\n뒤 | 끝\n`;
      const v = mount(doc);
      for (const f of fields(v)) {
        f.focus();
        f.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
        f.dispatchEvent(new Event("input", { bubbles: true }));
        key(f, "ArrowDown");
        leave(f);
      }
      flushTableEdits(v, true);
      expect(v.state.doc.toString(), doc).toBe(doc);
      view?.destroy();
      view = null;
    }
  });

  it("editing one cell changes the bytes of that cell only", () => {
    const rand = rng(23);
    const pick = <T,>(a: T[]) => a[Math.floor(rand() * a.length)];
    let checked = 0;
    for (let n = 0; n < 40; n++) {
      const width = 1 + Math.floor(rand() * 3);
      const cell = () => pick(parts) + pick(parts);
      const row = () => "|" + Array.from({ length: width }, cell).join("|") + "|";
      const lines = [row(), "|" + Array.from({ length: width }, () => pick(delims)).join("|") + "|", row(), row()];
      const doc = `${lines.join("\n")}\n`;
      const v = mount(doc, doc.length);
      const all = fields(v);
      if (!all.length) {
        view?.destroy();
        view = null;
        continue;
      }
      const f = pick(all);
      type(f, "새 글");
      leave(f);
      const after = v.state.doc.toString();
      // What changed lies within one cell of one line.
      let a = 0;
      while (after[a] === doc[a]) a++;
      let b = 0;
      while (b < doc.length - a && after[after.length - 1 - b] === doc[doc.length - 1 - b]) b++;
      const removed = doc.slice(a, doc.length - b);
      expect(removed.includes("\n"), doc).toBe(false);
      expect(after.slice(a, after.length - b)).not.toContain("|");
      expect(after).toContain("새 글");
      checked++;
      view?.destroy();
      view = null;
    }
    expect(checked).toBeGreaterThan(20);
  });
});

describe("review fixes (FR-EDT-15)", () => {
  const slash = String.fromCharCode(92);

  it("keeps the row's width when a cell with an escaped bar after backslashes is edited", () => {
    const doc = "앞\n\n| h | k |\n| - | - |\n| a" + slash.repeat(3) + "|b | KEEP_NEIGHBOR |\n";
    const v = mount(doc);
    const f = field(v, 1, 0);
    expect(f.value).toBe("a" + slash + "|b");
    type(f, f.value + "x");
    flushTableEdits(v, true);
    expect(findTables(v.state)).toHaveLength(1);
    expect(v.state.doc.toString()).toBe(doc.replace("|b |", "|bx |"));
    expect(field(v, 1, 1).value).toBe("KEEP_NEIGHBOR");
  });

  it("does not let a backslash at the end of a cell in a compact table escape the next bar", () => {
    const doc = "앞\n\n|h|k|\n|-|-|\n|a|KEEP_NEIGHBOR|\n";
    const v = mount(doc);
    type(field(v, 1, 0), "new" + slash);
    flushTableEdits(v, true);
    expect(v.dom.querySelectorAll("textarea.cm-table-cell")).toHaveLength(4);
    expect(field(v, 1, 0).value).toBe("new" + slash);
    expect(field(v, 1, 1).value).toBe("KEEP_NEIGHBOR");
  });

  it("keeps the text being composed when a row is added", () => {
    const v = mount("앞\n\n| h | k |\n| - | - |\n| old | keep |\n");
    const f = field(v, 1, 0);
    f.focus();
    f.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    type(f, "한글");
    v.dom.querySelector<HTMLButtonElement>('button[data-act="addrow"]')!.click();
    f.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    flushTableEdits(v, true);
    expect(v.state.doc.toString()).toContain("한글");
  });

  it("leaves a table inside a long YAML value as text", () => {
    const doc = "---\nlarge: " + "x".repeat(66000) + "\ndetails: |\n\n  | h | k |\n  | - | - |\n  | a | b |\n---\n본문\n";
    const v = mount(doc, doc.length);
    expect(findTables(v.state)).toHaveLength(0);
  });

  const DOC2 = "앞\n\n| h | k |\n| - | - |\n| old | keep |\n| 2 | x |\n";
  const cases: [string, string, (doc: string) => void][] = [
    ["adding a row", 'button[data-act="addrow"]', (d) => expect(d).toBe("앞\n\n| h | k |\n| - | - |\n| 한글 | keep |\n| 2 | x |\n|  |  |\n")],
    ["adding a column", 'button[data-act="addcol"]', (d) => expect(d).toBe("앞\n\n| h | k |  |\n| - | - | --- |\n| 한글 | keep |  |\n| 2 | x |  |\n")],
    ["deleting another row", 'button[data-act="delrow"][data-i="2"]', (d) => expect(d).toBe("앞\n\n| h | k |\n| - | - |\n| 한글 | keep |\n")],
    ["deleting another column", 'button[data-act="delcol"][data-i="1"]', (d) => expect(d).toBe("앞\n\n| h |\n| - |\n| 한글 |\n| 2 |\n")],
    ["switching to the source", 'button[data-act="raw"]', (d) => expect(d).toBe(DOC2.replace("old", "한글"))],
  ];
  for (const [name, sel, check] of cases) {
    it(`writes the text being composed before ${name}`, () => {
      const v = mount(DOC2);
      const f = field(v, 1, 0);
      f.focus();
      f.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      type(f, "한글");
      v.dom.querySelector<HTMLButtonElement>(sel)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      check(v.state.doc.toString());
      // The grid goes on: a later edit is written at once, not held back as if still composing.
      const g = field(v, 0, 0);
      if (g) {
        type(g, "H");
        leave(g);
        expect(v.state.doc.toString()).toContain("| H |");
      }
    });
  }

  it("edits cells with backslashes and bars so that the row keeps its cells", () => {
    const values = ["a" + slash, "a" + slash.repeat(2), "a" + slash.repeat(3), slash + "|", slash.repeat(2) + "|", slash.repeat(3) + "|b", "x|y", slash];
    for (const tight of [true, false]) {
      for (const value of values) {
        const doc = tight ? "앞\n\n|h|k|m|\n|-|-|-|\n|a|b|KEEP|\n" : "앞\n\n| h | k | m |\n| - | - | - |\n| a | b | KEEP |\n";
        const v = mount(doc);
        type(field(v, 1, 1), value);
        leave(field(v, 1, 1));
        flushTableEdits(v, true);
        const after = v.state.doc.toString();
        expect(findTables(stateOf(after)), after).toHaveLength(1);
        settle(v);
        expect(fields(v).map((f) => f.value), after).toEqual(["h", "k", "m", "a", value, "KEEP"]);
        view?.destroy();
        view = null;
      }
    }
  });
});

describe("big tables stay text (FR-EDT-15)", () => {
  const big = (rows: number, cols: number) =>
    ["|" + " h |".repeat(cols), "|" + " --- |".repeat(cols), ...Array.from({ length: rows - 1 }, (_, r) => "|" + ` v${r} |`.repeat(cols))].join("\n");

  it("shows a table of up to TABLE_GRID_MAX_CELLS cells as a grid, and a bigger one as text", () => {
    const cols = 10;
    const rows = TABLE_GRID_MAX_CELLS / cols;
    expect(findTables(stateOf(`앞\n\n${big(rows, cols)}\n`))).toHaveLength(1);
    expect(findTables(stateOf(`앞\n\n${big(rows + 1, cols)}\n`))).toHaveLength(0);
  });

  it("puts <br> with Shift+Enter in a big table left as text", () => {
    const doc = `앞\n\n${big(TABLE_GRID_MAX_CELLS / 10 + 1, 10)}\n`;
    const at = doc.indexOf("v3") + 1;
    const state = EditorState.create({ doc, selection: { anchor: at }, extensions: markdown({ base: markdownLanguage }) });
    ensureSyntaxTree(state, doc.length, 5000);
    const s = state.update({}).state;
    const spec = tableBreak(s)!;
    expect(s.update(spec).state.doc.toString()).toBe(doc.slice(0, at) + "<br>" + doc.slice(at));
  });
});

describe("a change that makes the table too big for a grid (FR-EDT-15)", () => {
  const cols = 10;
  const rows = TABLE_GRID_MAX_CELLS / cols; // heading included: exactly at the limit
  const head = "|" + Array.from({ length: cols }, (_, c) => ` h${c} |`).join("");
  const body = Array.from({ length: rows - 1 }, (_, r) => "|" + Array.from({ length: cols }, (_, c) => ` v${r}-${c} |`).join(""));
  const DOC = ["앞", "", head, "|" + " --- |".repeat(cols), ...body, "", "뒤", ""].join("\n");
  const lastRow = rows - 1;
  /** Where the cursor is, as (line text, column in it). */
  const caret = (v: EditorView) => {
    const pos = v.state.selection.main.head;
    const line = v.state.doc.lineAt(pos);
    return { line: line.text, col: pos - line.from };
  };
  const typeText = (v: EditorView, text: string) => {
    const pos = v.state.selection.main.head;
    v.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent: "input.type" });
  };

  it("starts as a grid", () => {
    const v = mount(DOC);
    expect(v.dom.querySelectorAll(".cm-table-grid")).toHaveLength(1);
  });

  it("Enter on the last row: the cursor goes into the new row's cell in the text, where typing goes", () => {
    const v = mount(DOC);
    key(field(v, lastRow, 3), "Enter");
    expect(v.dom.querySelectorAll(".cm-table-grid")).toHaveLength(0);
    expect(v.hasFocus).toBe(true);
    const at = caret(v);
    expect(at.line).toBe("|" + "  |".repeat(cols));
    expect(at.col).toBe(3 * 3 + 2); // inside the fourth blank cell
    typeText(v, "새");
    expect(v.state.doc.toString()).toContain("|  |  |  | 새 |  |");
  });

  it("Tab past the last cell: the cursor goes to the new row's first cell", () => {
    const v = mount(DOC);
    key(field(v, lastRow, cols - 1), "Tab");
    expect(v.dom.querySelectorAll(".cm-table-grid")).toHaveLength(0);
    expect(v.hasFocus).toBe(true);
    expect(caret(v)).toEqual({ line: "|" + "  |".repeat(cols), col: 2 });
  });

  it("the + row button: the cursor goes to the new row's first cell", () => {
    const v = mount(DOC);
    v.dom.querySelector<HTMLButtonElement>("button.cm-sheet-add")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(v.dom.querySelectorAll(".cm-table-grid")).toHaveLength(0);
    expect(v.hasFocus).toBe(true);
    expect(caret(v)).toEqual({ line: "|" + "  |".repeat(cols), col: 2 });
  });

  it("the + column button: the cursor goes to the cell that had the focus, else to the new column's heading", () => {
    let v = mount(DOC);
    const f = field(v, 5, 2);
    f.focus();
    v.dom.querySelector<HTMLButtonElement>("button.cm-sheet-addcol")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(v.dom.querySelectorAll(".cm-table-grid")).toHaveLength(0);
    expect(v.hasFocus).toBe(true);
    let at = caret(v);
    expect(at.line.startsWith("| v4-0 | v4-1 | v4-2 |")).toBe(true);
    expect(at.line.slice(0, at.col)).toBe("| v4-0 | v4-1 | v4-2");

    v.destroy();
    view = null;
    v = mount(DOC);
    v.dom.querySelector<HTMLButtonElement>("button.cm-sheet-addcol")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(v.hasFocus).toBe(true);
    at = caret(v);
    expect(at.line).toBe(head + "  |");
    expect(at.col).toBe(head.length + 1);
  });

  it("a table cut back under the limit in its text stays text while the cursor is in it, then is a grid again", () => {
    const big = DOC.replace("\n\n뒤", "\n" + "|" + "  |".repeat(cols) + "\n\n뒤");
    const v = mount(big, big.indexOf("v3-3"));
    v.focus();
    expect(v.dom.querySelectorAll(".cm-table-grid")).toHaveLength(0);
    // Delete the last row in the text.
    const last = v.state.doc.line(v.state.doc.lineAt(big.indexOf("\n\n뒤")).number);
    v.dispatch({ changes: { from: last.from - 1, to: last.to, insert: "" } });
    expect(v.dom.querySelectorAll(".cm-table-grid")).toHaveLength(0);
    expect(v.hasFocus).toBe(true);
    expect(v.state.doc.toString()).toBe(DOC);
    // The cursor leaves the table: a grid again.
    v.dispatch({ selection: { anchor: v.state.doc.length } });
    expect(v.dom.querySelectorAll(".cm-table-grid")).toHaveLength(1);
  });
});

describe("going into the text of a row written short (FR-EDT-15)", () => {
  const cols = 10;
  const head = "|" + " h |".repeat(cols);
  const tableOf = (row: string, rows = TABLE_GRID_MAX_CELLS / cols - 1) => "앞\n\n" + [head, "|" + " - |".repeat(cols), ...Array(rows).fill(row)].join("\n") + "\n\n뒤\n";
  const full = Array.from({ length: cols }, (_, c) => `v${c}`);
  const shapes = {
    spaced: "| " + full.join(" | ") + " |",
    compact: "|" + full.join("|") + "|",
    noOuter: full.join(" | "),
    ragged: "| v |",
    raggedNoOuter: "v | w",
    blank: "|",
  };
  /** The cell (index in the line) the cursor is in. */
  const cellAt = (v: EditorView) => {
    const at = v.state.selection.main.head;
    const line = v.state.doc.lineAt(at);
    return splitRow(line.text).cells.findIndex((c) => c.from <= at - line.from && at - line.from <= c.to);
  };
  const addCol = (v: EditorView) => v.dom.querySelector<HTMLButtonElement>('button[data-act="addcol"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }));

  for (const [shape, row] of Object.entries(shapes)) {
    for (const c of [0, 4, 8, 9]) {
      it(`keeps the column when a ${shape} row's cell ${c} had the focus and a column is added`, () => {
        const doc = tableOf(row);
        const v = mount(doc);
        field(v, 5, c).focus();
        addCol(v);
        expect(v.dom.querySelectorAll(".cm-table-grid")).toHaveLength(0);
        expect(v.hasFocus).toBe(true);
        expect(cellAt(v)).toBe(c);
        // Typing goes into that column: read back as a table, the text is in cell c of that row.
        const pos = v.state.selection.main.head;
        v.dispatch({ changes: { from: pos, insert: "NEXT" }, selection: { anchor: pos + 4 } });
        const line = v.state.doc.lineAt(pos).text;
        expect(splitRow(line).cells[c].text, line).toBe(c < splitRow(row).cells.length ? `${splitRow(row).cells[c].text}NEXT` : "NEXT");
      });
    }
  }

  it("the padding goes with the column add: one undo takes both back", () => {
    const doc = tableOf("| v |");
    const v = mount(doc);
    field(v, 5, 8).focus();
    addCol(v);
    expect(v.state.doc.lineAt(v.state.selection.main.head).text).toBe("| v |" + "  |".repeat(8));
    undo(v);
    expect(v.state.doc.toString()).toBe(doc);
  });

  it("pads only the row the cursor goes to", () => {
    const doc = tableOf("| v |");
    const v = mount(doc);
    field(v, 5, 8).focus();
    addCol(v);
    const lines = v.state.doc.toString().split("\n");
    const rows = lines.slice(4, 4 + TABLE_GRID_MAX_CELLS / cols - 1);
    expect(rows.filter((l) => l !== "| v |  |")).toEqual(["| v |" + "  |".repeat(8)]);
    expect(rows.indexOf("| v |" + "  |".repeat(8))).toBe(4); // grid row 5 is line 4 of the rows
  });

  it("Enter and Tab past the end go into the new full row, whatever the rows above", () => {
    for (const k of ["Enter", "Tab"]) {
      const doc = tableOf("| v |");
      const v = mount(doc);
      const last = TABLE_GRID_MAX_CELLS / cols - 1;
      key(field(v, last, k === "Tab" ? cols - 1 : 6), k);
      expect(v.hasFocus).toBe(true);
      expect(v.state.doc.lineAt(v.state.selection.main.head).text).toBe("|" + "  |".repeat(cols));
      expect(cellAt(v)).toBe(k === "Tab" ? 0 : 6);
      view?.destroy();
      view = null;
    }
  });
});

describe("tables without outer bars (FR-EDT-15)", () => {
  const doc = "앞\n\n품목 | 수량 | 단가\n--- | --- | ---\n사과 | 10 | 500\n배 |  | 700\n\n뒤";
  const lines = (v: EditorView) => v.state.doc.toString().split("\n").slice(2, 6);
  const values = (v: EditorView) => fields(v).map((f) => f.value);

  it.each([
    [0, 0, "", ["|  | 수량 | 단가", "--- | --- | ---", "사과 | 10 | 500", "배 |  | 700"]],
    [0, 2, "", ["품목 | 수량 |  |", "--- | --- | ---", "사과 | 10 | 500", "배 |  | 700"]],
    [1, 0, "", ["품목 | 수량 | 단가", "--- | --- | ---", "|  | 10 | 500", "배 |  | 700"]],
    [1, 0, "- 할 일", ["품목 | 수량 | 단가", "--- | --- | ---", "| - 할 일 | 10 | 500", "배 |  | 700"]],
    [1, 0, "```", ["품목 | 수량 | 단가", "--- | --- | ---", "| ``` | 10 | 500", "배 |  | 700"]],
  ])("cell %i, %i written as %j keeps the table and its columns", (r, c, text, want) => {
    const v = mount(doc);
    const now = values(v);
    now[r * 3 + c] = text;
    type(field(v, r, c), text);
    leave(field(v, r, c));
    settle(v);
    expect(lines(v)).toEqual(want);
    expect(values(v)).toEqual(now);
    expect(gridTableText(lines(v))).toBe(true);
  });

  it("undo takes the added bar back with the text", () => {
    const v = mount(doc);
    type(field(v, 1, 0), "");
    leave(field(v, 1, 0));
    settle(v);
    undo(v);
    expect(v.state.doc.toString()).toBe(doc);
  });

  it("stays a table when a column is added, or the one before a blank cell is deleted", () => {
    const v = mount(doc);
    v.dom.querySelector<HTMLButtonElement>('button[data-act="addcol"]')!.click();
    settle(v);
    expect(values(v)).toEqual(["품목", "수량", "단가", "", "사과", "10", "500", "", "배", "", "700", ""]);
    v.dom.querySelector<HTMLButtonElement>('button[data-act="delcol"][data-i="0"]')!.click();
    settle(v);
    expect(values(v)).toEqual(["수량", "단가", "", "10", "500", "", "", "700", ""]);
  });
});

describe("where the focus goes when a change makes the table something else (FR-EDT-15)", () => {
  const click = (v: EditorView, sel: string) => v.dom.querySelector<HTMLButtonElement>(sel)!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  /** Types as the editor would at its cursor, or into the focused grid cell. */
  const typeOn = (v: EditorView, text: string) => {
    const a = document.activeElement;
    if (a instanceof HTMLTextAreaElement && v.dom.contains(a)) {
      a.value += text;
      a.dispatchEvent(new Event("input", { bubbles: true }));
      leave(a);
      return;
    }
    expect(v.hasFocus).toBe(true);
    const pos = v.state.selection.main.head;
    v.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent: "input.type" });
  };

  it("knows a table cut to one column without outer bars is no table", () => {
    expect(gridTableText(["a ", "--- ", "x "])).toBe(false);
    expect(gridTableText(["| a |", "| --- |", "| x |"])).toBe(true);
    expect(gridTableText(["a | b", "--- | ---", "x | y"])).toBe(true);
    expect(gridTableText(["| a | b |", "| --- | --- |"])).toBe(true);
  });

  it("a table without outer bars cut to one column: the cursor goes into the text, and typing goes there", () => {
    for (const [del, want] of [
      [1, "앞\n\na \n--- \nxNEXT \n\n뒤"],
      [0, "앞\n\n b\n ---\n yNEXT\n\n뒤"],
    ] as const) {
      const v = mount("앞\n\na | b\n--- | ---\nx | y\n\n뒤");
      field(v, 1, 0).focus();
      click(v, `button[data-act="delcol"][data-i="${del}"]`);
      settle(v);
      expect(findTables(v.state)).toHaveLength(0);
      expect(v.hasFocus).toBe(true);
      typeOn(v, "NEXT");
      expect(v.state.doc.toString()).toBe(want);
      view?.destroy();
      view = null;
    }
  });

  it("a table with outer bars cut to one column stays a grid, the focus in it", () => {
    for (const [del, want] of [
      [1, "앞\n\n| a |\n| --- |\n| xNEXT |\n\n뒤"],
      [0, "앞\n\n| b |\n| --- |\n| yNEXT |\n\n뒤"],
    ] as const) {
      const v = mount("앞\n\n| a | b |\n| --- | --- |\n| x | y |\n\n뒤");
      field(v, 1, 0).focus();
      click(v, `button[data-act="delcol"][data-i="${del}"]`);
      settle(v);
      expect(findTables(v.state)).toHaveLength(1);
      expect(document.activeElement).toBe(field(v, 1, 0));
      typeOn(v, "NEXT");
      expect(v.state.doc.toString()).toBe(want);
      view?.destroy();
      view = null;
    }
  });

  it("a one-column table given a column again: the focus stays in its cell", () => {
    const v = mount("앞\n\n| a |\n| --- |\n| x |\n\n뒤");
    field(v, 1, 0).focus();
    click(v, 'button[data-act="addcol"]');
    settle(v);
    expect(findTables(v.state)).toHaveLength(1);
    expect(document.activeElement).toBe(field(v, 1, 0));
    typeOn(v, "NEXT");
    expect(v.state.doc.toString()).toBe("앞\n\n| a |  |\n| --- | --- |\n| xNEXT |  |\n\n뒤");
  });

  it("deleting every row but the heading: the focus goes to the heading", () => {
    const v = mount("앞\n\n| a | b |\n| --- | --- |\n| x | y |\n| z | w |\n\n뒤");
    field(v, 2, 1).focus();
    click(v, 'button[data-act="delrow"][data-i="2"]');
    settle(v);
    expect(document.activeElement).toBe(field(v, 1, 1));
    click(v, 'button[data-act="delrow"][data-i="1"]');
    settle(v);
    expect(findTables(v.state)).toHaveLength(1);
    expect(document.activeElement).toBe(field(v, 0, 1));
    typeOn(v, "NEXT");
    expect(v.state.doc.toString()).toBe("앞\n\n| a | bNEXT |\n| --- | --- |\n\n뒤");
  });
});

describe("the column of the focused cell goes away (FR-EDT-15)", () => {
  const click = (v: EditorView, sel: string) => v.dom.querySelector<HTMLButtonElement>(sel)!.click();
  const three = "앞\n\n| a | b | c |\n| --- | --- | --- |\n| x | y | z |\n\n뒤";
  const two = "앞\n\n| a | b |\n| --- | --- |\n| x | y |\n\n뒤";

  it.each([
    [0, "앞\n\n| b | c |\n| --- | --- |\n| y | z |\n\n뒤"],
    [1, "앞\n\n| a | c |\n| --- | --- |\n| x | z |\n\n뒤"],
    [2, two],
  ])("column %i deleted with × while the last one has the focus", (c, left) => {
    const v = mount(three);
    field(v, 1, 2).focus();
    expect(redrawErrors(v, () => click(v, `button[data-act="delcol"][data-i="${c}"]`))).toEqual([]);
    expect(v.state.doc.toString()).toBe(left);
  });

  it("an added column undone", () => {
    const v = mount(two);
    click(v, 'button[data-act="addcol"]');
    field(v, 1, 2).focus();
    expect(redrawErrors(v, () => undo(v))).toEqual([]);
    expect(v.state.doc.toString()).toBe(two);
  });

  it("an outside edit", () => {
    const v = mount(three);
    field(v, 1, 2).focus();
    expect(redrawErrors(v, () => v.dispatch({ changes: { from: 0, to: three.length, insert: two } }))).toEqual([]);
    expect(v.state.doc.toString()).toBe(two);
  });
});
