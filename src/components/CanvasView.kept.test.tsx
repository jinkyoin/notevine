// @vitest-environment jsdom
// Board changes kept because their note folder was no longer open (FR-VLT-07) survive a quit
// (review of 3daaa4a P1): they are kept in app data, not only in memory, and saved as a copy
// beside the board when that folder opens again, also after a restart. A copy that could not be
// saved stays kept; a folder switch waits for the copy being saved.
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

type Api = typeof api;
const info = (root: string): VaultInfo => ({
  root,
  name: root.slice(root.lastIndexOf("/") + 1),
  drive: null,
  store_dir: "",
  store_on_this_pc: false,
  store_warning: null,
});
const board: TreeNode = { name: "보드.canvas", path: "보드.canvas", kind: "file", mtime: 0 } as TreeNode;

/** Every board written (saved or made with its content): open folder, path, text. */
let writes: { root: string | null; path: string; text: string }[];
let held: ((v: { conflict: boolean; path: string }) => void)[];
let holdNext: number;
/** What making a board does next: fail with an error, or wait to be let go. */
let createFails: unknown;
let createHeld: (() => void)[];
let holdCreate: number;

function fakeBackend(a: Api, rootOf: () => string | null) {
  writes = [];
  held = [];
  holdNext = 0;
  createFails = null;
  createHeld = [];
  holdCreate = 0;
  vi.spyOn(a, "openVault").mockImplementation(async (path) => info(path));
  vi.spyOn(a, "closeVault").mockResolvedValue(undefined);
  vi.spyOn(a, "recentVaults").mockResolvedValue([]);
  vi.spyOn(a, "getConfig").mockResolvedValue(DEFAULT_CONFIG);
  vi.spyOn(a, "deviceTrust").mockResolvedValue({ git: false, backup_minutes: 0, custom_css: false });
  vi.spyOn(a, "listTree").mockResolvedValue([board]);
  vi.spyOn(a, "listNotes").mockResolvedValue([]);
  vi.spyOn(a, "getWorkspace").mockResolvedValue({ open_path: null, tabs: [] });
  vi.spyOn(a, "setWorkspace").mockResolvedValue(undefined);
  vi.spyOn(a, "folderExists").mockResolvedValue(true);
  vi.spyOn(a, "railList").mockResolvedValue(null);
  vi.spyOn(a, "readNote").mockResolvedValue('{"nodes":[],"edges":[]}');
  const create = async (dir: string, name?: string, content?: string) => {
    if (holdCreate > 0) {
      holdCreate--;
      await new Promise<void>((r) => createHeld.push(r));
    }
    if (createFails) throw createFails;
    const path = `${dir ? `${dir}/` : ""}${name}.canvas`;
    writes.push({ root: rootOf(), path, text: content ?? '{"nodes":[],"edges":[]}' });
    return path;
  };
  vi.spyOn(a, "createCanvas").mockImplementation(create as Api["createCanvas"]);
  vi.spyOn(a, "saveCanvas").mockImplementation((path, text) => {
    writes.push({ root: rootOf(), path, text });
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
const COPY = /^보드 \(저장 못 한 변경 .+\)\.canvas$/;
const copies = () => writes.filter((w) => COPY.test(w.path));

/** Adds a text card: the board has a change to save, autosaved after 0.4 s. */
async function change() {
  const add = [...host.querySelectorAll("button")].find((b) => b.title === "빈 곳을 두 번 눌러도 됩니다")!;
  await act(async () => add.click());
}

/**
 * Folder A's board gets two cards; the second can't be written because the folder changed to B
 * while the first save was on its way: the board's changes are kept.
 */
async function keepAChanges() {
  holdNext = 1;
  await change();
  await wait(450);
  await change();
  await act(async () => root.render(<></>));
  await act(async () => useApp.setState({ vault: { ...useApp.getState().vault!, root: "C:/B" } }));
  await act(async () => held.shift()!({ conflict: false, path: "보드.canvas" }));
  await wait(0);
  expect(writes.filter((w) => w.root === "C:/B")).toEqual([]);
}

/** The app is quit and started again: every module (and its memory) is new, app data stays. */
async function restart() {
  vi.restoreAllMocks();
  vi.resetModules();
  const fresh = (await import("../api")).api;
  const store = await import("../store");
  fakeBackend(fresh, () => store.useApp.getState().vault?.root ?? null);
  return store.useApp;
}

describe("kept board changes across a quit", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    localStorage.clear();
    fakeBackend(api, () => useApp.getState().vault?.root ?? null);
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
    localStorage.clear();
  });

  it("saves the kept changes as a copy when the folder opens after a restart", async () => {
    await keepAChanges();
    expect(copies()).toEqual([]);

    const app = await restart();
    await app.getState().openVault("C:/A");
    await wait(0);

    const [copy] = copies();
    expect(copy?.root).toBe("C:/A");
    expect(nodes(copy.text)).toBe(2);
    // Saved once, and no longer kept: opening the folder again makes no second copy.
    await act(async () => app.setState({ vault: { ...app.getState().vault!, root: "C:/B" } }));
    await act(async () => app.setState({ vault: { ...app.getState().vault!, root: "C:/A" } }));
    await wait(0);
    expect(copies()).toHaveLength(1);
  });

  it("keeps the changes when their copy could not be saved, and saves them later", async () => {
    await keepAChanges();
    createFails = { code: "io", message: "디스크 오류" };
    await act(async () => useApp.setState({ vault: { ...useApp.getState().vault!, root: "C:/A" } }));
    await wait(0);
    expect(copies()).toEqual([]);
    expect(useApp.getState().toasts.some((t) => t.kind === "error" && t.message.includes("디스크 오류"))).toBe(true);

    const app = await restart();
    await app.getState().openVault("C:/A");
    await wait(0);
    const [copy] = copies();
    expect(copy?.root).toBe("C:/A");
    expect(nodes(copy.text)).toBe(2);
  });

  it("makes a folder switch wait for the copy being saved", async () => {
    await keepAChanges();
    holdCreate = 1;
    // Folder A opens: its copy is on its way (held) when a switch to B starts.
    await act(async () => useApp.setState({ vault: { ...useApp.getState().vault!, root: "C:/A" } }));
    await wait(0);
    const switching = useApp.getState().switchVault("C:/B");
    await wait(50);
    expect(useApp.getState().vault?.root).toBe("C:/A");
    await act(async () => createHeld.shift()!());
    expect(await act(() => switching)).toBe(true);

    expect(useApp.getState().vault?.root).toBe("C:/B");
    const [copy] = copies();
    expect(copy?.root).toBe("C:/A");
    expect(nodes(copy.text)).toBe(2);
  });
});
