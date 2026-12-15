// @vitest-environment jsdom
// 메모리에만 남은 편집 글을 다시 보관할 때(P6, NFR-REL-01), 같은 노트의 다른 복구본을 덮으면 안 된다.
// 같은 노트에 내용이 다른 글이 여럿이면 각각 따로(추가 보관본) 남고, 노트를 열 때 하나씩 제안된다.
import { afterEach, describe, expect, it } from "vitest";
import { draftToOffer, extraDrafts, keepDraft, nextGen } from "./drafts";
import { forgetUnkept, hasUnkept, holdUnkept, keepAgain, unkeptList } from "./emergency";

const ROOT = "C:/A";
const PATH = "노트.md";
const DISK = "디스크 글";

/** Every text app data holds for the note: its draft and the ones kept beside it. */
function storedTexts(): string[] {
  const main = draftToOffer(ROOT, PATH, DISK)?.text;
  return [...(main === undefined ? [] : [main]), ...extraDrafts(ROOT, PATH).map((e) => e.draft.text)].sort();
}

describe("keeping texts held in memory again", () => {
  afterEach(() => {
    unkeptList().forEach(forgetUnkept);
    localStorage.clear();
  });

  it.each([
    ["the earlier first", ["예전 글 A", "나중 글 B"]],
    ["the later first", ["나중 글 B", "예전 글 A"]],
  ])("keeps two different texts of one note apart (%s)", (_, order) => {
    const a = holdUnkept({ root: ROOT, path: PATH, text: "예전 글 A" });
    const b = holdUnkept({ root: ROOT, path: PATH, text: "나중 글 B" });
    const byText = { "예전 글 A": a, "나중 글 B": b } as Record<string, typeof a>;
    for (const t of order) expect(keepAgain(byText[t])).toBe(true);
    expect(hasUnkept()).toBe(false);
    expect(storedTexts()).toEqual(["나중 글 B", "예전 글 A"]);
  });

  it("does not replace a draft the note already has", () => {
    expect(keepDraft(ROOT, PATH, "이미 있던 초안", nextGen())).toBe("kept");
    const a = holdUnkept({ root: ROOT, path: PATH, text: "예전 글 A" });
    expect(keepAgain(a)).toBe(true);
    expect(draftToOffer(ROOT, PATH, DISK)?.text).toBe("이미 있던 초안");
    expect(storedTexts()).toEqual(["예전 글 A", "이미 있던 초안"]);
  });

  it("is not kept twice when app data already holds the same text", () => {
    expect(keepDraft(ROOT, PATH, "같은 글", nextGen())).toBe("kept");
    const a = holdUnkept({ root: ROOT, path: PATH, text: "같은 글" });
    expect(keepAgain(a)).toBe(true);
    expect(storedTexts()).toEqual(["같은 글"]);
  });

  it("stays in memory when app data refuses it, and nothing kept before is touched", () => {
    expect(keepDraft(ROOT, PATH, "이미 있던 초안", nextGen())).toBe("kept");
    const a = holdUnkept({ root: ROOT, path: PATH, text: "예전 글 A" });
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    try {
      expect(keepAgain(a)).toBe(false);
    } finally {
      Storage.prototype.setItem = setItem;
    }
    expect(unkeptList()).toEqual([a]);
    expect(storedTexts()).toEqual(["이미 있던 초안"]);
  });
});
