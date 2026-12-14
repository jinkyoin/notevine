import { describe, expect, it, vi } from "vitest";
import { conflictName, saveConflictCopy } from "./noteConflict";

const at = new Date(2026, 11, 14, 9, 5);

describe("conflictName", () => {
  it("names the copy beside the note like the backend's conflict copies", () => {
    expect(conflictName("폴더/노트.md", at)).toEqual({ dir: "폴더", name: "노트 (충돌 2026-12-14 0905)" });
    expect(conflictName("노트.MD", at)).toEqual({ dir: "", name: "노트 (충돌 2026-12-14 0905)" });
  });
});

describe("saveConflictCopy", () => {
  it("tries the next number while the name is taken", async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce({ code: "already_exists" })
      .mockImplementation(async (dir: string, name: string) => `${dir}/${name}.md`);
    expect(await saveConflictCopy("a/노트.md", "글", create, at)).toBe("a/노트 (충돌 2026-12-14 0905) 2.md");
    expect(create).toHaveBeenNthCalledWith(1, "a", "노트 (충돌 2026-12-14 0905)", "글");
  });

  it("gives up on any other error", async () => {
    const create = vi.fn().mockRejectedValue({ code: "io" });
    await expect(saveConflictCopy("노트.md", "글", create, at)).rejects.toEqual({ code: "io" });
    expect(create).toHaveBeenCalledTimes(1);
  });
});
