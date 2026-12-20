// @vitest-environment jsdom
// SCR-31 목차 패널·SCR-04 제목 접기 계산 (FR-EDT-13·14).
import { describe, expect, it } from "vitest";
import { allSections, currentItem, headingLevel, matchHeadings, outlineItems, outlineLabel, pairByLine, sameOutline, sectionEnd } from "./outline";
import { fenceCloses, fenceOpen } from "./fence";
import { findBlockLine, findHeadingLine } from "./headings";
import { renderedHeadings } from "./renderNote";
import { safeHtml } from "./safeHtml";

const NOTE = [
  "---", // 1
  "title: x",
  "# 속성 안 주석",
  "---",
  "# 제안서", // 5
  "본문",
  "## 1. 사업 개요",
  "```",
  "## 코드 안",
  "```", // 10
  "### 1.1 범위 ^abc123",
  "> # 인용 안",
  "## 2. [[추진 전략|전략]] **핵심**",
  "#태그는 제목 아님",
  "끝", // 15
].join("\n");

describe("outlineItems", () => {
  it("lists ATX headings with level and depth, skipping frontmatter, code and quotes", () => {
    const items = outlineItems(NOTE);
    expect(items.map((i) => [i.line, i.level, i.depth, i.label])).toEqual([
      [5, 1, 0, "제안서"],
      [7, 2, 1, "1. 사업 개요"],
      [11, 3, 2, "1.1 범위"],
      [13, 2, 1, "2. 전략 핵심"],
    ]);
  });

  it("indents by the headings above, not by the # count", () => {
    const items = outlineItems("## 둘\n#### 넷\n### 셋\n# 하나\n### 셋");
    expect(items.map((i) => i.depth)).toEqual([0, 1, 1, 0, 1]);
  });

  it("handles CRLF and an empty heading", () => {
    const items = outlineItems("# 가\r\n본문\r\n## \r\n");
    expect(items.map((i) => [i.line, i.label])).toEqual([
      [1, "가"],
      [3, "##"],
    ]);
  });

  it("is empty for a note without headings", () => {
    expect(outlineItems("그냥 글\n#태그")).toEqual([]);
  });
});

describe("outlineLabel", () => {
  it("drops markdown marks the reader doesn't see", () => {
    expect(outlineLabel("[[노트]] 와 [[노트#절|별칭]] 와 [[#절]]")).toBe("노트 와 별칭 와 절");
    expect(outlineLabel("**굵게** *기울임* ==형광== ~~취소~~ `코드`")).toBe("굵게 기울임 형광 취소 코드");
    expect(outlineLabel("[웹](https://a.b) <span style=\"color: red\">빨강</span>")).toBe("웹 빨강");
    expect(outlineLabel("블록 ^x1")).toBe("블록");
    expect(outlineLabel("snake_case_name 과 _기울임_ 과 __굵게__")).toBe("snake_case_name 과 기울임 과 굵게");
  });
});

describe("sameOutline", () => {
  it("ignores body edits, notices heading edits", () => {
    const a = outlineItems("# 가\n본문\n## 나");
    expect(sameOutline(a, outlineItems("# 가\n본문 고침\n## 나"))).toBe(true);
    expect(sameOutline(a, outlineItems("# 가\n본문\n\n## 나"))).toBe(false);
    expect(sameOutline(a, outlineItems("# 가\n본문\n## 나나"))).toBe(false);
  });
});

describe("currentItem", () => {
  const items = [{ line: 3 }, { line: 10 }, { line: 20 }];
  it("finds the last heading at or above the line", () => {
    expect(currentItem(items, 1)).toBe(-1);
    expect(currentItem(items, 3)).toBe(0);
    expect(currentItem(items, 19)).toBe(1);
    expect(currentItem(items, 999)).toBe(2);
    expect(currentItem([], 5)).toBe(-1);
  });
});

