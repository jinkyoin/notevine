import { describe, expect, it } from "vitest";
import { nextAfterClose, railLabel, samePath } from "./rail";

describe("note folder rail rules", () => {
  it("shows the first two letters of the folder name, without spaces", () => {
    expect(railLabel("회사 노트")).toBe("회사");
    expect(railLabel("A 프로젝트")).toBe("A프");
    expect(railLabel("  notes")).toBe("No");
    expect(railLabel("가")).toBe("가");
    expect(railLabel("")).toBe("?");
    expect(railLabel("  ")).toBe("?");
  });

  it("counts an emoji or a decomposed Hangul syllable as one letter", () => {
    expect(railLabel("📘 공부")).toBe("📘공");
    expect(railLabel("👨‍👩‍👧 가족")).toBe("👨‍👩‍👧가");
    expect(railLabel("🇰🇷 여행")).toBe("🇰🇷여");
    expect(railLabel("❤️ 기록")).toBe("❤️기");
    expect(railLabel("회사 노트".normalize("NFD"))).toBe("회사");
  });

  it("after closing goes below first, then above", () => {
    expect(nextAfterClose(["a", "b", "c", "d"], "b")).toEqual(["c", "d", "a"]);
    expect(nextAfterClose(["a", "b", "c"], "c")).toEqual(["b", "a"]);
    expect(nextAfterClose(["a"], "a")).toEqual([]);
  });

  it("compares paths ignoring case and slash direction", () => {
    expect(samePath("C:\\Notes\\A", "c:/notes/a")).toBe(true);
    expect(samePath("C:\\Notes\\A", "C:\\Notes\\B")).toBe(false);
  });
});
