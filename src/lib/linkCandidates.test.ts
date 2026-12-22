// 연결 후보 모아 보기(SCR-32, FR-LNK-10)의 묶기: 겹치는 이름, 흔한 말, 범위, 같은 줄의 위치.
import { describe, expect, it } from "vitest";
import type { Mention, NoteRef } from "../api";
import { COMMON, groupCandidates, linkable, moved } from "./linkCandidates";

const note = (path: string, aliases?: string[]): NoteRef => ({ path, title: path.split("/").pop()!.replace(/\.md$/, ""), aliases });
const m = (path: string, line: number, at: number, text: string, link = `[[${text}]]`): Mention => ({ path, title: path, line, at, text, link, before: "", after: "" });

describe("groupCandidates", () => {
  it("groups by the note, and leaves out places outside the folder, guides and templates", () => {
    const found = new Map([["일/KYWA.md", [m("일/회의.md", 1, 0, "KYWA"), m("다른/a.md", 1, 0, "KYWA"), m("일/_안내.md", 1, 0, "KYWA"), m("양식/t.md", 1, 0, "KYWA")]]]);
    const notes = [note("일/KYWA.md")];
    expect(groupCandidates(notes, found, "일", "양식")[0].places.map((p) => p.path)).toEqual(["일/회의.md"]);
    expect(groupCandidates(notes, found, "", "양식")[0].places.map((p) => p.path)).toEqual(["다른/a.md", "일/회의.md"]);
    expect(linkable("일정/a.md", "일", "")).toBe(false);
  });

  it("asks which note when notes share a name, also through an alias", () => {
    const a = "가/회의록.md";
    const b = "나/기록.md";
    const found = new Map([
      [a, [m("x.md", 1, 0, "회의록", "[[가/회의록|회의록]]")]],
      [b, [m("x.md", 1, 0, "회의록", "[[기록|회의록]]")]],
    ]);
    const [g, ...rest] = groupCandidates([note(a), note(b, ["회의록"])], found, "", "");
    expect(rest).toEqual([]);
    expect(g).toMatchObject({ doubt: "same", targets: [a, b] });
    expect(g.places).toHaveLength(1);
    expect(g.places[0].to.get(b)!.link).toBe("[[기록|회의록]]");
  });

  it("marks everyday words and dates, listed after the sure ones", () => {
    const found = new Map([
      ["개요.md", Array.from({ length: COMMON + 1 }, (_, i) => m("x.md", i + 1, 0, "개요"))],
      ["2026-12-22.md", [m("x.md", 50, 0, "2026-12-22")]],
      ["KYWA.md", [m("x.md", 60, 0, "KYWA")]],
    ]);
    expect(groupCandidates([...found.keys()].map((p) => note(p)), found, "", "").map((g) => [g.name, g.doubt])).toEqual([
      ["KYWA", null],
      ["2026-12-22", "number"],
      ["개요", "common"],
    ]);
  });

  it("keeps the longer name where one is inside another", () => {
    const found = new Map([
      ["진흥원.md", [m("x.md", 1, 0, "진흥원"), m("x.md", 2, 0, "진흥원")]],
      ["진흥원 사업.md", [m("x.md", 1, 0, "진흥원 사업")]],
    ]);
    const groups = groupCandidates([...found.keys()].map((p) => note(p)), found, "", "");
    expect(groups.map((g) => [g.name, g.places.map((p) => p.line)])).toEqual([
      ["진흥원", [2]],
      ["진흥원 사업", [1]],
    ]);
  });
});

it("moved: links put in earlier on the line shift the byte offset", () => {
  const done = [m("x.md", 1, 0, "가", "[[나|가]]"), m("x.md", 2, 0, "가"), m("x.md", 1, 90, "가")];
  expect(moved(m("x.md", 1, 10, "KYWA"), done).at).toBe(10 + 8);
});
