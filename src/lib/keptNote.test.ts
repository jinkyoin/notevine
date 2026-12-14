// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { takeOutKept } from "./keptNote";
import { extraDrafts, keepDraft, moveDrafts } from "./drafts";

/** A pretend note folder: createNote fails like the backend when the name is taken. */
function folder(existing: string[] = []) {
  const notes = new Set(existing);
  const create = async (name: string, text: string) => {
    const file = `${name}.md`;
    if (notes.has(file)) throw { code: "already_exists", message: `같은 이름이 이미 있습니다: ${file}` };
    notes.add(file);
    contents.set(file, text);
    return file;
  };
  const contents = new Map<string, string>();
  return { create, notes, contents };
}

/** Two texts kept beside b.md, kept in the same second (a and c moved onto b). */
function twoExtrasSameSecond() {
  keepDraft("D:/v", "b.md", "비", 9, 1000);
  keepDraft("D:/v", "a.md", "에이", 1, 1000);
  keepDraft("D:/v", "c.md", "씨", 2, 1000);
  moveDrafts("D:/v", "a.md", "b.md");
  moveDrafts("D:/v", "c.md", "b.md");
  return extraDrafts("D:/v", "b.md");
}

describe("taking a kept text out as a new note", () => {
  afterEach(() => localStorage.clear());

  it("takes out several texts kept in the same second, each under its own name", async () => {
    const f = folder();
    const extras = twoExtrasSameSecond();
    expect(extras).toHaveLength(2);
    const made = [];
    for (const e of extras) made.push(await takeOutKept(e, "b (보관한 글) 19700101-000001", f.create));
    expect(made).toEqual(["b (보관한 글) 19700101-000001.md", "b (보관한 글) 19700101-000001 2.md"]);
    expect([...f.contents.values()]).toEqual(["에이", "씨"]);
    expect(extraDrafts("D:/v", "b.md")).toHaveLength(0);
  });

  it("goes to the next name when the name is already taken", async () => {
    const f = folder(["보관.md", "보관 2.md"]);
    const [e] = twoExtrasSameSecond();
    expect(await takeOutKept(e, "보관", f.create)).toBe("보관 3.md");
  });

  it("keeps the text when the note cannot be made for another reason", async () => {
    const [e] = twoExtrasSameSecond();
    const failing = async () => {
      throw { code: "io", message: "디스크 오류" };
    };
    await expect(takeOutKept(e, "보관", failing)).rejects.toMatchObject({ code: "io" });
    expect(extraDrafts("D:/v", "b.md")).toHaveLength(2);
  });

  it("gives up, keeping the text, when every numbered name is taken", async () => {
    const f = folder(["보관.md", ...Array.from({ length: 49 }, (_, i) => `보관 ${i + 2}.md`)]);
    const [e] = twoExtrasSameSecond();
    await expect(takeOutKept(e, "보관", f.create)).rejects.toMatchObject({ code: "already_exists" });
    expect(extraDrafts("D:/v", "b.md")).toHaveLength(2);
  });
});
