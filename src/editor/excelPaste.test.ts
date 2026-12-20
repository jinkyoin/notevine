// @vitest-environment jsdom
// FR-EDT-12: pasting a table copied from Excel, through real `paste` events on the editor.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { forceParsing } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { excelHtml, WEB_TABLE } from "../lib/excelPaste.fixtures";
import { attachments, type AttachEnv } from "./attachments";
import { excelPaste, type BigTableAnswer } from "./excelPaste";
import { frontmatterFold } from "./frontmatterFold";
import { sheetBlock } from "./sheetBlock";
import { switchGuard } from "./switchGuard";
import { useApp } from "../store";

const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const HTML = excelHtml("<tr><td>품목</td><td>수량</td></tr><tr><td>노트</td><td>3</td></tr><tr><td>펜</td><td>1,000</td></tr>");
const TEXT = "품목\t수량\r\n노트\t3\r\n펜\t1,000\r\n";
const PLAIN = TEXT.replace(/\r\n/g, "\n");
const SHEET = "```sheet\n품목 | 수량\n노트 | 3\n펜 | 1,000\n```";
const EXCEL = { "text/plain": TEXT, "text/html": HTML };
// jsdom cannot read a File back.
Blob.prototype.arrayBuffer ??= async () => new ArrayBuffer(3);
const PNG = () => new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });

let view: EditorView;
/** The question about a big table: what was asked, and the answer the test gives. */
let answer: (a: BigTableAnswer) => Promise<void>;
let allowed = true;
const ask = vi.fn((_rows: number, _cols: number) => new Promise<BigTableAnswer>((r) => (answer = async (a) => (r(a), void (await Promise.resolve())))));
const refused = vi.fn();
const save = vi.fn(async (name: string) => `첨부/${name}`);
/** An editor over `doc`; `⎮` is the cursor, two of them a selection. `grid: false`: no grid is drawn (thousands of inputs). */
function open(doc: string, { grid = true, extra = [] as Extension } = {}) {
  const a = doc.indexOf("⎮");
  const b = Math.max(a, doc.lastIndexOf("⎮") - 1);
  const env = { path: () => "a.md", folder: () => "첨부", save, resolve: async () => null, absPath: async () => "", error: () => {}, linkTo: () => null } as AttachEnv;
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: doc.replace(/⎮/g, ""),
      selection: { anchor: a, head: b },
      extensions: [history(), markdown({ base: markdownLanguage }), frontmatterFold, grid ? sheetBlock : [], excelPaste({ ask, allowed: () => allowed, refused }), attachments(env), extra],
    }),
  });
  forceParsing(view, view.state.doc.length);
}
function paste(data: Record<string, string>, files: File[] = [], target: Element = view.contentDOM) {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  const items = [
    ...Object.entries(data).map(([type]) => ({ kind: "string", type, getAsFile: () => null })),
    ...files.map((f) => ({ kind: "file", type: f.type, getAsFile: () => f })),
  ];
  Object.defineProperty(e, "clipboardData", { value: { items, files, types: Object.keys(data), getData: (t: string) => data[t] ?? "" } });
  target.dispatchEvent(e);
  forceParsing(view, view.state.doc.length);
  return e;
}
const text = () => view.state.doc.toString();
/** The text with the cursor shown. */
const shown = () => `${text().slice(0, view.state.selection.main.head)}⎮${text().slice(view.state.selection.main.head)}`;
const gridValues = () => [...view.dom.querySelectorAll<HTMLTextAreaElement>("textarea.cm-sheet-cell")].map((i) => i.value);

afterEach(() => {
  view.destroy();
  document.body.replaceChildren();
  allowed = true;
  vi.clearAllMocks();
});

