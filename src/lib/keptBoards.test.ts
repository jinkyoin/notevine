// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { copyName, dropKeptBoard, keepBoard, keptBoardsOf, saveKeptBoards, type RecoverDeps } from "./keptBoards";

const at = new Date(2026, 11, 14, 9, 5).getTime();

function deps(create: RecoverDeps["create"], open = () => true) {
  const saved: string[] = [];
  const failed: unknown[] = [];
  return { saved, failed, deps: { create, isOpen: open, saved: (p: string) => void saved.push(p), failed: (e: unknown) => void failed.push(e) } };
}

describe("board changes kept in app data", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of keptBoardsOf("C:/A")) dropKeptBoard(k.id);
    localStorage.clear();
  });

  it("keeps them per note folder, oldest first", () => {
    expect(keepBoard("C:\\A", "보드/계획.canvas", "{2}", at + 1)).toBe("kept");
    keepBoard("C:/A", "x.canvas", "{1}", at);
    keepBoard("C:/B", "x.canvas", "{b}", at);
    expect(keptBoardsOf("c:/a").map((k) => k.text)).toEqual(["{1}", "{2}"]);
    expect(copyName({ path: "보드/계획.canvas", at })).toEqual({ dir: "보드", name: "계획 (저장 못 한 변경 2026-12-14 0905)" });
  });

  it("forgets one only after its copy is made, under the next free number", async () => {
    keepBoard("C:/A", "x.canvas", '{"nodes":[]}', at);
    const tried: string[] = [];
    const r = deps(async (_dir, name, text) => {
      tried.push(name);
      expect(text).toBe('{"nodes":[]}');
      if (tried.length === 1) throw { code: "already_exists" };
      return `${name}.canvas`;
    });
    await saveKeptBoards("C:/A", r.deps);
    expect(tried).toEqual(["x (저장 못 한 변경 2026-12-14 0905)", "x (저장 못 한 변경 2026-12-14 0905) 2"]);
    expect(r.saved).toEqual(["x (저장 못 한 변경 2026-12-14 0905) 2.canvas"]);
    expect(keptBoardsOf("C:/A")).toEqual([]);
  });

  it("stays kept when the copy fails or the folder is no longer open", async () => {
    keepBoard("C:/A", "x.canvas", "{}", at);
    const failing = deps(async () => Promise.reject({ code: "io" }));
    await saveKeptBoards("C:/A", failing.deps);
    expect(failing.failed).toEqual([{ code: "io" }]);
    const closed = deps(vi.fn(async () => "x.canvas"), () => false);
    await saveKeptBoards("C:/A", closed.deps);
    expect(closed.deps.create).not.toHaveBeenCalled();
    expect(keptBoardsOf("C:/A")).toHaveLength(1);
  });

  it("keeps one in memory when app data refuses it", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    expect(keepBoard("C:/A", "x.canvas", "{}", at)).toBe("memory");
    expect(keptBoardsOf("C:/A")).toHaveLength(1);
  });
});
