// @vitest-environment jsdom
// Late board saves (NFR-REL-02, FR-VLT-07): a save answered after the folder changed must not
// move another folder's board of the same name to this board's copy, and a flush waits for a
// save still on its way.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Flush = () => Promise<void>;

const mocks = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  readNote: vi.fn(),
  saveCanvas: vi.fn(),
  toast: vi.fn(),
  openCanvas: vi.fn(),
  refreshTree: vi.fn(),
  flush: null as null | (() => Promise<void>),
}));

vi.mock("../api", () => ({
  api: { readNote: mocks.readNote, saveCanvas: mocks.saveCanvas },
  errorMessage: (e: unknown) => String(e),
}));
vi.mock("../store", () => {
  const getState = () => mocks.state;
  return { useApp: Object.assign((select: (s: object) => unknown) => select(getState()), { getState }) };
});
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));

import { CanvasView } from "./CanvasView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

/** Answers a save only when the test says so. */
function heldSave() {
  let answer!: (v: { conflict: boolean; path: string }) => void;
  mocks.saveCanvas.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
  return (v: { conflict: boolean; path: string }) => act(async () => answer(v));
}

/** Lets a save that was started reach the backend. */
async function sent() {
  await act(async () => {});
  expect(mocks.saveCanvas).toHaveBeenCalled();
}

async function showBoard(path: string) {
  await act(async () => root.render(<CanvasView path={path} />));
  await act(async () => {});
}

/** Adds a text card: the board has a change to save. */
async function change() {
  const add = [...host.querySelectorAll("button")].find((b) => b.title === "빈 곳을 두 번 눌러도 됩니다")!;
  await act(async () => add.click());
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.flush = null;
  mocks.state = {
    vault: { root: "C:\\A" },
    canvasView: "보드.canvas",
    switchLocked: false,
    notes: [],
    tree: [],
    recent: [],
    savedSeq: 0,
    openPath: null,
    toast: mocks.toast,
    openCanvas: mocks.openCanvas,
    refreshTree: mocks.refreshTree.mockResolvedValue(undefined),
    closeCanvas: vi.fn(),
    openSplit: vi.fn(),
    openAttachment: vi.fn(),
    followLink: vi.fn(),
    setFlushEditor: (fn: Flush) => (mocks.flush = fn),
  };
  mocks.readNote.mockResolvedValue('{"nodes":[],"edges":[]}');
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("canvas late save", () => {
  it("does not move another folder's board of the same name to the copy", async () => {
    await showBoard("보드.canvas");
    // Held before the change: whichever save reaches the backend first (the 0.4 s autosave on
    // a slow machine, or the flush) is the one held.
    const answer = heldSave();
    await change();
    const saving = mocks.flush!();
    await sent();
    // The folder changed while the save was on its way; the other folder has a board of the same name.
    mocks.state.vault = { root: "C:\\B" };
    await answer({ conflict: true, path: "보드 (충돌).canvas" });
    await act(async () => saving);

    expect(mocks.openCanvas).not.toHaveBeenCalled();
    expect(mocks.refreshTree).not.toHaveBeenCalled();
    const [message, kind, action] = mocks.toast.mock.calls[0];
    expect(message).toContain("C:\\A");
    expect(message).toContain("보드 (충돌).canvas");
    expect(kind).toBe("error");
    expect(action).toBeUndefined();
  });

  it("moves the board shown in the same folder to the copy", async () => {
    await showBoard("보드.canvas");
    // Held before the change: whichever save reaches the backend first (the 0.4 s autosave on
    // a slow machine, or the flush) is the one held.
    const answer = heldSave();
    await change();
    const saving = mocks.flush!();
    await sent();
    await answer({ conflict: true, path: "보드 (충돌).canvas" });
    await act(async () => saving);

    expect(mocks.refreshTree).toHaveBeenCalled();
    expect(mocks.openCanvas).toHaveBeenCalledWith("보드 (충돌).canvas");
  });

  it("does not move a board shown again since the save started", async () => {
    await showBoard("보드.canvas");
    // Held before the change: whichever save reaches the backend first (the 0.4 s autosave on
    // a slow machine, or the flush) is the one held.
    const answer = heldSave();
    await change();
    const saving = mocks.flush!();
    await sent();
    // The board closes and the same path is shown again by a new view.
    await act(async () => root.render(<></>));
    await showBoard("보드.canvas");
    await answer({ conflict: true, path: "보드 (충돌).canvas" });
    await act(async () => saving);

    expect(mocks.openCanvas).not.toHaveBeenCalled();
  });

  it("a flush waits for a save still on its way", async () => {
    await showBoard("보드.canvas");
    // Held before the change: whichever save reaches the backend first (the 0.4 s autosave on
    // a slow machine, or the flush) is the one held.
    const answer = heldSave();
    await change();
    void mocks.flush!();
    await sent();
    // Nothing is left unsaved, but the save above has not been answered: a folder switch's flush waits.
    let flushed = false;
    const second = mocks.flush!().then(() => (flushed = true));
    await act(async () => {});
    expect(flushed).toBe(false);
    await answer({ conflict: false, path: "보드.canvas" });
    await act(async () => second);
    expect(flushed).toBe(true);
  });

  it("a flush after the board closed still waits for its last save", async () => {
    await showBoard("보드.canvas");
    // Held before the change: whichever save reaches the backend first (the 0.4 s autosave on
    // a slow machine, or the flush) is the one held.
    const answer = heldSave();
    await change();
    // Closing the board saves what is left; the flush registered on close waits for it.
    await act(async () => root.render(<></>));
    await sent();
    let flushed = false;
    const after = mocks.flush!().then(() => (flushed = true));
    await act(async () => {});
    expect(flushed).toBe(false);
    await answer({ conflict: false, path: "보드.canvas" });
    await act(async () => after);
    expect(flushed).toBe(true);
  });
});
