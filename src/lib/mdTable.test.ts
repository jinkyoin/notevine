import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { addCellEdit, aligns, padRow, cellEdit, cellToField, fieldToCell, gridSafe, newRowLine, removeCellEdit, splitRow, type LineChange } from "./mdTable";
import { noteToHtml } from "./renderNote";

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

describe("rows without outer bars", () => {
  const edit = (line: string, c: number, value: string) => apply(line, cellEdit(splitRow(line), c, value));
  const remove = (line: string, c: number) => apply(line, removeCellEdit(splitRow(line), c));
  const texts = (line: string) => splitRow(line).cells.map((c) => c.text);

  it("gets a bar where an edge cell becomes blank, so the others keep their columns", () => {
    expect(edit("사과 | 10 | 500", 0, "")).toBe("|  | 10 | 500");
    expect(edit("사과|10|500", 0, "")).toBe("| |10|500");
    expect(edit("사과 | 10 | 500", 2, "")).toBe("사과 | 10 |  |");
    expect(edit("사과 |", 0, "")).toBe("|  |");
    expect(edit("사과", 0, "")).toBe("|  |");
    for (const line of ["사과 | 10 | 500", "사과|10|500", "| 사과 | 10 | 500", "사과 | 10 | 500 |"]) {
      expect(texts(edit(line, 0, "")), line).toEqual(["", "10", "500"]);
      expect(texts(edit(line, 2, "")), line).toEqual(["사과", "10", ""]);
    }
  });

  it("gets one before a first cell the line would be read as something else by", () => {
    for (const v of ["- 할 일", "-", "* 별", "+ 더", "> 인용", "# 제목", "1. 하나", "2) 둘", "```", "~~~", "<div>", "$$", "2026. 06. 22", "[a]: b"]) expect(edit("사과 | 10", 0, v), v).toBe(`| ${v} | 10`);
    for (const v of ["배", "-5", "1,200", "3.5", "**굵게**", "#태그", "[[노트]]"]) expect(edit("사과 | 10", 0, v), v).toBe(`${v} | 10`);
    // One with a bar already, and any other cell: only the text.
    expect(edit("| 사과 | 10", 0, "- 할 일")).toBe("| - 할 일 | 10");
    expect(edit("사과 | 10", 1, "- 할 일")).toBe("사과 | - 할 일");
  });

  it("keeps a last backslash from the next bar in a compact row, also behind a bar of its own", () => {
    for (const v of ["- C:\\", "<a\\", "# a\\\\\\"]) {
      const line = edit("사과|10|500", 0, v);
      expect(line).toBe(`| ${v} |10|500`);
      expect(texts(line)).toEqual([v, "10", "500"]);
    }
    expect(edit("사과|10|500", 0, "- C:\\\\")).toBe("| - C:\\\\|10|500"); // an even number escapes nothing
    expect(edit("사과 | 10", 0, "- C:\\")).toBe("| - C:\\ | 10");
    expect(edit("사과", 0, "- C:\\")).toBe("| - C:\\");
  });

  it("gets a bar where its only cell would be the underline of a heading, and only there", () => {
    for (const v of ["===", "=", "--", "---"]) {
      expect(edit("배", 0, v), v).toBe(`| ${v}`);
      expect(remove(`x | ${v}`, 0), v).toBe(`| ${v}`);
      expect(remove(`${v} | x`, 1), v).toBe(`| ${v} `);
    }
    for (const v of ["===", "=", "--"]) {
      expect(edit("배 | 10", 0, v), v).toBe(`${v} | 10`);
      expect(edit("배 |", 0, v), v).toBe(`${v} |`);
      expect(remove(`x | ${v} | 10`, 0), v).toBe(` ${v} | 10`);
    }
    expect(edit("배", 0, "=a")).toBe("=a");
  });

  it("gets one before a delimiter row left starting with a single dash, a list otherwise", () => {
    const cut = (line: string, c: number) => apply(line, removeCellEdit(splitRow(line), c, true));
    expect(cut("--- | - | -:", 0)).toBe("| - | -:");
    expect(cut("---|-|-", 0)).toBe("|-|-");
    expect(cut("--- | -- | ---", 0)).toBe(" -- | ---");
    expect(cut("--- | -: | -", 0)).toBe(" -: | -");
    expect(cut("| --- | - | - |", 0)).toBe("| - | - |");
    expect(lezerCells(["b | c", cut("--- | - | -:", 0), "1 | 2"].join("\n"))).toEqual([["b", "c"], ["1", "2"]]);
  });

  it("keeps the columns when one beside a blank cell is removed, and when one is added", () => {
    expect(remove("x |  | z", 0)).toBe("|  | z");
    expect(remove("x |  | z", 2)).toBe("x |  |");
    expect(remove("x | - y | z", 0)).toBe("| - y | z");
    expect(remove("x |", 0)).toBe("|  |");
    expect(remove("a | b", 0)).toBe(" b");
    expect(remove("a | ***", 0)).toBe("| ***"); // alone in its line, it would be a rule
    expect(apply("--- | ---", removeCellEdit(splitRow("--- | ---"), 0, true))).toBe(" ---");
    expect(apply("a | b", addCellEdit(splitRow("a | b"), false))).toBe("a | b |  |");
    expect(apply("--- | ---", addCellEdit(splitRow("--- | ---"), true))).toBe("--- | --- | ---");
  });

  it("stays a table with the same cells in the editor and the read view, whatever is written, removed or added", () => {
    const rand = rng(77);
    const pick = <T,>(a: T[]) => a[Math.floor(rand() * a.length)];
    const starts = ["", "", "가", "-", "- ", "+ ", "* ", "***", "---", "- - -", "___", "> ", "# ", "###### ", "#", "1. ", "12) ", "1.", "```", "````js", "~~~", "<div>", "</p>", "<!--", "<br>", "$$", "$$x$$", "2026. 06. 22", "2026.06.22 ", "[a]: b", "[^1]: c", "![[그림.png]]", "![[노트]]", "===", "=", ":", "\\", "- 글\\", "<a\\", "- 글\\\\", "글\\", "==", "--", "`", "|", "^a", "%%", "{", "1", "-3", "**b**"];
    /** The table the read view shows: the text of its cells, row by row. */
    const shown = (table: string) => {
      const html = noteToHtml(table);
      const rows = [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) => c[1] !== ""));
      return { tables: html.split("<table").length - 1, rows };
    };
    for (let n = 0; n < 600; n++) {
      const width = 2 + Math.floor(rand() * 3);
      const sep = pick([" | ", "|"]);
      const lead = pick(["", "", "| "]);
      const row = (w: string) => lead + Array.from({ length: width }, (_, i) => `${w}${i}`).join(sep);
      const dashes = Array.from({ length: width }, (_, i) => (i ? pick(["---", "---", "-", "-:", ":--"]) : "---"));
      // The last row may be written short: its first cell alone.
      const lines = [row("h"), dashes.join(sep), row("a"), rand() < 0.3 ? `${lead}b0` : row("b")];
      const padded = (line: string, to: number) => Array.from({ length: to }, (_, i) => texts(line)[i] ?? "");
      const cells = [0, 2, 3].map((l) => padded(lines[l], width));
      let w = width;
      for (let k = 0; k < 3; k++) {
        const what = rand();
        const r = Math.floor(rand() * 3);
        const c = Math.floor(rand() * w);
        if (what < 0.6) {
          const v = pick(starts) + pick(["", "글"]);
          lines[r ? r + 1 : 0] = edit(lines[r ? r + 1 : 0], c, v);
          cells[r][c] = fieldToCell(v);
        } else if (what < 0.8 && w > 2) {
          lines.forEach((l, i) => (lines[i] = apply(l, removeCellEdit(splitRow(l), c, i === 1))));
          cells.forEach((x) => x.splice(c, 1));
          w--;
        } else {
          lines.forEach((l, i) => (lines[i] = apply(l, addCellEdit(splitRow(l), i === 1))));
          cells.forEach((x) => x.push(""));
          w++;
        }
        const table = lines.join("\n");
        expect([0, 2, 3].map((l) => padded(lines[l], w)), table).toEqual(cells);
        expect(lezerCells(table), table).toEqual(cells.map((x) => x.filter((t) => t)));
        const read = shown(`앞\n\n${table}\n\n뒤`);
        expect([read.tables, read.rows.length], table).toEqual([1, 3]);
        expect(read.rows.map((x) => x.length), table).toEqual([w, w, w]);
      }
    }
  }, 30_000);
});

describe("adding and removing cells", () => {
  it("adds a cell at the end, --- in the delimiter row", () => {
    expect(apply("| a | b |", addCellEdit(splitRow("| a | b |"), false))).toBe("| a | b |  |");
    expect(apply("| --- | --- |", addCellEdit(splitRow("| --- | --- |"), true))).toBe("| --- | --- | --- |");
    expect(apply("a | b", addCellEdit(splitRow("a | b"), false))).toBe("a | b |  |");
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
