// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { findQueryBlocks, insertQueryBlock, queryEdit } from "./queryBlock";
import { QUERY_STARTER } from "../lib/queryBlock";

function stateOf(doc: string) {
  const state = EditorState.create({ doc, extensions: markdown({ base: markdownLanguage }) });
  expect(ensureSyntaxTree(state, doc.length, 5000)).not.toBeNull();
  return state.update({}).state;
}

const F = "```";

describe("findQueryBlocks", () => {
  it("finds top-level query blocks, also empty ones, and nothing else", () => {
    const doc = `앞\n\n${F}query\nwhere: #a\n${F}\n\n${F}query\n${F}\n\n- ${F}query\n  x\n  ${F}\n\n${F}sheet\na | b\n${F}\n\n${F}query`;
    const state = stateOf(doc);
    const blocks = findQueryBlocks(state);
    expect(blocks.map((b) => state.sliceDoc(b.bodyFrom, b.bodyTo))).toEqual(["where: #a", ""]);
    expect(state.sliceDoc(blocks[0].from, blocks[0].to)).toBe(`${F}query\nwhere: #a\n${F}`);
  });
});

describe("queryEdit", () => {
  it("replaces only the body, and gives an empty block its own line", () => {
    const doc = `앞\n${F}query\nwhere: #a\nshow: title\n${F}\n뒤`;
    const state = stateOf(doc);
    const [b] = findQueryBlocks(state);
    expect(queryEdit(state, b, "where: #a\nshow: title")).toBeNull();
    const next = state.update(queryEdit(state, b, "where: #b")!).state;
    expect(next.doc.toString()).toBe(`앞\n${F}query\nwhere: #b\n${F}\n뒤`);

    const empty = stateOf(`${F}query\n${F}\n`);
    const [e] = findQueryBlocks(empty);
    expect(empty.update(queryEdit(empty, e, "limit: 5")!).state.doc.toString()).toBe(`${F}query\nlimit: 5\n${F}\n`);
  });
});

describe("insertQueryBlock", () => {
  it("puts the starter block on its own lines and the cursor below it", () => {
    const at = stateOf("첫 줄");
    const state = at.update({ selection: { anchor: at.doc.length } }).state;
    const next = state.update(insertQueryBlock(state)).state;
    expect(next.doc.toString()).toBe(`첫 줄\n\n${QUERY_STARTER}\n`);
    const [b] = findQueryBlocks(stateOf(next.doc.toString()));
    expect(next.selection.main.head).toBe(b.to + 1);
  });
});
