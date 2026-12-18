// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import cases from "./sheetMerge.cases.json";
import { noteToHtml } from "./renderNote";

describe("shared cases: the read view", () => {
  for (const c of cases.read)
    it(c.name, () => {
      const host = document.createElement("div");
      host.innerHTML = noteToHtml("```sheet\n" + c.source + "\n```\n");
      // Laid out as the browser does it, with rowSpan.
      const shown: (string | null)[][] = [];
      const merges: number[][] = [];
      const trs = [...host.querySelectorAll<HTMLTableRowElement>("table.sheet-block tr:not(.sheet-total)")];
      trs.forEach((tr, r) => {
        const row = (shown[r] ??= []);
        let x = 0;
        for (const td of tr.cells) {
          while (row[x] !== undefined) x++;
          row[x] = td.textContent;
          if (td.rowSpan > 1) merges.push([x, r, r + td.rowSpan - 1]);
          for (let y = r + 1; y < r + td.rowSpan; y++) (shown[y] ??= [])[x] = null;
          x++;
        }
      });
      const width = Math.max(...c.shown.map((r) => r.length));
      expect(shown).toEqual(c.shown.map((r) => Array.from({ length: width }, (_, x) => (x < r.length ? r[x] : ""))));
      expect(merges.sort((a, b) => a[0] - b[0] || a[1] - b[1])).toEqual(c.merges);
    });
});
