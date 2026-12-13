// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { dropDraft, draftToOffer, keepDraft } from "./drafts";

describe("drafts of edits that could not be saved", () => {
  afterEach(() => localStorage.clear());

  it("keeps a note's text per note folder", () => {
    keepDraft("C:\\A", "x.md", "글", 5);
    expect(draftToOffer("c:/a", "x.md", "디스크")).toEqual({ text: "글", at: 5 });
    expect(draftToOffer("C:\\B", "x.md", "디스크")).toBeNull();
    expect(draftToOffer("C:\\A", "y.md", "디스크")).toBeNull();
  });

  it("does not offer, and forgets, a draft the file already holds", () => {
    keepDraft("C:\\A", "x.md", "같은 글", 5);
    expect(draftToOffer("C:\\A", "x.md", "같은 글")).toBeNull();
    expect(draftToOffer("C:\\A", "x.md", "다른 글")).toBeNull();
  });

  it("a later draft replaces the earlier one, and drop forgets it", () => {
    keepDraft("C:\\A", "x.md", "첫", 1);
    keepDraft("C:\\A", "x.md", "둘", 2);
    expect(draftToOffer("C:\\A", "x.md", "")).toEqual({ text: "둘", at: 2 });
    dropDraft("C:\\A", "x.md");
    expect(draftToOffer("C:\\A", "x.md", "")).toBeNull();
  });

  it("reads a broken entry as no draft", () => {
    keepDraft("C:\\A", "x.md", "글", 1);
    const key = Object.keys(localStorage)[0];
    localStorage.setItem(key, "{망가짐");
    expect(draftToOffer("C:\\A", "x.md", "")).toBeNull();
  });
});
