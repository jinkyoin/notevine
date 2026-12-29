// @vitest-environment jsdom
// 지금 백업: 저장하지 못한 편집이 있으면 백업했다고 알리지 않는다 (2026-12-22 검증 3번).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type BackupResult, type VaultInfo } from "./api";
import { DEFAULT_CONFIG, useApp } from "./store";
import { clearSnapshots } from "./lib/vaultMemory";
import { CanvasView } from "./components/CanvasView";
import { Editor } from "./components/Editor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "E:/A", name: "v", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const DONE = { committed: true, files: 1, pulled: false, pushed: false, remote_missing: false, conflict_copies: [] } as BackupResult;
const initial = useApp.getState();
let host: HTMLDivElement;
let root: Root;

const pause = (ms = 0) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const backup = (quiet?: boolean) => act(() => useApp.getState().backupNow(quiet));
const messages = () => useApp.getState().toasts.map((t) => t.message);
const said = (part: string) => messages().some((m) => m.includes(part));
const render = (el: React.ReactNode) => act(async () => root.render(el));

beforeEach(() => {
  localStorage.clear();
  useApp.setState({ ...initial, vault, notes: [], config: { ...DEFAULT_CONFIG, autosave_ms: 60_000 }, readMode: false }, true);
  useApp.getState().setFlushEditor(async () => {});
  useApp.getState().setFlushEditor(async () => {}, true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(api, "backupNow").mockResolvedValue(DONE);
  vi.spyOn(api, "listTree").mockResolvedValue([]);
  vi.spyOn(api, "listNotes").mockResolvedValue([]);
  vi.spyOn(api, "allTags").mockResolvedValue([]);
  vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
  vi.spyOn(api, "readNote").mockImplementation(async (p) => (p.endsWith(".canvas") ? '{"nodes":[],"edges":[]}' : "본문\n"));
  vi.spyOn(api, "saveCanvas").mockImplementation(async (path) => ({ conflict: false, moved: false, path }));
  vi.spyOn(api, "writeNote").mockResolvedValue({ warning: null, conflict: null, moved: null });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  clearSnapshots();
  useApp.setState(initial, true);
  useApp.getState().setFlushEditor(async () => {});
  useApp.getState().setFlushEditor(async () => {}, true);
  localStorage.clear();
});

async function changedBoard() {
  await render(<CanvasView path="보드.canvas" />);
  await pause();
  const add = [...host.querySelectorAll("button")].find((b) => b.title === "빈 곳을 두 번 눌러도 됩니다")!;
  await act(async () => add.click());
}

describe("backing up when an edit could not be saved", () => {
  it.each([
    ["returns false", async () => false],
    ["throws", async () => Promise.reject(new Error("디스크"))],
  ])("does not report success when the save %s, and the next backup works", async (_how, failing) => {
    let ok = false;
    useApp.getState().setFlushEditor(async () => (ok ? true : failing()), true);
    expect(await backup()).toBe(false);
    expect(api.backupNow).not.toHaveBeenCalled();
    expect(said("백업했습니다")).toBe(false);
    expect(said("백업하지 못했습니다")).toBe(true);
    ok = true;
    expect(await backup()).toBe(true);
    expect(api.backupNow).toHaveBeenCalledOnce();
    expect(said("백업했습니다")).toBe(true);
  });

  it("says so for an automatic backup too", async () => {
    useApp.getState().setFlushEditor(async () => false);
    expect(await backup(true)).toBe(false);
    expect(said("백업하지 못했습니다")).toBe(true);
  });

  it("counts a board on screen that could not be saved, and saves it at the next backup", async () => {
    await changedBoard();
    vi.mocked(api.saveCanvas).mockRejectedValueOnce(new Error("잠김"));
    expect(await backup()).toBe(false);
    expect(api.backupNow).not.toHaveBeenCalled();
    expect(said("백업했습니다")).toBe(false);
    expect(await backup()).toBe(true);
    expect(api.saveCanvas).toHaveBeenCalledTimes(2);
    expect(said("백업했습니다")).toBe(true);
  });

  it("counts the last save of a board just closed, once", async () => {
    await changedBoard();
    let fail!: (e: Error) => void;
    vi.mocked(api.saveCanvas).mockImplementationOnce(() => new Promise((_, no) => (fail = no)));
    await render(<></>);
    useApp.getState().setFlushEditor(async () => {}); // another editor took over the flush
    const running = useApp.getState().backupNow();
    await pause();
    await act(async () => fail(new Error("잠김")));
    expect(await act(() => running)).toBe(false);
    expect(api.backupNow).not.toHaveBeenCalled();
    expect(await backup()).toBe(true);
  });

  it("counts the last save of a note just closed", async () => {
    await render(<Editor path="a.md" />);
    await pause(10);
    const view = EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => view.dispatch({ changes: { from: 0, insert: "입력" }, userEvent: "input.type" }));
    let fail!: (e: Error) => void;
    vi.mocked(api.writeNote).mockImplementationOnce(() => new Promise((_, no) => (fail = no)));
    await render(<></>);
    await pause();
    const running = useApp.getState().backupNow();
    await pause();
    await act(async () => fail(new Error("잠김")));
    expect(await act(() => running)).toBe(false);
    expect(api.backupNow).not.toHaveBeenCalled();
    expect(await backup()).toBe(true);
  });
});

describe("a note changed in the same place on two PCs", () => {
  it("names the copy with the other PC's text, even for an automatic backup", async () => {
    vi.mocked(api.backupNow).mockResolvedValueOnce({ ...DONE, pulled: true, pushed: true, conflict_copies: ["회의 (충돌 2026-12-29 0905).md"] });
    expect(await backup(true)).toBe(true);
    expect(said("다른 PC의 내용을 따로 두었습니다: 회의 (충돌 2026-12-29 0905).md")).toBe(true);
  });
});
