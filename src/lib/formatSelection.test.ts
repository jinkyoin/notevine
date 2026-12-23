// @vitest-environment jsdom
// '선택 영역 서식 정리' 플러그인(plugins/format-selection, FR-EXT-02): 고른 줄만, 뜻을 바꾸지 않고 고친다.
import { describe, expect, it } from "vitest";
import code from "../../plugins/format-selection/main.js?raw";
import { aligns, splitRow } from "./mdTable";
import { runPlugin } from "./pluginRunner.testutil";

async function format(command: "align-table" | "unify-bullets", selection: string, note = selection) {
  const p = runPlugin(code, { "a.md": note }, { active: "a.md", selection });
  await p.commands[command]();
  return { out: p.state.inserted, toast: p.last(), p };
}

describe("format-selection plugin: tables", () => {
  it("lines columns up by width (한글 = 2), keeps alignment marks, and fills missing cells", async () => {
    const { out } = await format("align-table", "|이름|a|값|\n|:-|:-:|--:|\n|홍길동|x|1|\n|b|yy|\n");
    expect(out).toBe("| 이름   |  a  |  값 |\n| :----- | :-: | --: |\n| 홍길동 |  x  |   1 |\n| b      | yy  |     |\n");
  });

  it("changes no cell's text: escapes, extra cells, tables without outer bars", async () => {
    const src = "a \\| b | c\n--- | :-:\n`x` | [l](u) | 남는 칸\n\n글";
    const { out } = await format("align-table", src);
    const [a, b] = [src, out!].map((t) => t.split("\n").slice(0, 3).filter((_, i) => i !== 1).map((l) => splitRow(l).cells.map((c) => c.text)));
    expect(b).toEqual(a);
    expect(aligns(out!.split("\n")[1])).toEqual(aligns(src.split("\n")[1]));
    expect(out!.endsWith("\n\n글")).toBe(true);
    expect((await format("align-table", out!)).toast).toContain("이미");
  });

  it("works on quoted tables and several at once, leaving text between them", async () => {
    const { out } = await format("align-table", "> |a|b|\n> |-|-|\n> |1|2|\n\n글 | 글\n\n|c|\n|-|\n|가나|\n- 목록 | x");
    expect(out).toBe("> | a   | b   |\n> | --- | --- |\n> | 1   | 2   |\n\n글 | 글\n\n| c    |\n| ---- |\n| 가나 |\n- 목록 | x");
  });

  it("leaves tables whose link or code is cut by its bar, and tables in code", async () => {
    const cut = await format("align-table", "|a|b|\n|-|-|\n|[[노트|이름]]|\n");
    expect([cut.out, cut.toast.includes("그대로 두었습니다")]).toEqual([null, true]);
    const note = "```\n|a|b|\n|-|-|\n```";
    expect((await format("align-table", "|a|b|\n|-|-|", note)).out).toBeNull();
  });

  it("asks for whole lines, and for a selection at all", async () => {
    const cut = await format("align-table", "a|b|\n|-|-|", "|a|b|\n|-|-|");
    expect([cut.out, cut.toast]).toEqual([null, "줄의 처음부터 끝까지 선택해 주세요"]);
    expect((await format("align-table", "", "글")).toast).toContain("먼저 선택");
  });
});

describe("format-selection plugin: bullets", () => {
  it("writes * and + as -, keeping indentation, tasks, numbers and emphasis", async () => {
    const { out } = await format("unify-bullets", "* a\n  + b\n\t* [ ] c\n1. d\n   * e\n*강조* 글\n> * f\n- g");
    expect(out).toBe("- a\n  - b\n\t- [ ] c\n1. d\n   - e\n*강조* 글\n> - f\n- g");
  });

  it("leaves rules, code, math and properties, and what would become a heading or a rule", async () => {
    const note = "---\na:\n* b\n---\n* * *\n***\n```\n* 코드\n```\n$$\na\n+ b\n$$\n글\n*\n\n    * 들여쓴 코드\n\n* - -\n* 끝";
    const { out } = await format("unify-bullets", note);
    expect(out).toBe(note.replace(/\* 끝$/, "- 끝"));
  });

  it("knows a selection inside a code block, and one that starts after the indentation", async () => {
    expect((await format("unify-bullets", "* a", "```\n* a\n```")).out).toBeNull();
    expect((await format("unify-bullets", "* a\n  * b", "- x\n  * a\n  * b\n")).out).toBe("- a\n  - b");
    expect((await format("unify-bullets", "* a", "글\r\n* a\r\n")).out).toBe("- a");
  });

  it("changes nothing when it can't tell which place is selected, or the selection moved", async () => {
    const twice = await format("unify-bullets", "* a", "* a\n```\n* a\n```");
    expect([twice.out, twice.toast.includes("더 넓게")]).toEqual([null, true]);
    const p = runPlugin(code, { "a.md": "* a\n* b" }, { active: "a.md", selection: "* a" });
    p.state.onRead = () => (p.state.selection = "* b");
    await p.commands["unify-bullets"]();
    expect([p.state.inserted, p.last()]).toEqual([null, "그사이 선택이 바뀌어 고치지 않았습니다"]);
  });
});
