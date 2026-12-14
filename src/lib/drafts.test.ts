// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { dropDraft, dropExtraDraft, draftToOffer, extraDrafts, keepDraft, moveDrafts, nextGen, pruneDrafts, retryDraftMoves } from "./drafts";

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
    expect(moveDrafts("c:/a", "x.md", "새.md")).toEqual({ failed: [] });
    expect(moveDrafts("C:\\A", "d", "e/d")).toEqual({ failed: [] });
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

  it("keeps the draft where it was when the move cannot be written, and moves it on a later run", () => {
    keepDraft("C:\\A", "x.md", "엑스", 1, 1);
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(moveDrafts("C:\\A", "x.md", "새.md")).toEqual({ failed: ["x.md"] });
    expect(draftToOffer("C:\\A", "x.md", "")?.text).toBe("엑스");
    expect(draftToOffer("C:\\A", "새.md", "")).toBeNull();
    setItem.mockRestore();
    // The failed move is remembered (here: storage was full, so retried from what the caller passes on).
    retryDraftMoves([{ root: "C:\\A", from: "x.md", to: "새.md" }]);
    expect(draftToOffer("C:\\A", "x.md", "")).toBeNull();
    expect(draftToOffer("C:\\A", "새.md", "")?.text).toBe("엑스");
  });

  it("remembers a failed move and retries it on the next run", () => {
    keepDraft("C:\\A", "x.md", "엑스", 1, 1);
    const real = Storage.prototype.setItem;
    // Only the draft's new place fails; the small note about the move can be written.
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.includes("새.md") && k.startsWith("notevine.draft:")) throw new DOMException("full", "QuotaExceededError");
      real.call(this, k, v);
    });
    expect(moveDrafts("C:\\A", "x.md", "새.md").failed).toEqual(["x.md"]);
    setItem.mockRestore();
    retryDraftMoves();
    expect(draftToOffer("C:\\A", "새.md", "")?.text).toBe("엑스");
    expect(draftToOffer("C:\\A", "x.md", "")).toBeNull();
  });

  it("keeps both drafts when the note moves onto a name that has one", () => {
    keepDraft("C:\\A", "a.md", "에이", 1, 1);
    keepDraft("C:\\A", "b.md", "지운 비의 글", 9, 2);
    expect(moveDrafts("C:\\A", "a.md", "b.md")).toEqual({ failed: [] });
    expect(draftToOffer("C:\\A", "b.md", "")?.text).toBe("지운 비의 글");
    const extra = extraDrafts("C:\\A", "b.md");
    expect(extra.map((e) => e.draft.text)).toEqual(["에이"]);
    expect(draftToOffer("C:\\A", "a.md", "")).toBeNull();
    // A second one onto the same name is kept too, and extras move with their note.
    keepDraft("C:\\A", "c.md", "씨", 1, 3);
    moveDrafts("C:\\A", "c.md", "b.md");
    moveDrafts("C:\\A", "b.md", "d/b.md");
    expect(draftToOffer("C:\\A", "d/b.md", "")?.text).toBe("지운 비의 글");
    expect(extraDrafts("C:\\A", "d/b.md").map((e) => e.draft.text).sort()).toEqual(["씨", "에이"]);
    dropExtraDraft(extraDrafts("C:\\A", "d/b.md")[0].key);
    expect(extraDrafts("C:\\A", "d/b.md")).toHaveLength(1);
  });

  it("a remembered move follows the note when it moves again before the retry", () => {
    keepDraft("C:\\A", "x.md", "엑스", 1, 1);
    const real = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.includes("y.md") && k.startsWith("notevine.draft:")) throw new DOMException("full", "QuotaExceededError");
      real.call(this, k, v);
    });
    moveDrafts("C:\\A", "x.md", "y.md");
    setItem.mockRestore();
    moveDrafts("C:\\A", "y.md", "z.md"); // the note moves on; its draft is still under x.md
    retryDraftMoves();
    expect(draftToOffer("C:\\A", "z.md", "")?.text).toBe("엑스");
  });
});
