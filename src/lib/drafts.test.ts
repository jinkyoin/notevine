// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { dropDraft, draftToOffer, keepDraft, moveDrafts, nextGen, pruneDrafts } from "./drafts";

describe("drafts of edits that could not be saved", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("keeps a note's text per note folder", () => {
    expect(keepDraft("C:\\A", "x.md", "글", 1, 5)).toBe("kept");
    expect(draftToOffer("c:/a", "x.md", "디스크")).toEqual({ text: "글", at: 5, gen: 1 });
    expect(draftToOffer("C:\\B", "x.md", "디스크")).toBeNull();
    expect(draftToOffer("C:\\A", "y.md", "디스크")).toBeNull();
  });

  it("does not offer, and forgets, a draft the file already holds", () => {
    keepDraft("C:\\A", "x.md", "같은 글", 1, 5);
    expect(draftToOffer("C:\\A", "x.md", "같은 글")).toBeNull();
    expect(draftToOffer("C:\\A", "x.md", "다른 글")).toBeNull();
  });

  it("an older edit never replaces a newer draft", () => {
    keepDraft("C:\\A", "x.md", "새 글", 5, 1);
    expect(keepDraft("C:\\A", "x.md", "옛 글", 3, 2)).toBe("stale");
    expect(draftToOffer("C:\\A", "x.md", "")?.text).toBe("새 글");
    expect(keepDraft("C:\\A", "x.md", "더 새 글", 6, 3)).toBe("kept");
    expect(draftToOffer("C:\\A", "x.md", "")?.text).toBe("더 새 글");
  });

  it("drop forgets only a draft no newer than the saved edit", () => {
    keepDraft("C:\\A", "x.md", "글", 5, 1);
    dropDraft("C:\\A", "x.md", 4);
    expect(draftToOffer("C:\\A", "x.md", "")).not.toBeNull();
    dropDraft("C:\\A", "x.md", 5);
    expect(draftToOffer("C:\\A", "x.md", "")).toBeNull();
  });

  it("tells when the text could not be kept (storage full)", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(keepDraft("C:\\A", "x.md", "글", 1)).toBe("failed");
  });

  it("reads a broken entry as no draft", () => {
    keepDraft("C:\\A", "x.md", "글", 1, 1);
    const key = Object.keys(localStorage)[0];
    localStorage.setItem(key, "{망가짐");
    expect(draftToOffer("C:\\A", "x.md", "")).toBeNull();
  });

  it("moves drafts with a renamed note or a moved folder, in that note folder only", () => {
    keepDraft("C:\\A", "x.md", "엑스", 1, 1);
    keepDraft("C:\\A", "d/y.md", "와이", 1, 1);
    keepDraft("C:\\A", "dz.md", "그대로", 1, 1);
    keepDraft("C:\\B", "x.md", "다른 폴더", 1, 1);
    moveDrafts("c:/a", "x.md", "새.md");
    moveDrafts("C:\\A", "d", "e/d");
    expect(draftToOffer("C:\\A", "x.md", "")).toBeNull();
    expect(draftToOffer("C:\\A", "새.md", "")?.text).toBe("엑스");
    expect(draftToOffer("C:\\A", "e/d/y.md", "")?.text).toBe("와이");
    expect(draftToOffer("C:\\A", "dz.md", "")?.text).toBe("그대로");
    expect(draftToOffer("C:\\B", "x.md", "")?.text).toBe("다른 폴더");
  });

  it("prunes drafts older than the limit", () => {
    keepDraft("C:\\A", "old.md", "옛", 1, 1000);
    keepDraft("C:\\A", "new.md", "새", 1, 9000);
    pruneDrafts(5000, 10000);
    expect(draftToOffer("C:\\A", "old.md", "")).toBeNull();
    expect(draftToOffer("C:\\A", "new.md", "")?.text).toBe("새");
  });

  it("numbers edits in order, also within one millisecond", () => {
    const a = nextGen();
    const b = nextGen();
    expect(b).toBeGreaterThan(a);
  });
});
