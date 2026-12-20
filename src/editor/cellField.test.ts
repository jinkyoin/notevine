// @vitest-environment jsdom
// @ts-expect-error type error without @types/node package
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { columnWidth, NUMBER_TEXT } from "./cellField";
import { parseNumber } from "../lib/sheetFormula";

// SCR-04, FR-EDT-12, FR-EDT-13: how wide a grid's column is, and how the read view lays out a table's cells.
const font = { css: "13px sans-serif", bold: "600 13px sans-serif", heavy: "700 13px sans-serif", size: 13, digit: [0, 0, 0] as [number, number, number] };

describe("columnWidth", () => {
  it("tells numbers as a cell shows them", () => {
    for (const n of ["0", "20", "1,000", "-3", "+2", "1,234.5", "12%", "(5)", ".5"]) expect(NUMBER_TEXT.test(n)).toBe(true);
    for (const t of ["", "A1", "수량", "2026. 06. 22", "1 2", "#오류", "원", "1,000원 정도"]) expect(NUMBER_TEXT.test(t)).toBe(false);
  });

  it("takes every text the sheet counts as a number, 원 included, so no number cell is measured as text", () => {
    for (const t of ["1,000원", "1,200 원", "-3,000원", "1000.5원", "0", "-12,345.67", "1234567"]) {
      expect(parseNumber(t)).not.toBeNull();
      expect(NUMBER_TEXT.test(t)).toBe(true);
    }
  });

  it("wraps text past 20em but never a number: its column is as wide as it", () => {
    const long = "가".repeat(60);
    expect(columnWidth([long], font)).toBe(20 * 13);
    const big = "1,234,567,890,123,456,789,012,345,678,901,234";
    expect(columnWidth([big], font)).toBe(Math.ceil(big.length * 13 * 0.6 + 14));
    expect(columnWidth([long, big], font)).toBeGreaterThan(20 * 13);
  });

  it("measures numbers with tabular digits where they were measured", () => {
    const wide = { ...font, digit: [10, 11, 12] as [number, number, number] };
    // jsdom: the rest of the line at 0.6em a character ("," = 7.8px).
    expect(columnWidth(["10,000"], wide)).toBe(Math.ceil(5 * 10 + 7.8 + 14));
    expect(columnWidth(["합계", "10,000"], wide, (i) => (i === 1 ? "heavy" : false))).toBe(Math.ceil(5 * 12 + 7.8 + 14));
    expect(columnWidth(["1"], wide)).toBe(4 * 13);
  });
});

describe("read view table cells (App.css)", () => {
  const css = readFileSync("src/App.css", "utf8");
  const rule = (selector: string) => css.slice(css.indexOf(`${selector} {`), css.indexOf("}", css.indexOf(`${selector} {`)));

  it("break between words only, so a narrow table never splits a short word or a number", () => {
    const cell = rule(".note-view th,\n.note-view td");
    expect(cell).toContain("word-break: keep-all;");
    expect(cell).toContain("overflow-wrap: break-word;");
    expect(cell).not.toContain("overflow-wrap: anywhere;");
    expect(rule(".note-view .sheet-block .num")).toContain("white-space: nowrap;");
  });

  it("let a sheet's number widen its column past the cells' 20em instead of running into the next cell", () => {
    expect(rule(".note-view .sheet-block .num")).toContain("max-width: none;");
  });

  it("wrap a sheet's numbers on paper: on one line they would push columns off it", () => {
    const print = readFileSync("src/lib/printNote.css", "utf8");
    const at = print.indexOf(".nv-print .note-view .sheet-block .num {");
    expect(at).toBeGreaterThan(print.indexOf("@media print {")); // one class more than App.css's rule
    expect(print.slice(at, print.indexOf("}", at))).toContain("white-space: normal;");
  });

  it("give an empty cell a line's height", () => {
    expect(css).toContain(".note-view th:empty::after,\n.note-view td:empty::after {\n  content: \"\\200b\";");
  });

  it("draw an editor number cell and its sizer unwrapped with tabular digits", () => {
    const num = rule(".cm-cell-wrap.num > *");
    expect(num).toContain("white-space: pre;");
    expect(num).toContain("font-variant-numeric: tabular-nums;");
    expect(rule(".cm-sheet-total .num")).toContain("white-space: nowrap;");
  });
});