describe("headingLevel", () => {
  it("matches the headings.ts rule", () => {
    expect(headingLevel("# 가")).toBe(1);
    expect(headingLevel("   ###### 가")).toBe(6);
    expect(headingLevel("####### 가")).toBe(0);
    expect(headingLevel("#가")).toBe(0);
    expect(headingLevel("    # 들여쓴 코드")).toBe(0);
  });
});

describe("sectionEnd", () => {
  const lines = NOTE.split("\n");
  const at = (n: number) => lines[n - 1];
  it("runs to the line before the next heading of the same or higher level", () => {
    expect(sectionEnd(at, lines.length, 7, 2)).toBe(12); // ## 1 → before ## 2 (code fence ## skipped)
    expect(sectionEnd(at, lines.length, 11, 3)).toBe(12);
    expect(sectionEnd(at, lines.length, 5, 1)).toBe(15); // # runs to the end
  });
  it("ignores a # line in an unclosed fence", () => {
    const l = ["# 가", "```", "# 안", "## 안"];
    expect(sectionEnd((n) => l[n - 1], l.length, 1, 1)).toBe(4);
  });
});

describe("allSections", () => {
  it("gives every section with something under it, nested ones too", () => {
    const l = ["# 가", "a", "## 나", "b", "## 다", "# 라", "```", "# 코드", "```"];
    expect(allSections(l)).toEqual([
      { line: 1, level: 1, end: 5 },
      { line: 3, level: 2, end: 4 },
      { line: 6, level: 1, end: 9 },
    ]);
  });
  it("starts below the properties", () => {
    expect(allSections(NOTE.split("\n"), 5).map((s) => s.line)).toEqual([5, 7, 11, 13]);
  });
});

describe("matchHeadings", () => {
  it("pairs items with read-view headings, skipping setext ones", () => {
    const items = [
      { level: 1, label: "가" },
      { level: 2, label: "나" },
      { level: 2, label: "다" },
    ];
    const els = [
      { level: 1, text: "가" },
      { level: 2, text: "밑줄 제목" }, // 밑줄 제목\n---
      { level: 2, text: "나" },
      { level: 2, text: "다" },
    ];
    expect(matchHeadings(items, els)).toEqual([0, 2, 3]);
  });
  it("falls back to the next heading of that level when the text differs", () => {
    expect(matchHeadings([{ level: 2, label: "링크 제목" }], [{ level: 2, text: "링크  제목 " }])).toEqual([0]);
    expect(matchHeadings([{ level: 2, label: "가" }], [{ level: 2, text: "다르게 보임" }])).toEqual([0]);
    expect(matchHeadings([{ level: 3, label: "가" }], [{ level: 2, text: "가" }])).toEqual([-1]);
  });
});

// Review fix 2: a fence closes only on the same character, at least as long, with only spaces after.
describe("code fences inside longer fences", () => {
  const LONG = ["# Outer", "body", "````md", "```", "# fake in code", "code body", "````", "# Real", "real body"].join("\n");
  const lines = LONG.split("\n");

  it("leave the # inside out of the outline, fold all and a single fold", () => {
    expect(outlineItems(LONG).map((i) => i.label)).toEqual(["Outer", "Real"]);
    expect(allSections(lines).map((s) => [s.line, s.end])).toEqual([[1, 7], [8, 9]]);
    expect(sectionEnd((n) => lines[n - 1], lines.length, 1, 1)).toBe(7);
    expect(findHeadingLine(LONG, "fake in code")).toBeNull();
    expect(findHeadingLine(LONG, "Real")).toBe(8);
  });

  it("are closed only by the CommonMark rule", () => {
    const four = fenceOpen("````md")!;
    expect(four).toEqual({ ch: "`", len: 4 });
    expect(fenceCloses(four, "```")).toBe(false); // shorter
    expect(fenceCloses(four, "~~~~")).toBe(false); // another character
    expect(fenceCloses(four, "````js")).toBe(false); // something after it
    expect(fenceCloses(four, "````` \t")).toBe(true); // longer, spaces after
    expect(fenceCloses(four, "   ````")).toBe(true);
    expect(fenceOpen("``` a`b")).toBeNull(); // a backtick in the info: not a fence
    expect(fenceOpen("~~~ a`b")).toEqual({ ch: "~", len: 3 });
    // A line that only looks like a close keeps the code open.
    const t = ["## A", "~~~~", "~~~ not yet", "## in code", "~~~~", "## B", "x"];
    expect(outlineItems(t.join("\n")).map((i) => i.label)).toEqual(["A", "B"]);
    expect(allSections(t).map((s) => [s.line, s.end])).toEqual([[1, 5], [6, 7]]);
  });
});

