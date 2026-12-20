import { describe, expect, it } from "vitest";
import type { NoteRef } from "../api";
import { noteExists } from "../editor/wikilinks";
import { aliasLinkText, isAlias, looksLikeFile, matchAliases, order, resolveBare } from "./aliases";

const kywa: NoteRef = { path: "기관/한국청소년활동진흥원.md", title: "한국청소년활동진흥원", aliases: ["KYWA", "진흥원"] };
const other: NoteRef = { path: "다른/깊은/진흥.md", title: "진흥", aliases: ["진흥원"] };
const plain: NoteRef = { path: "회의.md", title: "회의" };

describe("aliases", () => {
  it("a bare name opens the file name first, then an alias, shallow folders first", () => {
    const notes = [kywa, other, plain];
    expect(resolveBare(notes, "kywa")?.path).toBe(kywa.path);
    expect(resolveBare(notes, "진흥원")?.path).toBe(kywa.path); // 1 folder beats 2
    expect(resolveBare(notes, "회의")?.path).toBe(plain.path);
    expect(resolveBare(notes, "없음")).toBeNull();
    expect(resolveBare(notes, "기관/KYWA")).toBeNull();
    const named: NoteRef = { path: "깊이/더/KYWA.md", title: "KYWA" };
    expect(resolveBare([kywa, named], "KYWA")?.path).toBe(named.path); // a file name wins
  });

  it("aliases count as existing link targets", () => {
    expect(isAlias([kywa], "kywa")).toBe(true);
    expect(noteExists([kywa, plain], "KYWA")).toBe(true);
    expect(noteExists([kywa, plain], "없음")).toBe(false);
  });

  it("matches what is typed after [[", () => {
    const hits = matchAliases([kywa, other, plain], "진흥");
    expect(hits.map((h) => [h.note.path, h.alias, h.score])).toEqual([
      [kywa.path, "진흥원", 0],
      [other.path, "진흥원", 0],
    ]);
    expect(matchAliases([kywa], "")).toEqual([]);
    expect(matchAliases([kywa], "yw").map((h) => h.score)).toEqual([1]);
  });

  it("writes the alias alone only when it opens that note", () => {
    const notes = [kywa, other, plain];
    expect(aliasLinkText(notes, kywa, "KYWA")).toBe("KYWA");
    // 진흥원 opens kywa, so choosing it for the other note pins the note.
    expect(aliasLinkText(notes, other, "진흥원")).toBe("진흥|진흥원");
    const twin: NoteRef = { path: "진흥.md", title: "진흥" };
    expect(aliasLinkText([...notes, twin], other, "진흥원")).toBe("다른/깊은/진흥|진흥원");
  });

  // Review fix (P2): the same order as Index::resolve's SQL, which counts characters, not UTF-8 bytes.
  it("ranks same names by characters, as SQLite length() does", () => {
    // 가/정식.md: 7 characters, 9 bytes. ab/정식.md: 8 characters, 8 bytes. SQLite picks 가/정식.md.
    const winner: NoteRef = { path: "가/정식.md", title: "정식", aliases: ["shared"] };
    const loser: NoteRef = { path: "ab/정식.md", title: "정식", aliases: ["shared"] };
    const notes = [loser, winner];
    expect(resolveBare(notes, "정식")?.path).toBe(winner.path);
    expect(resolveBare(notes, "shared")?.path).toBe(winner.path);
    expect(aliasLinkText(notes, winner, "shared")).toBe("shared");
    expect(aliasLinkText(notes, loser, "shared")).toBe("ab/정식|shared");
    // A third note with the alias: choosing it for the loser names the loser's path, not the title another note wins.
    const third: NoteRef = { path: "root.md", title: "root", aliases: ["shared"] };
    expect(aliasLinkText([...notes, third], loser, "shared")).toBe("ab/정식|shared");
    // Code points, not UTF-16 units: an emoji is one character and sorts after U+FF21, as in SQLite.
    expect(order("😀.md", "Ａ.md")).toBeGreaterThan(0);
    expect(order("Ａ.md", "😀.md")).toBeLessThan(0);
  });

  // Review fix (P2): `[[Node.js]]` opened as an attachment.
  it("writes a dotted alias with the note name in front", () => {
    const note: NoteRef = { path: "프레임워크.md", title: "프레임워크", aliases: ["Node.js", "ASP.NET"] };
    expect(aliasLinkText([note], note, "Node.js")).toBe("프레임워크|Node.js");
    expect(aliasLinkText([note], note, "ASP.NET")).toBe("프레임워크|ASP.NET");
    const dotted: NoteRef = { path: "Vue.js.md", title: "Vue.js", aliases: ["뷰"] };
    expect(aliasLinkText([dotted], dotted, "뷰")).toBe("뷰");
    const both: NoteRef = { path: "Vue.js.md", title: "Vue.js", aliases: ["vue.JS2"] };
    expect(aliasLinkText([both], both, "vue.JS2")).toBe("Vue.js.md|vue.JS2");
    expect([looksLikeFile("견적서.xlsx"), looksLikeFile("회의.md"), looksLikeFile("회의")]).toEqual([true, false, false]);
  });
});
