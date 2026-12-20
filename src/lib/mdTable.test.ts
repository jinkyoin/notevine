import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { addCellEdit, aligns, padRow, cellEdit, cellToField, fieldToCell, gridSafe, newRowLine, removeCellEdit, splitRow, type LineChange } from "./mdTable";

const apply = (line: string, ch: LineChange | null) => (ch ? line.slice(0, ch.from) + ch.insert + line.slice(ch.to) : line);

/** The non-empty cells of each row as the editor's parser (Lezer GFM) reads them. */
function lezerCells(table: string): string[][] {
  const state = EditorState.create({ doc: table, extensions: markdown({ base: markdownLanguage }) });
  const tree = ensureSyntaxTree(state, table.length, 5000)!;
  const rows: string[][] = [];
  tree.iterate({
    enter: (n) => {
      if (n.name === "TableHeader" || n.name === "TableRow") rows.push([]);
      if (n.name === "TableCell") rows[rows.length - 1].push(state.sliceDoc(n.from, n.to).trim());
    },
  });
  return rows;
}

/** A small seeded random source, so a failure can be run again. */
function rng(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

describe("splitRow", () => {
  it("splits at unescaped bars, with or without the outer ones", () => {
    expect(splitRow("| a | b |").cells.map((c) => c.text)).toEqual(["a", "b"]);
    expect(splitRow("a | b").cells.map((c) => c.text)).toEqual(["a", "b"]);
    expect(splitRow("| a | b").trail).toBe(false);
    expect(splitRow("| a | b |  ").trail).toBe(true);
    expect(splitRow("|  | b |").cells.map((c) => c.text)).toEqual(["", "b"]);
  });

  it("keeps \\| in the cell and ends it at \\\\|", () => {
    expect(splitRow("| a \\| b | c |").cells.map((c) => c.text)).toEqual(["a \\| b", "c"]);
    expect(splitRow("| a \\\\| b |").cells.map((c) => c.text)).toEqual(["a \\\\", "b"]);
  });

  it("gives each cell's place in the line", () => {
    const line = "|  가나 |b|";
    for (const c of splitRow(line).cells) expect(line.slice(c.textFrom, c.textTo)).toBe(c.text);
  });

  it("reads random rows as Lezer does", () => {
    const parts = ["a", "가", " ", "  ", "\\|", "\\\\", "\\", "<br>", "<br/>", "<BR>", "**b**", "`c`", "{^}", "[[노트]]", "x"];
    const rand = rng(7);
    const pick = () => parts[Math.floor(rand() * parts.length)];
    let compared = 0;
    for (let n = 0; n < 400; n++) {
      const cell = () => {
        let s = "";
        const k = 1 + Math.floor(rand() * 4);
        for (let i = 0; i < k; i++) s += pick();
        // Every cell has some text, so Lezer reports it (it skips empty cells).
        return s.trim() && !/\\$/.test(s.trim()) ? s : `${s}z`;
      };
      const width = 1 + Math.floor(rand() * 4);
      const row = () => {
        const cells = Array.from({ length: width }, cell);
        const lead = rand() < 0.8 ? "|" : "";
        const trail = rand() < 0.8 || !lead ? " |" : "";
        return lead + cells.join("|") + trail;
      };
      const head = row();
      const table = [head, "|" + " --- |".repeat(width), row(), row()].join("\n");
      const lines = table.split("\n");
      const lez = lezerCells(table);
      const mine = [lines[0], lines[2], lines[3]].map((l) => splitRow(l).cells.map((c) => c.text).filter((t) => t));
      if (lez.length !== 3) continue; // Lezer did not take it for a table (heading and delimiter widths differ)
      expect(mine, table).toEqual(lez);
      compared++;
    }
    expect(compared).toBeGreaterThan(200);
  });
});

describe("aligns", () => {
  it("reads the colons of the delimiter row", () => {
    expect(aligns("| :--- | :---: | ---: | --- |")).toEqual(["left", "center", "right", null]);
  });
});

describe("cell text and field text", () => {
  it("shows \\| as | and <br> as a line break, and writes them back", () => {
    expect(cellToField("a \\| b<br/>c")).toBe("a | b\nc");
    expect(fieldToCell("a | b\nc")).toBe("a \\| b<br>c");
    expect(fieldToCell("  a | b ")).toBe("a \\| b");
  });

  it("keeps the backslashes before a bar as the read view shows them, both ways", () => {
    // In the source: 2n + 1 backslashes before a bar; in the field: n.
    expect(cellToField("a\\\\\\|b")).toBe("a\\|b");
    expect(cellToField("a\\\\\\\\\\|b")).toBe("a\\\\|b");
    expect(fieldToCell("a\\|b")).toBe("a\\\\\\|b");
    expect(fieldToCell("a\\\\|b")).toBe("a\\\\\\\\\\|b");
    // Other backslashes as written.
    expect(cellToField("a\\*b\\\\")).toBe("a\\*b\\\\");
    expect(fieldToCell("a\\*b\\\\")).toBe("a\\*b\\\\");
  });

  it("round-trips any field text", () => {
    const rand = rng(3);
    const parts = ["a", "|", "\\", " ", "가", "\n", "*"];
    for (let n = 0; n < 500; n++) {
      let v = "";
      for (let i = Math.floor(rand() * 8); i >= 0; i--) v += parts[Math.floor(rand() * parts.length)];
      const want = v.trim().replace(/\r\n?/g, "\n");
      expect(cellToField(fieldToCell(v)), JSON.stringify(v)).toBe(want);
    }
  });
});

describe("gridSafe", () => {
  it("refuses rows wider than the heading and [[link|alias]] cut by its bar", () => {
    expect(gridSafe([splitRow("| a | b |"), splitRow("| 1 | 2 |")])).toBe(true);
    expect(gridSafe([splitRow("| a | b |"), splitRow("| 1 | 2 | 3 |")])).toBe(false);
    expect(gridSafe([splitRow("| a | b |"), splitRow("| [[노트|별칭]] | 2 |")])).toBe(false);
    expect(gridSafe([splitRow("| a | b |"), splitRow("| [[노트\\|별칭]] | 2 |")])).toBe(true);
    expect(gridSafe([])).toBe(false);
  });
});

describe("cellEdit", () => {
  it("changes only the cell's text, keeping its spaces and the rest of the line", () => {
    const line = "|  가   |b\\|c|  d |";
    expect(apply(line, cellEdit(splitRow(line), 0, "새"))).toBe("|  새   |b\\|c|  d |");
    expect(apply(line, cellEdit(splitRow(line), 1, "x|y\nz"))).toBe("|  가   |x\\|y<br>z|  d |");
  });

  it("is null when the text is what the cell holds, however its <br> is spelled", () => {
    expect(cellEdit(splitRow("| a<br/>b | c |"), 0, "a\nb")).toBeNull();
    expect(cellEdit(splitRow("| a \\| b | c |"), 0, "a | b")).toBeNull();
  });

  it("fills an empty cell and adds cells the row lacks", () => {
    expect(apply("|  | b |", cellEdit(splitRow("|  | b |"), 0, "a"))).toBe("| a | b |");
    expect(apply("| a |", cellEdit(splitRow("| a |"), 2, "c"))).toBe("| a |  | c |");
    expect(apply("| a", cellEdit(splitRow("| a"), 1, "b"))).toBe("| a | b");
    expect(cellEdit(splitRow("| a |"), 2, "")).toBeNull();
  });
});

describe("cellEdit against the parser", () => {
  it("keeps the row's cells, as Lezer reads them, whatever is typed", () => {
    const rand = rng(41);
    const parts = ["a", "|", "\\", "\\", " ", "가", "`", "<br>"];
    const cells = ["a", "b\\|c", "\\\\", "x\\\\\\|y", "", "가"];
    let checked = 0;
    for (let n = 0; n < 600; n++) {
      const width = 2 + Math.floor(rand() * 2);
      const sp = rand() < 0.5 ? "" : " ";
      const pick = () => cells[Math.floor(rand() * cells.length)] || "z";
      const row = Array.from({ length: width }, pick);
      const line = "|" + row.map((c) => sp + c + sp).join("|") + "|";
      const head = "|" + Array.from({ length: width }, (_, i) => `${sp}h${i}${sp}`).join("|") + "|";
      let value = "";
      for (let i = Math.floor(rand() * 5); i >= 0; i--) value += parts[Math.floor(rand() * parts.length)];
      if (!value.trim()) value = "q";
      const c = Math.floor(rand() * width);
      const next = apply(line, cellEdit(splitRow(line), c, value));
      const table = [head, "|" + "-|".repeat(width), next].join("\n");
      const lez = lezerCells(table);
      const mine = splitRow(next).cells.map((x) => x.text);
      expect(mine.length, next).toBe(width);
      mine.forEach((t, i) => {
        if (i === c) expect(cellToField(t), next).toBe(value.trim().replace(/<br>/g, "\n"));
        else expect(t, next).toBe(row[i]);
      });
      expect(lez[1], next).toEqual(mine.filter((t) => t));
      checked++;
    }
    expect(checked).toBe(600);
  });
});

describe("adding and removing cells", () => {
  it("adds a cell at the end, --- in the delimiter row", () => {
    expect(apply("| a | b |", addCellEdit(splitRow("| a | b |"), false))).toBe("| a | b |  |");
    expect(apply("| --- | --- |", addCellEdit(splitRow("| --- | --- |"), true))).toBe("| --- | --- | --- |");
    expect(apply("a | b", addCellEdit(splitRow("a | b"), false))).toBe("a | b | ");
  });

  it("removes a cell with one bar", () => {
    expect(apply("| a | b | c |", removeCellEdit(splitRow("| a | b | c |"), 1))).toBe("| a | c |");
    expect(apply("| a | b | c |", removeCellEdit(splitRow("| a | b | c |"), 2))).toBe("| a | b |");
    expect(apply("| a | b | c |", removeCellEdit(splitRow("| a | b | c |"), 0))).toBe("| b | c |");
    expect(removeCellEdit(splitRow("| a |"), 3)).toBeNull();
  });

  it("makes a new row of blank cells", () => {
    expect(newRowLine(3)).toBe("|  |  |  |");
  });
});

describe("padRow", () => {
  it("adds blank cells up to the one asked for, as Lezer reads them", () => {
    const cases: [string, number, string][] = [
      ["| v |", 3, "| v |  |  |  |"],
      ["| v |  ", 1, "| v |    |"],
      ["|v|", 2, "|v|  |  |"],
      ["v | w", 3, "v | w |  |  |"],
      ["|", 1, "|  |  |"],
      ["|  |", 0, "|  |"],
      ["| a | b |", 1, "| a | b |"],
    ];
    for (const [line, c, want] of cases) {
      const got = padRow(line, c);
      expect(got, line).toBe(want);
      expect(splitRow(got).cells.length, line).toBe(Math.max(c + 1, splitRow(line).cells.length));
      // The cells the line had are as they were.
      expect(splitRow(got).cells.slice(0, splitRow(line).cells.length).map((x) => x.text)).toEqual(splitRow(line).cells.map((x) => x.text));
      const head = "|" + " h |".repeat(splitRow(got).cells.length);
      const lez = lezerCells([head, "|" + " - |".repeat(splitRow(got).cells.length), got].join("\n"));
      expect(lez[1], got).toEqual(splitRow(got).cells.map((x) => x.text).filter((t) => t));
    }
  });
});