// Review fix 4 (and fix 2 of the second review): the read view's heading is found by the line it is written on.
describe("read view headings by line", () => {
  const DUP = ["Same title", "---", "", "본문", "", "## Same title", "", "끝", "", "다른 제목", "===", "", "# 셋째"].join("\n");
  const drawn = (text: string) => {
    const box = document.createElement("div");
    box.innerHTML = safeHtml(text);
    return [...box.querySelectorAll<HTMLElement>(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6")].map((e) => ({ level: Number(e.tagName[1]), text: e.textContent ?? "" }));
  };
  const pairs = (text: string, els = drawn(text)) =>
    pairByLine(
      outlineItems(text),
      renderedHeadings(text),
      els.map((e) => e.level),
      els.map((e) => e.text),
    );

  it("knows each drawn heading's line and whether it is a # heading", () => {
    expect(renderedHeadings(DUP).map(({ line, level, atx }) => [line, level, atx])).toEqual([
      [1, 2, false],
      [6, 2, true],
      [10, 1, false],
      [13, 1, true],
    ]);
    // Properties (taken off before drawing) and CRLF still count as lines.
    expect(renderedHeadings("---\r\na: 1\r\n---\r\n\r\n## 둘\r\n본문\r\n# 셋\r\n").map(({ line, level, atx }) => [line, level, atx])).toEqual([
      [5, 2, true],
      [7, 1, true],
    ]);
    // An HTML block's headings are drawn too: listed, but never as # headings.
    expect(renderedHeadings("# A\n\n<h3>HTML</h3>\n\n<div><h2>안</h2></div>\n\n## B")).toEqual([
      { line: 1, level: 1, atx: true, text: "A" },
      { line: 3, level: 3, atx: false, text: "HTML" },
      { line: 7, level: 2, atx: true, text: "B" },
    ]);
  });

  it("goes to the # heading, not a same-text underlined one before it", () => {
    const items = outlineItems(DUP);
    expect(items.map((i) => [i.line, i.label])).toEqual([[6, "Same title"], [13, "셋째"]]);
    expect(pairs(DUP)).toEqual([1, 3]);
    // Text alone would have picked the underlined one.
    expect(matchHeadings(items, drawn(DUP))[0]).toBe(0);
  });

  it("still does with an HTML heading in the note (the second review's smallest case)", () => {
    const text = "Same\n---\n\n## Same\nbody\n\n<h3>HTML</h3>\n";
    expect(drawn(text).map((e) => e.text)).toEqual(["Same", "Same", "HTML"]);
    expect(pairs(text)).toEqual([1]);
    // HTML in front of both, and a heading of its own level.
    const t2 = "<h2>Same</h2>\n\nSame\n---\n\n## Same\nbody\n";
    expect(drawn(t2).map((e) => e.text)).toEqual(["Same", "Same", "Same"]);
    expect(pairs(t2)).toEqual([2]);
  });

  it("when the view has headings it does not know of, keeps to the order and never takes an earlier look-alike", () => {
    const text = "Same\n---\n\n## Same\nbody\n";
    // An unknown h2 "Same" drawn in front, and one between: the # heading is still the second known one.
    expect(pairs(text, [{ level: 2, text: "Same" }, { level: 2, text: "Same" }, { level: 2, text: "Same" }])).toEqual([1]);
    expect(pairs(text, [{ level: 2, text: "Same" }, { level: 3, text: "x" }, { level: 2, text: "Same" }])).toEqual([2]);
    // Not drawn (yet): no element rather than a wrong one.
    expect(pairs(text, [{ level: 2, text: "Same" }])).toEqual([-1]);
    expect(pairs(text, [])).toEqual([-1]);
  });
});

// Second review fix 1: a fence in a list item or a quote ends with it.
describe("code fences in a list item or a quote", () => {
  const check = (text: string, outline: string[], sections: number[][]) => {
    const lines = text.split("\n");
    expect(outlineItems(text).map((i) => i.label)).toEqual(outline);
    expect(allSections(lines).map((s) => [s.line, s.end])).toEqual(sections);
    expect(sectionEnd((n) => lines[n - 1], lines.length, sections[0][0], 1)).toBe(sections[0][1]);
  };

  it("ends where the list item ends (the second review's case)", () => {
    const text = "# Outer\n- item\n  ````md\n  ```\n\n# Real\nbody ^ok";
    check(text, ["Outer", "Real"], [[1, 5], [6, 7]]);
    expect(findHeadingLine(text, "Real")).toBe(6);
    expect(findBlockLine(text, "ok")).toBe(7);
  });

  it("ends with the item when the fence is the item's own text, and goes on through blank lines inside it", () => {
    check("# Outer\n- ````md\n  ```\n\n# Real\nbody", ["Outer", "Real"], [[1, 4], [5, 6]]);
    // Blank lines and lines as far in as the item stay code; the close inside the item ends it.
    check("# Outer\n- item\n  ```\n\n  # in code\n  ```\n# Real\nx", ["Outer", "Real"], [[1, 6], [7, 8]]);
    // A new item ends the one before it, and its code.
    check("# Outer\n- a\n  ```\n- b\n# Real\nx", ["Outer", "Real"], [[1, 4], [5, 6]]);
  });

  it("keeps a fence at the top level open on lines further left (no list around it)", () => {
    check("# Outer\n  ```\n# in code\n  ```\n# Real\nx", ["Outer", "Real"], [[1, 4], [5, 6]]);
    // A list item that ended before the fence does not end the fence.
    check("- a\n\n# Outer\n  ```\n# in code\n```\n# Real\nx", ["Outer", "Real"], [[3, 6], [7, 8]]);
  });

  it("ends where the quote ends", () => {
    const text = "# Outer\n> ````md\n> ```\n\n# Real\nbody ^ok";
    check(text, ["Outer", "Real"], [[1, 4], [5, 6]]);
    expect(findBlockLine(text, "ok")).toBe(6);
    // Code in a quote: its lines are not text (no block link there), the quote's other lines are.
    const t2 = "# A\n> ```\n> code ^in\n> ```\n> text ^out\n```\n# in code\n```\n# B\nx";
    check(t2, ["A", "B"], [[1, 8], [9, 10]]);
    expect(findBlockLine(t2, "in")).toBeNull();
    expect(findBlockLine(t2, "out")).toBe(5);
  });

  it("keeps the long-fence case of the first review", () => {
    check(["# Outer", "body", "````md", "```", "# fake in code", "code body", "````", "# Real", "real body"].join("\n"), ["Outer", "Real"], [[1, 7], [8, 9]]);
  });
});

// Found with the second review: in a CRLF note the heading right under the properties was left out.
describe("headings right under properties in a CRLF note", () => {
  it("are found", () => {
    const text = "---\r\na: 1\r\n---\r\n# A\r\nb\r\n# B";
    expect(outlineItems(text).map((i) => [i.line, i.label])).toEqual([[4, "A"], [6, "B"]]);
    expect(findHeadingLine(text, "A")).toBe(4);
    expect(findHeadingLine("---\r\n# 주석\r\n---\r\n본문", "주석")).toBeNull();
  });
});

// Third review fix 1: a `>` in code in a list item is code, not a quote; a list in a quote ends with it.
describe("code with > in it, and lists and quotes around fences", () => {
  const check = (text: string, outline: string[], sections: number[][], real: number, ok: number) => {
    const lines = text.split("\n");
    expect(outlineItems(text).map((i) => i.label)).toEqual(outline);
    expect(allSections(lines).map((s) => [s.line, s.end])).toEqual(sections);
    expect(sectionEnd((n) => lines[n - 1], lines.length, 1, 1)).toBe(sections[0][1]);
    expect(findHeadingLine(text, "Real")).toBe(real);
    expect(findBlockLine(text, "ok")).toBe(ok);
    expect(findBlockLine(text, "bad")).toBeNull();
  };

  it("keeps a > line in a list item's code as code (the third review's case)", () => {
    check("# Outer\n- item\n  ```md\n  > quoted code\n  # fake\n  fake ^bad\n  ```\n\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 8], [9, 10]], 9, 10);
  });

  it("follows the read view for quotes and lists around fences", () => {
    // A list in a quote ends with the quote: the fence after it is at the top.
    check("# Outer\n> - item\n\n  ```\n# fake\nfake ^bad\n  ```\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 7], [8, 9]], 8, 9);
    check("# Outer\n- item\n  > ```\n  > code\n  > ```\n\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 6], [7, 8]], 7, 8);
    check("# Outer\n> - item\n>   ```\n>   > quoted code\n>   # fake\n>   fake ^bad\n>   ```\n\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 8], [9, 10]], 9, 10);
    check("# Outer\n- item\n  - inner\n\n  ```\n  # fake\n  fake ^bad\n  ```\n\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 9], [10, 11]], 10, 11);
  });
});

// Fourth review fix 1: a quote in a list item ends without ending the item; a fence after it is in the item.
describe("a quote in a list item, then a fence", () => {
  const check = (text: string, outline: string[], sections: number[][], real: number, ok: number) => {
    const lines = text.split("\n");
    expect(outlineItems(text).map((i) => i.label)).toEqual(outline);
    expect(allSections(lines).map((s) => [s.line, s.end])).toEqual(sections);
    expect(sectionEnd((n) => lines[n - 1], lines.length, 1, 1)).toBe(sections[0][1]);
    expect(findHeadingLine(text, "Real")).toBe(real);
    expect(findBlockLine(text, "ok")).toBe(ok);
    expect(findBlockLine(text, "bad")).toBeNull();
  };

  it("ends a long fence in the item at the next line outside the item (the fourth review's case)", () => {
    check("# Outer\n- item\n  > quote\n\n  ````md\n  ```\n\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 7], [8, 9]], 8, 9);
  });

  it("keeps # lines in that fence as code while it is in the item, also in a quote", () => {
    check("# Outer\n- item\n  > quote\n\n  ```\n  # fake\n  fake ^bad\n  ```\n\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 9], [10, 11]], 10, 11);
    check("# Outer\n> - item\n>   > quote\n>\n>   ````md\n>   ```\n\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 7], [8, 9]], 8, 9);
  });

  // Fifth review: only a paragraph goes on into a less indented text line; after code the item ends.
  it("ends the item at a less indented text line right after its code (the fifth review's case)", () => {
    check("# Outer\n- item\n  ```\n  code\n  ```\ntext\n  ```\n# fake\nfake ^bad\n  ```\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 10], [11, 12]], 11, 12);
  });

  it("keeps the next section when a line of the item's code is less indented", () => {
    check("# Outer\n- item\n  ```\n  code\ntext\n  ```\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 6], [7, 8]], 7, 8);
  });

  it("ends the item the same way after a heading or a rule in it, but not after its paragraph", () => {
    check("# Outer\n- # Head\ntext\n  ```\n# fake\nfake ^bad\n  ```\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 7], [8, 9]], 8, 9);
    check("# Outer\n- item\n\n  ***\ntext\n  ```\n# fake\nfake ^bad\n  ```\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 9], [10, 11]], 10, 11);
    // `text` goes on the item's paragraph: the fence is in the item and ends at # Real.
    check("# Outer\n- item\ntext\n  ```\n  # fake\n  fake ^bad\n# Real\nreal ^ok", ["Outer", "Real"], [[1, 6], [7, 8]], 7, 8);
  });
});

// Third review fix 2: headings are told apart by the text the read view shows, not the markdown.
describe("read view headings with marks in them, and HTML in a paragraph", () => {
  const drawn = (text: string) => {
    const box = document.createElement("div");
    box.innerHTML = safeHtml(text);
    return [...box.querySelectorAll<HTMLElement>(":scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6")];
  };
  const pairs = (text: string) => {
    const els = drawn(text);
    return pairByLine(outlineItems(text), renderedHeadings(text), els.map((e) => Number(e.tagName[1])), els.map((e) => e.textContent ?? ""));
  };

  it("knows the text each heading shows", () => {
    expect(renderedHeadings("*Same*\n---\n\n## [[Note#Section]]\n\n# a **b** `c`").map((h) => h.text)).toEqual(["Same", "Note › Section", "a b c"]);
  });

  it("goes to the # heading after an underlined one with marks, with HTML in a paragraph", () => {
    const text = "*Same*\n---\n\n## Same\nbody\n\ntext <h3>HTML</h3>\n";
    expect(drawn(text).map((e) => e.textContent)).toEqual(["Same", "Same", "HTML"]);
    expect(pairs(text)).toEqual([1]);
  });

  it("goes to a heading with a wiki link, with HTML in a paragraph", () => {
    const text = "## [[Note#Section]]\nbody\n\ntext <h3>HTML</h3>\n";
    expect(drawn(text).map((e) => e.textContent)).toEqual(["Note › Section", "HTML"]);
    expect(pairs(text)).toEqual([0]);
  });

  it("sends a heading to its own element when one before it shows other text than worked out", () => {
    // The underlined "Same $x$" shows "Same x²" once its formula is drawn: it finds no element,
    // and the # heading still goes to the second one, not the first.
    const heads = [
      { line: 1, level: 2, atx: false, text: "Same x" },
      { line: 4, level: 2, atx: true, text: "Same" },
    ];
    expect(pairByLine([{ line: 4, level: 2 }], heads, [2, 2, 3], ["Same x²", "Same", "HTML"])).toEqual([1]);
    // Not drawn: no element rather than a wrong one.
    expect(pairByLine([{ line: 4, level: 2 }], heads, [2, 3], ["Same x²", "HTML"])).toEqual([-1]);
  });

  // Fourth review fix 2: HTML in a paragraph comes out as a heading where it is written, before the others.
  it("goes to the # heading when HTML of the same text in a paragraph comes before an underlined one", () => {
    const text = "text <h2>Same</h2>\n\n*Same*\n---\n\n## Same\nbody\n";
    expect(drawn(text).map((e) => e.textContent)).toEqual(["Same", "Same", "Same"]);
    expect(renderedHeadings(text).map((h) => [h.line, h.atx])).toEqual([[1, false], [3, false], [6, true]]);
    expect(pairs(text)).toEqual([2]);
  });

  it("lists HTML in a # heading after the heading itself", () => {
    const text = "*Same*\n---\n\n## Same\nbody\n\n# Title <h3>HTML</h3>\n";
    expect(drawn(text).map((e) => e.tagName)).toEqual(["H2", "H2", "H1", "H3"]);
    expect(renderedHeadings(text).map((h) => [h.line, h.level, h.atx])).toEqual([[1, 2, false], [4, 2, true], [7, 1, true], [7, 3, false]]);
    expect(pairs(text)).toEqual([1, 2]);
  });
});
