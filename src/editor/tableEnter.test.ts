import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { inTableRow, tableBreak } from "./tableEnter";

function stateAt(doc: string, at: string, offset = 0) {
  const anchor = doc.indexOf(at) + offset;
  const state = EditorState.create({ doc, selection: { anchor }, extensions: markdown({ base: markdownLanguage }) });
  expect(ensureSyntaxTree(state, doc.length, 5000)).not.toBeNull();
  return state.update({}).state;
}

const run = (state: EditorState) => {
  const spec = tableBreak(state);
  return spec ? state.update(spec).state.doc.toString() : null;
};

describe("Shift+Enter in a table's source (FR-EDT-15)", () => {
  const table = "| 가나 | b |\n| --- | --- |\n| 다라 | d |\n";

  it("puts <br> inside a cell of the heading or a row", () => {
    expect(run(stateAt(table, "가나", 1))).toBe("| 가<br>나 | b |\n| --- | --- |\n| 다라 | d |\n");
    expect(run(stateAt(table, "다라", 1))).toBe("| 가나 | b |\n| --- | --- |\n| 다<br>라 | d |\n");
  });

  it("does so in tables in quotes and lists", () => {
    expect(run(stateAt("> | 가나 | b |\n> | --- | --- |\n", "가나", 1))).toBe("> | 가<br>나 | b |\n> | --- | --- |\n");
    expect(run(stateAt("- x\n\n  | 가나 | b |\n  | --- | --- |\n", "가나", 1))).toBe("- x\n\n  | 가<br>나 | b |\n  | --- | --- |\n");
  });

  it("leaves the delimiter row, the ends of a row and other text to the usual Enter", () => {
    expect(tableBreak(stateAt(table, "---", 1))).toBeNull();
    expect(tableBreak(stateAt(table, "| 가나"))).toBeNull(); // the line's start
    expect(tableBreak(stateAt(table, "b |", 3))).toBeNull(); // the line's end
    expect(tableBreak(stateAt("글 | 아님\n", "아님"))).toBeNull();
    expect(inTableRow(stateAt("그냥 글\n", "글"), 3)).toBe(false);
  });

  it("replaces a selection within the row, not one across rows", () => {
    const s = stateAt(table, "가나");
    const sel = s.update({ selection: { anchor: s.selection.main.from, head: s.selection.main.from + 2 } }).state;
    expect(run(sel)).toBe("| <br> | b |\n| --- | --- |\n| 다라 | d |\n");
    const across = s.update({ selection: { anchor: s.selection.main.from, head: table.indexOf("다라") } }).state;
    expect(tableBreak(across)).toBeNull();
  });

  it("never turns an escaped bar into one that ends a cell", () => {
    const t = "| a\\|b | c |\n| --- | --- |\n";
    // Between the backslash and its bar: the <br> goes before the backslash.
    expect(run(stateAt(t, "|b |"))).toBe("| a<br>\\|b | c |\n| --- | --- |\n");
    // A selection taking the backslash away would free the bar: nothing is put in.
    const s0 = stateAt(t, "\\|b");
    const sel = s0.update({ selection: { anchor: s0.selection.main.from, head: s0.selection.main.from + 1 } }).state;
    expect(run(sel)).toBe(t);
    // Two backslashes: the bar after them ends the cell, and a <br> after them is plain.
    const two = "| a\\\\ b | c |\n| --- | --- |\n";
    expect(run(stateAt(two, " b |"))).toBe("| a\\\\<br> b | c |\n| --- | --- |\n");
  });
});
