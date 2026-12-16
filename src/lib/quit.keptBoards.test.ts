// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQuit, flushBeforeQuit } from "./quit";
import { dropKeptBoard, keepBoard, keptBoardsOf } from "./keptBoards";

// A board kept only in memory (app data refused it) is lost when the app quits (FR-VLT-07):
// the quit asks first, as for a note that could not be saved.
function quitWith(confirmDiscard: () => Promise<boolean>) {
  const d = {
    flush: () => flushBeforeQuit({ flushEditor: async () => true, savesSettled: async () => {} }),
    unsaved: () => false,
    lockInput: () => {},
    locked: vi.fn(() => false),
    confirmDiscard: vi.fn(confirmDiscard),
    holdLocked: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
  };
  return { d, quit: createQuit(d) };
}

function keepInMemoryOnly() {
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("full");
  });
  expect(keepBoard("C:/A", "x.canvas", "{}")).toBe("memory");
  setItem.mockRestore();
}

describe("quitting with a board kept only in memory", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of keptBoardsOf("C:/A")) dropKeptBoard(k.id);
    localStorage.clear();
  });

  it("asks, and stays open when the user cancels", async () => {
    keepInMemoryOnly();
    const { d, quit } = quitWith(async () => false);
    expect(await quit()).toBe("held");
    expect(d.confirmDiscard).toHaveBeenCalledOnce();
    expect(d.destroy).not.toHaveBeenCalled();
    expect(keptBoardsOf("C:/A")).toHaveLength(1);
  });

  it("quits when the user chooses to discard", async () => {
    keepInMemoryOnly();
    const { d, quit } = quitWith(async () => true);
    expect(await quit()).toBe("quit");
    expect(d.confirmDiscard).toHaveBeenCalledOnce();
    expect(d.destroy).toHaveBeenCalledOnce();
  });

  it("quits without asking when the board is in app data", async () => {
    expect(keepBoard("C:/A", "x.canvas", "{}")).toBe("kept");
    const { d, quit } = quitWith(async () => false);
    expect(await quit()).toBe("quit");
    expect(d.confirmDiscard).not.toHaveBeenCalled();
  });
});
