// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { excelRows, excelSheetBlock } from "./excelPaste";
import { excelHtml, WEB_TABLE, WORD_TABLE } from "./excelPaste.fixtures";
import { computeTotals, parseSheet, type Total } from "./sheet";

const tr = (...cells: string[]) => `<tr height=22>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`;
const rowsOf = (...trs: string[]) => excelRows(excelHtml(trs.join("\n")));
/** One cell as it lands in the sheet, read back from the block. */
const cell = (html: string) => bodyRows(excelSheetBlock(rowsOf(tr("머리", "값"), tr("가", html))!))[1][1];
const bodyRows = (block: string) => parseSheet(block.split("\n").slice(1, -1).join("\n"));
/** The total of a column holding just these cells under a header. */
const total = (...cells: string[]): Total | undefined =>
  computeTotals(bodyRows(excelSheetBlock(rowsOf(tr("머리", "값"), ...cells.map((c) => tr("가", c)))!)))?.[1];
const sum = (value: number): Total => ({ kind: "sum", value });

describe("excelRows: what counts as an Excel table", () => {
  it("reads the cells of a table marked as Excel's", () => {
    expect(rowsOf(tr("품목", "수량"), tr("노트", "3"))).toEqual([["품목", "수량"], ["노트", "3"]]);
  });

  it("reads Excel HTML that has the ProgId but no namespaces", () => {
    const html = `<html><head><meta name=ProgId content=Excel.Sheet></head><body><table>${tr("가", "나")}</table></body></html>`;
    expect(excelRows(html)).toEqual([["가", "나"]]);
  });

  it("leaves tables from elsewhere, even ones that declare the Excel namespace", () => {
    expect(excelRows(WEB_TABLE)).toBeNull();
    expect(excelRows(WORD_TABLE)).toBeNull();
    expect(excelRows("")).toBeNull();
  });

  it("leaves a single cell, also a merged one", () => {
    expect(rowsOf(tr("하나"))).toBeNull();
    expect(rowsOf("<tr><td colspan=2 rowspan=2>합친 칸</td></tr><tr></tr>")).toBeNull();
  });

  it("leaves a copy with no text, no table, or anything beside its one table", () => {
    expect(rowsOf(tr("&nbsp;", ""), tr("", ""))).toBeNull();
    expect(excelRows(`<html><head><meta name=ProgId content=Excel.Sheet></head><body><img src="a.png"></body></html>`)).toBeNull();
    const table = `<table>${tr("가", "나")}</table>`;
    const head = `<html><head><meta name=ProgId content=Excel.Sheet></head><body>`;
    expect(excelRows(`${head}${table}${table}</body></html>`)).toBeNull();
    expect(excelRows(`${head}표 밖 글${table}</body></html>`)).toBeNull();
  });
});

describe("excelRows: shape of the table", () => {
  it("keeps empty cells and empty rows in the middle, and drops empty rows at the end", () => {
    const rows = rowsOf(tr("가", "나"), tr("", "&nbsp;"), tr("1", ""), tr("", ""), tr("&nbsp;", ""));
    expect(rows).toEqual([["가", "나"], ["", ""], ["1", ""]]);
    expect(bodyRows(excelSheetBlock(rows!))).toEqual(rows);
  });

  it("drops columns at the right with no text at all (whole rows copied), but keeps ones with a header", () => {
    expect(rowsOf("<tr><td>가</td><td>비고</td><td colspan=900></td></tr>", tr("1", "", "", "&nbsp;"))).toEqual([["가", "비고"], ["1", ""]]);
    expect(rowsOf(tr("하나", ""), tr("", ""))).toBeNull(); // one cell is left: a normal paste
  });

  it("keeps rows of different lengths", () => {
    const rows = rowsOf(tr("가", "나", "다"), tr("1"), tr("2", "3"));
    expect(rows).toEqual([["가", "나", "다"], ["1"], ["2", "3"]]);
    expect(bodyRows(excelSheetBlock(rows!))).toEqual(rows);
  });

  it("keeps cells merged downwards merged; a merged cell's text stands in its top left cell", () => {
    const rows = rowsOf(
      "<tr><td colspan=2>넓은 칸</td><td>다</td></tr>",
      "<tr><td rowspan=2>긴 칸</td><td>1</td><td>2</td></tr>",
      "<tr><td>3</td><td>4</td></tr>",
      "<tr><td>a</td><td colspan=2 rowspan=2>큰 칸</td></tr>",
      "<tr><td>b</td></tr>",
    );
    expect(rows).toEqual([
      ["넓은 칸", "", "다"],
      ["긴 칸", "1", "2"],
      ["{^}", "3", "4"],
      ["a", "큰 칸", ""],
      ["b", "{^}", ""],
    ]);
  });

  it("doesn't merge the heading with what is below it, as a sheet can't", () => {
    expect(rowsOf("<tr><td rowspan=3>부서</td><td>값</td></tr>", tr("1"), tr("2"))).toEqual([
      ["부서", "값"],
      ["", "1"],
      ["", "2"],
    ]);
  });

  it("drops empty rows at the end, also those a merged cell reaches into", () => {
    expect(rowsOf(tr("가", "나"), "<tr><td rowspan=3>긴</td><td>1</td></tr>", tr("2"), tr(""))).toEqual([
      ["가", "나"],
      ["긴", "1"],
      ["{^}", "2"],
    ]);
  });

  it("marks a cell whose text is the merge mark itself as text", () => {
    expect(cell("{^}")).toBe("'{^}");
  });

  it("keeps hidden rows, as Excel copies them", () => {
    expect(rowsOf(tr("가", "나"), "<tr height=0 style='display:none'><td>숨김</td><td>1</td></tr>", tr("끝", "2"))).toEqual([
      ["가", "나"],
      ["숨김", "1"],
      ["끝", "2"],
    ]);
  });

  it("reads a table inside a cell (a picture lying over it) as that cell's text", () => {
    expect(rowsOf(tr("가", "<span><table><tr><td>안</td></tr></table></span>"), tr("1", "2"))).toEqual([["가", "안"], ["1", "2"]]);
  });
});

