// @vitest-environment jsdom
// A board's last changes survive a note folder switch (FR-VLT-07, review of 89bcaad P1):
// with the real store, a board save still on its way when the board closes and a note editor
// takes over the flush must be written to the board's own folder before the switch opens the
// other one, never dropped. If the folder changes anyway, the changes are kept and saved as a
// copy beside the board once its folder is open again.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type TreeNode, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { clearSnapshots } from "../lib/vaultMemory";
import { CanvasView } from "./CanvasView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info = (root: string): VaultInfo => ({
  root,
  name: root.slice(root.lastIndexOf("/") + 1),
  drive: null,
  store_dir: "",
  store_on_this_pc: false,
  store_warning: null,
});
const board: TreeNode = { name: "보드.canvas", path: "보드.canvas", kind: "file", mtime: 0 } as TreeNode;

/** Every board write: which folder was open when it reached the backend, which path, what text. */
let writes: { root: string | null; path: string; text: string }[];
let held: ((v: { conflict: boolean; path: string }) => void)[];
let holdNext: number;

function fakeBackend() {
  writes = [];
  held = [];
  holdNext = 0;
  vi.spyOn(api, "openVault").mockImplementation(async (path) => info(path));
  vi.spyOn(api, "closeVault").mockResolvedValue(undefined);
  vi.spyOn(api, "recentVaults").mockResolvedValue([]);
  vi.spyOn(api, "getConfig").mockResolvedValue(DEFAULT_CONFIG);
  vi.spyOn(api, "deviceTrust").mockResolvedValue({ git: false, backup_minutes: 0, custom_css: false });
  vi.spyOn(api, "listTree").mockResolvedValue([board]);
  vi.spyOn(api, "listNotes").mockResolvedValue([]);
  vi.spyOn(api, "getWorkspace").mockResolvedValue({ open_path: null, tabs: [] });
  vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
  vi.spyOn(api, "folderExists").mockResolvedValue(true);
  vi.spyOn(api, "railList").mockResolvedValue(null);
  vi.spyOn(api, "readNote").mockResolvedValue('{"nodes":[],"edges":[]}');
  // A board made with its content (a kept board's copy) is a write too.
  vi.spyOn(api, "createCanvas").mockImplementation(async (dir, name, content) => {
    const path = `${dir ? `${dir}/` : ""}${name}.canvas`;
    if (content !== undefined) writes.push({ root: useApp.getState().vault?.root ?? null, path, text: content });
    return path;
  });
  vi.spyOn(api, "saveCanvas").mockImplementation((path, text) => {
    writes.push({ root: useApp.getState().vault?.root ?? null, path, text });
    if (holdNext > 0) {
      holdNext--;
      return new Promise((resolve) => held.push(resolve));
    }
    return Promise.resolve({ conflict: false, path });
  });
}

let host: HTMLDivElement;
let root: Root;
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const nodes = (text: string) => (JSON.parse(text) as { nodes: unknown[] }).nodes.length;
const errors = () => useApp.getState().toasts.filter((t) => t.kind === "error");

/** Adds a text card: the board has a change to save, autosaved after 0.4 s. */
async function change() {
  const add = [...host.querySelectorAll("button")].find((b) => b.title === "빈 곳을 두 번 눌러도 됩니다")!;
  await act(async () => add.click());
}

describe("board saves across a note folder switch", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    fakeBackend();
    useApp.setState({ flushEditor: async () => {} });
    await useApp.getState().openVault("C:/A");
    useApp.setState({ canvasView: "보드.canvas" });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<CanvasView path="보드.canvas" />));
    await wait(0);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    clearSnapshots();
    useApp.setState(initial, true);
    localStorage.clear(); // kept boards (lib/keptBoards)
  });

  it("writes the closed board's last change to its own folder before switching", async () => {
    // 1. A delayed board save: the autosave reached the backend and is not answered yet.
    holdNext = 1;
    await change();
    await wait(450);
    expect(writes).toHaveLength(1);
    // 2. Another change, 3. the board closes (its close saves it, after the one on its way),
    await change();
    await act(async () => root.render(<></>));
    // 4. a note editor opens and takes over the flush,
    useApp.getState().setFlushEditor(async () => {});
    // 5. and the folder switches.
    const switching = useApp.getState().switchVault("C:/B");
    await wait(50);
    await act(async () => held.shift()!({ conflict: false, path: "보드.canvas" }));
    expect(await act(() => switching)).toBe(true);

    expect(useApp.getState().vault?.root).toBe("C:/B");
    expect(writes.map((w) => [w.root, w.path])).toEqual([
      ["C:/A", "보드.canvas"],
      ["C:/A", "보드.canvas"],
    ]);
    expect(nodes(writes[1].text)).toBe(2);
    expect(errors()).toEqual([]);
  });

  it("keeps changes the board's folder could not take and saves them there as a copy later", async () => {
    holdNext = 1;
    await change();
    await wait(450);
    await change();
    await act(async () => root.render(<></>));
    // The folder changes while the first save is on its way (not through switchVault).
    await act(async () => useApp.setState({ vault: { ...useApp.getState().vault!, root: "C:/B" } }));
    await act(async () => held.shift()!({ conflict: false, path: "보드.canvas" }));
    await wait(0);

    // Nothing of folder A's board is written into folder B; the user is told, and may copy it.
    expect(writes.filter((w) => w.root === "C:/B")).toEqual([]);
    const [told] = errors();
    expect(told.message).toContain("C:/A");
    expect(told.action?.label).toBe("내용 복사");

    // Folder A opens again: the kept changes go to a new board beside the original.
    await act(async () => useApp.setState({ vault: { ...useApp.getState().vault!, root: "C:/A" } }));
    await wait(0);
    const copy = writes[writes.length - 1];
    expect(copy.root).toBe("C:/A");
    expect(copy.path).toMatch(/^보드 \(저장 못 한 변경 .+\)\.canvas$/);
    expect(nodes(copy.text)).toBe(2);
    expect(api.createCanvas).toHaveBeenCalledWith("", expect.stringMatching(/^보드 \(저장 못 한 변경 /), copy.text);
  });
});