describe("pasting an Excel table", () => {
  it("puts in a sheet block shown as a grid with its total", () => {
    open("⎮");
    expect(paste(EXCEL).defaultPrevented).toBe(true);
    expect(shown()).toBe(`${SHEET}\n⎮`);
    expect(gridValues()).toEqual(["품목", "수량", "노트", "3", "펜", "1,000"]);
    expect([...view.dom.querySelectorAll(".cm-sheet-head textarea")].map((i) => (i as HTMLTextAreaElement).value)).toEqual(["품목", "수량"]);
    expect(view.dom.querySelector(".cm-sheet-total")?.textContent).toBe("합계1,003");
  });

  const places: [what: string, before: string, after: string][] = [
    ["on an empty line between paragraphs", "앞\n\n⎮\n\n뒤", `앞\n\n${SHEET}\n⎮\n뒤`],
    ["on an empty line right between two lines", "앞\n⎮\n뒤", `앞\n\n${SHEET}\n⎮\n뒤`],
    ["in the middle of a line", "앞 글⎮뒤 글", `앞 글\n\n${SHEET}\n\n⎮뒤 글`],
    ["at the start of a line", "앞\n⎮뒤", `앞\n\n${SHEET}\n\n⎮뒤`],
    ["at the end of the note", "앞⎮", `앞\n\n${SHEET}\n⎮`],
    ["in a list item", "- 하나⎮\n- 둘", `- 하나\n\n${SHEET}\n⎮\n- 둘`],
    ["in a quote", "> 인용⎮", `> 인용\n\n${SHEET}\n⎮`],
    ["over selected text", "앞 ⎮고른\n글⎮ 뒤", `앞 \n\n${SHEET}\n\n⎮ 뒤`],
    ["right after the properties", "---\na: 1\n---\n⎮", `---\na: 1\n---\n\n${SHEET}\n⎮`],
    ["right after a code block", "```\n코드\n```\n⎮", `\`\`\`\n코드\n\`\`\`\n\n${SHEET}\n⎮`],
    ["after an open HTML block", "<div>\n⎮", `<div>\n\n${SHEET}\n⎮`],
  ];
  for (const [what, before, after] of places)
    it(`goes on lines of its own ${what}, and one undo takes it back`, () => {
      open(before);
      const original = text();
      const { anchor, head } = view.state.selection.main;
      paste(EXCEL);
      expect(shown()).toBe(after);
      expect(gridValues()).toHaveLength(6);
      undo(view);
      expect(text()).toBe(original);
      expect(view.state.selection.main).toMatchObject({ anchor, head });
    });

  it("is undone apart from the typing just before it", () => {
    open("⎮");
    view.dispatch({ changes: { from: 0, insert: "글" }, selection: { anchor: 1 }, userEvent: "input.type" });
    paste(EXCEL);
    expect(text()).toContain(SHEET);
    undo(view);
    expect(text()).toBe("글");
  });

  it("becomes a sheet also when Excel adds a picture of the cells", () => {
    open("⎮");
    paste(EXCEL, [PNG()]);
    expect(text()).toBe(`${SHEET}\n`);
    expect(save).not.toHaveBeenCalled();
  });

  it("puts only text from the clipboard's HTML on the page, and runs no handler in it", () => {
    open("⎮");
    paste({ "text/plain": "x", "text/html": excelHtml(`<tr><td><img src="x" onerror="window.hacked = 1">가</td><td>&lt;img src=x&gt;</td></tr>`) });
    expect(text()).toBe("```sheet\n가 | <img src=x>\n```\n");
    expect(document.querySelector("img")).toBeNull();
    expect("hacked" in window).toBe(false);
  });
});

