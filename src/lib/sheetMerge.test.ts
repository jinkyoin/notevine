// The cases the PC and the Android app share: both repositories run the same file.
import { describe, expect, it } from "vitest";
import cases from "./sheetMerge.cases.json";
import { computeTotals, formatNumber, parseSheet, serializeSheet } from "./sheet";
import { cellText, deleteRow, mergeCells, mergeQuestion, mergeRange, mergeTops, unmergeCells } from "./sheetMerge";

const totalsOf = (rows: string[][]) =>
  computeTotals(rows)?.map((t) => (t.kind === "sum" ? formatNumber(t.value) : t.kind === "error" ? "#오류" : "")) ?? null;

describe("shared cases: reading", () => {
  for (const c of cases.read)
    it(c.name, () => {
      const rows = parseSheet(c.source);
      const tops = mergeTops(rows);
      expect(rows.map((row, r) => row.map((text, x) => (tops[r][x] === r ? text : null)))).toEqual(c.cells);
      const merges: number[][] = [];
      tops[0].forEach((_, x) =>
        tops.forEach((row, r) => {
          const size = tops.filter((t) => t[x] === r).length;
          if (row[x] === r && size > 1) merges.push([x, r, r + size - 1]);
        }),
      );
      expect(merges).toEqual(c.merges);
      expect(totalsOf(rows)).toEqual(c.totals);
      expect(serializeSheet(rows)).toBe(c.saved);
      expect(serializeSheet(parseSheet(c.saved))).toBe(c.saved);
    });
});

type Do = {
  merge?: { col: number; from: number; to: number; text?: string };
  unmerge?: { col: number; row: number };
  deleteRow?: { row: number };
  type?: { row: number; col: number; text: string };
};

// Adding rows and deleting columns needs nothing new: src/editor/sheetMerge.test.ts runs those in the grid.
describe("shared cases: editing", () => {
  for (const c of cases.edit.filter((c) => !("addRow" in c.do || "deleteColumn" in c.do)))
    it(c.name, () => {
      const before = parseSheet(c.source);
      const d = c.do as Do;
      let rows = before;
      if (d.merge) {
        const { col, from, to, text } = d.merge;
        expect(mergeQuestion(before, col, from, to) !== null).toBe(c.asks);
        rows = mergeCells(before, col, from, to, (text as "join" | "top" | undefined) ?? "top");
      } else if (d.unmerge) rows = unmergeCells(before, d.unmerge.col, d.unmerge.row);
      else if (d.deleteRow) rows = deleteRow(before, d.deleteRow.row);
      else if (d.type) {
        rows = before.map((r) => r.slice());
        rows[d.type.row][d.type.col] = cellText(d.type.text);
      }
      expect(serializeSheet(rows)).toBe(c.saved);
      expect(before).toEqual(parseSheet(c.source)); // the rows given are left as they were
    });
});

describe("mergeQuestion", () => {
  const rows = parseSheet("가 | 나\n영업 | 1\n | 2\n총무 | =B2\n기획 | 글".replace("\n |", "\n|  |").replace("| 2\n", "| 2 |\n"));
  it("tells what 'top' keeps and how many texts it clears", () =>
    expect(mergeQuestion(rows, 0, 1, 4)).toEqual({ kept: "영업", cleared: 2, formulas: false }));
  it("tells when a formula would become its result", () =>
    expect(mergeQuestion(rows, 1, 2, 4)).toEqual({ kept: "2", cleared: 2, formulas: true }));
});

it("merging where a row is short fills it up to that column", () =>
  expect(mergeCells([["가", "나", "다"], ["1"], ["2"]], 2, 1, 2, "top")).toEqual([["가", "나", "다"], ["1", "", ""], ["2", "", "{^}"]]));

describe("mergeRange", () => {
  const rows = parseSheet("가\n1\n{^}\n2\n3\n{^}");
  it("takes in merged cells whole, whichever end came first", () => {
    expect(mergeRange(rows, 0, 2, 3)).toEqual([1, 3]);
    expect(mergeRange(rows, 0, 4, 3)).toEqual([3, 5]);
  });
  it("is nothing for one cell, also a merged one, and with the heading in it", () => {
    expect(mergeRange(rows, 0, 3, 3)).toBeNull();
    expect(mergeRange(rows, 0, 1, 2)).toBeNull();
    expect(mergeRange(rows, 0, 0, 3)).toBeNull();
  });
});

it("no row deleted and no cell split loses a text in sight or shows a mark that wasn't there", () => {
  // Every sheet of one column with up to four rows below the heading, the marks in the wrong places too.
  const texts = ["{^}", "", "글", "=A2"];
  const seen = (rows: string[][]) => {
    const tops = mergeTops(rows);
    return rows.flatMap((row, r) => (tops[r][0] === r && row[0] !== "" ? [row[0].startsWith("=") ? "=" : row[0]] : []));
  };
  const all = (n: number): string[][] => (n === 0 ? [[]] : all(n - 1).flatMap((s) => texts.map((t) => [...s, t])));
  for (const column of [2, 3, 4, 5].flatMap(all)) {
    const rows = column.map((t) => [t]);
    const tops = mergeTops(rows);
    rows.forEach((_, r) => {
      const gone = tops[r][0] === r && tops[r + 1]?.[0] !== r;
      const left = seen(rows);
      if (gone && rows[r][0] !== "") left.splice(seen(rows.slice(0, r)).length, 1); // the deleted text itself
      expect(seen(deleteRow(rows, r)), `${column.join("/")} without row ${r}`).toEqual(left);
      expect(seen(unmergeCells(rows, 0, r))).toEqual(seen(rows));
    });
  }
});