describe("excelRows: text of a cell", () => {
  it("joins lines Excel broke in the HTML source, and text in several fonts", () => {
    expect(cell("총\n  합계")).toBe("총 합계");
    expect(cell("색이 <font class=font5>다른</font> 글")).toBe("색이 다른 글");
  });

  it("keeps a line break typed in a cell (Alt+Enter) as <br>, its lines trimmed", () => {
    expect(cell("첫 줄<br>\n    둘째 줄")).toBe("첫 줄<br>둘째 줄");
    expect(cell("10<br style='mso-data-placement:same-cell;'>20")).toBe("10<br>20");
    expect(cell("가<br><br>나")).toBe("가<br><br>나");
    expect(cell("<br>가 <br> ")).toBe("가");
    expect(cell("<br>")).toBe("");
  });

  it("marks a cell with several lines that starts with = as text", () => {
    expect(cell("=1+1<br>둘째")).toBe("'=1+1<br>둘째");
  });

  it("turns a tab into a space", () => {
    expect(cell("가\t나")).toBe("가 나");
  });

  it("keeps runs of spaces inside and drops spaces at the ends, which a sheet cell cannot hold", () => {
    expect(cell("가<span style='mso-spacerun:yes'>&nbsp;&nbsp; </span>나")).toBe("가   나");
    expect(cell("<span style='mso-spacerun:yes'>&nbsp; </span>가<span style='mso-spacerun:yes'>&nbsp;</span>")).toBe("가");
  });

  it("keeps pipes, backslashes, quotes, backticks, HTML and markdown as typed", () => {
    for (const text of ["a|b", "|", "C:\\폴더\\", "\\|", `그는 "네"라고`, "```", "`코드`", "&lt;b&gt;", "[[링크]] **굵게** #태그"])
      expect(cell(text), text).toBe(text.replace("&lt;", "<").replace("&gt;", ">"));
  });

  it("keeps a lone ``` in a one-column table without ending the block", () => {
    const block = excelSheetBlock(rowsOf(tr("머리"), tr("```"), tr("끝"))!);
    expect(block.split("\n").slice(1, -1).some((l) => /^ {0,3}`{3,}\s*$/.test(l))).toBe(false);
    expect(bodyRows(block)).toEqual([["머리"], ["```"], ["끝"]]);
  });

  it("marks text starting with = so the sheet does not calculate it", () => {
    expect(cell("=1+2")).toBe("'=1+2");
    expect(cell(" =SUM(A1:A3)")).toBe("'=SUM(A1:A3)");
    expect(cell("a=b")).toBe("a=b");
    expect(total("10", "=1+2")).toBeUndefined();
  });

  it("takes the result of a formula, not the formula some Excel versions add", () => {
    const rows = rowsOf(tr("가", "나"), `<tr><td>1</td><td align=right x:num x:fmla="=A2*2">2</td></tr>`);
    expect(rows).toEqual([["가", "나"], ["1", "2"]]);
  });
});

describe("numbers keep the look they had in Excel", () => {
  const cases: [shown: string, total: Total | undefined][] = [
    ["1,000", sum(1000)],
    ["-1,000", sum(-1000)],
    ["1,000.50", sum(1000.5)],
    ["1,000원", sum(1000)],
    ["007", sum(7)],
    ["1234567890123", sum(1234567890123)],
    // Not numbers to a sheet: shown as they are, and their column gets no total.
    ["₩1,000", undefined],
    ["50%", undefined],
    ["(1,000)", undefined],
    ["△1,000", undefined],
    ["-", undefined],
    ["2026-12-17", undefined],
    ["1.23457E+17", undefined],
    ["########", undefined],
  ];
  for (const [shown, expected] of cases)
    it(`${shown}: ${expected ? "counted in the total" : "no total"}`, () => {
      expect(cell(shown)).toBe(shown);
      expect(total(shown)).toEqual(expected);
    });

  it("adds a total row of the copied table into the sheet's own total", () => {
    expect(total("10", "20", "30")).toEqual(sum(60));
  });
});