describe("what is pasted as before", () => {
  const same: [what: string, data: Record<string, string>, result: string][] = [
    ["Ctrl+Shift+V (only text/plain arrives)", { "text/plain": TEXT }, PLAIN],
    ["one Excel cell", { "text/plain": "하나", "text/html": excelHtml("<tr><td>하나</td></tr>") }, "하나"],
    ["a web page's table", { "text/plain": "가\t나\n1\t2", "text/html": WEB_TABLE }, "가\t나\n1\t2"],
    ["code with tabs", { "text/plain": "if x:\n\treturn 1" }, "if x:\n\treturn 1"],
  ];
  for (const [what, data, result] of same)
    it(what, () => {
      open("⎮");
      paste(data);
      expect(text()).toBe(result);
    });

  const inside: [what: string, doc: string][] = [
    ["a code block", "```js\n앞⎮뒤\n```\n"],
    ["a code block's first line", "```js⎮\n코드\n```\n"],
    ["a code block without an end", "```\n코드\n⎮"],
    ["an indented code block", "글\n\n    코드⎮"],
    ["a code block in a list", "- 하나\n  ```\n  코드⎮\n  ```\n"],
    ["a sheet's raw text", "```sheet\n가 | ⎮나\n```\n"],
    ["the properties", "---\na: 1⎮\n---\n본문"],
    ["the properties' last line", "---\na: 1\n---⎮\n본문"],
    ["a comment", "<!-- 앞\n\n⎮\n\n뒤 -->"],
    ["a selection that ends in a code block", "앞⎮글\n\n```\n코드⎮\n뒤\n```\n"],
  ];
  for (const [what, doc] of inside)
    it(`in ${what}`, () => {
      open(doc);
      paste(EXCEL);
      const i = doc.indexOf("⎮");
      expect(text()).toBe(doc.slice(0, i) + PLAIN + doc.slice(doc.lastIndexOf("⎮") + 1));
    });

  // The properties reach as far as splitFrontmatter says, however long they are.
  const LONG = `large: ${"x".repeat(66_000)}`;
  // Cut at 65,536 characters, this line would look like the closing ---.
  const CUT = `---\nlarge: ${"x".repeat(65_536 - 4 - 7 - 1 - 3)}\n---`;
  const long: [what: string, before: string, after: string, sheet: boolean][] = [
    ["inside long properties", `---\n${LONG}\nfield: `, "\n---\n본문", false],
    ["inside long properties closed by ...", `---\n${LONG}\nfield: `, "\n...\n본문", false],
    ["on the last line of long properties", `---\n${LONG}\n---`, "\n본문", false],
    ["below long properties", `---\n${LONG}\n---\n\n`, "\n\n본문", true],
    ["inside properties with a line that starts with --- at the 65,536th character", `${CUT}더: 1\nfield: `, "\n---\n본문", false],
    ["in a long note whose first --- is never closed", `---\n\n${LONG}\n\n`, "\n\n본문", true],
    ["in a note that starts with a rule and has no other", "---\n\n", "\n\n본문", true],
    ["between two rules at the top, which the app reads as properties", "---\n\n", "\n\n---\n본문", false],
    ["below two rules at the top", "---\n\n글\n\n---\n\n", "", true],
  ];
  for (const [what, before, after, sheet] of long)
    it(`${what}: ${sheet ? "still a sheet" : "plain text"}`, () => {
      open(`${before}⎮${after}`);
      paste(EXCEL);
      if (sheet) {
        expect(text().includes(`\n\n${SHEET}\n`)).toBe(true);
        expect(gridValues()).toHaveLength(6);
      } else expect(text() === before + PLAIN + after).toBe(true); // not toBe(text): 66 KB in the message
    });

  it("in a cell of a sheet: left to the cell's own input", () => {
    open("```sheet\n가 | 나\n1 | 2\n```\n\n⎮");
    const before = text();
    const input = view.dom.querySelector<HTMLTextAreaElement>("textarea.cm-sheet-cell")!;
    expect(input).not.toBeNull();
    expect(paste(EXCEL, [], input).defaultPrevented).toBe(false);
    expect(text()).toBe(before);
  });

  it("a picture alone is attached", async () => {
    open("앞⎮");
    expect(paste({}, [PNG()]).defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(text()).toMatch(/^앞\n!\[\[첨부\/이미지 .*\.png\]\]$/));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("a picture copied from Excel without cells is attached", async () => {
    open("⎮");
    paste({ "text/html": `<html><head><meta name=ProgId content=Excel.Sheet></head><body><img src="a.png"></body></html>` }, [PNG()]);
    await vi.waitFor(() => expect(text()).toMatch(/^!\[\[첨부/));
  });

  it("nothing is put in while the editor refuses changes", () => {
    open("글⎮");
    view.setState(EditorState.create({ doc: "글", extensions: [markdown({ base: markdownLanguage }), excelPaste({ ask, allowed: () => true, refused }), EditorState.readOnly.of(true)] }));
    paste(EXCEL);
    expect(text()).toBe("글");
  });
});

describe("a table of more than 5,000 cells", () => {
  const row = (cells: string[]) => `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
  /** `rows` x `cols` as Excel would copy it: HTML, and text with a line break after every row. */
  const table = (rows: number, cols: number, last?: string[]) => {
    const cells = Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => `${r}-${c}`));
    if (last) cells.push(last);
    return { "text/html": excelHtml(cells.map(row).join("")), "text/plain": cells.map((c) => c.join("\t") + "\r\n").join("") };
  };
  const BIG = table(1001, 5); // 5,005 cells
  const plainOf = (t: Record<string, string>) => t["text/plain"].replace(/\r\n/g, "\n");
  const openBig = (doc: string, extra: Extension = []) => open(doc, { grid: false, extra });
  // Compared with ===: a failed toBe would print the whole table.
  const is = (expected: string) => expect(text() === expected).toBe(true);

  it("is not asked about up to 5,000 cells", () => {
    openBig("⎮");
    paste(table(1000, 5));
    expect(ask).not.toHaveBeenCalled();
    expect(text().startsWith("```sheet\n0-0 | 0-1 |")).toBe(true);
  });

  it("is asked about from 5,001 cells, before anything changes", () => {
    openBig("앞⎮");
    expect(paste(table(1667, 3)).defaultPrevented).toBe(true);
    expect(ask.mock.calls).toEqual([[1667, 3]]);
    is("앞");
  });

  it("is counted as rows by the longest row, without the empty rows at the end", () => {
    openBig("⎮");
    paste(table(1000, 5, ["", ""]));
    expect(ask).not.toHaveBeenCalled();
    paste(table(1250, 3, ["가", "나", "다", "라"]));
    expect(ask.mock.calls).toEqual([[1251, 4]]);
  });

  it("becomes a sheet when asked to, and one undo takes it back", async () => {
    openBig("앞 ⎮고른 글⎮ 뒤");
    paste(BIG);
    await answer("sheet");
    expect(text().startsWith("앞 \n\n```sheet\n0-0 | 0-1 |")).toBe(true);
    expect(text().endsWith("| 1000-4\n```\n\n 뒤")).toBe(true);
    undo(view);
    is("앞 고른 글 뒤");
    expect(view.state.selection.main).toMatchObject({ from: 2, to: 6 });
    expect(refused).not.toHaveBeenCalled();
  });

  // The default paste is the same text without HTML, which excelPaste leaves alone.
  const texts: [what: string, plain: string][] = [
    ["Excel's text, with a line break at the end", BIG["text/plain"]],
    ["mixed line breaks and quoted cells", 'a\tb\r\n"줄\n둘"\tc\rd\r\n\r\n'],
    ["one line", "a\tb"],
    ["no text at all", ""],
  ];
  for (const [what, plain] of texts)
    for (const doc of ["⎮", "앞⎮뒤", "첫 줄\n앞 ⎮고른\n글⎮ 뒤\n끝", "- 하나⎮\n- 둘"])
      it(`becomes just what the normal paste gives: ${what}, in ${JSON.stringify(doc)}`, async () => {
        const normalEvents: string[] = [];
        const watch = (to: string[]) => EditorView.updateListener.of((u) => u.transactions.forEach((t) => t.docChanged && to.push(`${t.isUserEvent("input.paste")} ${t.scrollIntoView}`)));
        openBig(doc, watch(normalEvents));
        paste({ "text/plain": plain });
        const normal = { text: text(), selection: view.state.selection.toJSON() };
        view.destroy();

        const events: string[] = [];
        openBig(doc, watch(events));
        const before = text();
        const selection = view.state.selection.toJSON();
        paste({ ...BIG, "text/plain": plain });
        is(before);
        await answer("text");
        is(normal.text);
        expect(view.state.selection.toJSON()).toEqual(normal.selection);
        expect(events).toEqual(normalEvents);
        if (plain || doc.lastIndexOf("⎮") !== doc.indexOf("⎮")) undo(view);
        is(before);
        expect(view.state.selection.toJSON()).toEqual(selection);
      });

  it("is read from the clipboard before the question: it is empty once the paste event is over", async () => {
    openBig("⎮");
    const data: Record<string, string> = { ...BIG };
    paste(data);
    for (const k of Object.keys(data)) delete data[k];
    await answer("text");
    is(plainOf(BIG));
  });

  it("is not put in when the question is closed", async () => {
    openBig("앞⎮뒤");
    paste(BIG);
    await answer(null);
    is("앞뒤");
    expect(undo(view)).toBe(false);
    expect(refused).not.toHaveBeenCalled();
  });

  const changes: [what: string, change: () => void, after: string][] = [
    ["the text changed", () => view.dispatch({ changes: { from: 0, insert: "새 " } }), "새 앞뒤"],
    ["text of the same length replaced it", () => view.dispatch({ changes: { from: 0, to: 2, insert: "딴글" }, selection: { anchor: 1 } }), "딴글"],
    ["the cursor moved", () => view.dispatch({ selection: { anchor: 0 } }), "앞뒤"],
    ["text got selected", () => view.dispatch({ selection: { anchor: 1, head: 2 } }), "앞뒤"],
    ["the editor closed", () => view.destroy(), "앞뒤"],
    ["the editor's note is no longer the one shown", () => (allowed = false), "앞뒤"],
    ["the editor became read-only", () => view.setState(EditorState.create({ doc: "앞뒤", selection: { anchor: 1 }, extensions: EditorState.readOnly.of(true) })), "앞뒤"],
  ];
  for (const choice of ["sheet", "text"] as const)
    for (const [what, change, after] of changes)
      it(`is not put in as ${choice} when ${what} meanwhile, and says so`, async () => {
        openBig("앞⎮뒤");
        paste(BIG);
        change();
        await answer(choice);
        is(after);
        expect(refused).toHaveBeenCalledTimes(1);
      });

  for (const choice of ["sheet", "text"] as const)
    it(`is not put in as ${choice} while the editor takes no changes (switchGuard), and says so`, async () => {
      openBig("앞⎮뒤", switchGuard);
      paste(BIG);
      useApp.setState({ switchLocked: true });
      await answer(choice);
      useApp.setState({ switchLocked: false });
      is("앞뒤");
      expect(refused).toHaveBeenCalledTimes(1);
    });

  it("is not asked about while the editor takes no changes", () => {
    openBig("앞⎮뒤", switchGuard);
    useApp.setState({ switchLocked: true });
    paste(BIG);
    useApp.setState({ switchLocked: false });
    expect(ask).not.toHaveBeenCalled();
    is("앞뒤");
  });

  for (const [what, before, after] of [
    ["a code block", "```\n", "\n```\n"],
    ["a sheet's raw text", "```sheet\n가 | ", "나\n```\n"],
    ["the properties", "---\na: ", "\n---\n본문"],
    ["a comment", "<!--\n\n", "\n\n-->"],
  ])
    it(`is pasted as text in ${what} without a question`, () => {
      openBig(`${before}⎮${after}`);
      paste(BIG);
      expect(ask).not.toHaveBeenCalled();
      is(before + plainOf(BIG) + after);
    });
});
