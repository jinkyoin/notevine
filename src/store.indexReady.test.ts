// @vitest-environment jsdom
// 색인 완료 신호(index-ready)와 노트 폴더 열기의 순서 (FR-VLT-02, FR-VLT-07). 신호는 폴더마다 한 번만
// 오므로, 화면 반영보다 먼저 와도 노트 목록(빠른 열기, [[ 자동완성)이 빈 채로 남으면 안 된다.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const handlers = new Map<string, (e: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, fn: (e: { payload: unknown }) => void) => {
    handlers.set(name, fn);
    return () => handlers.get(name) === fn && handlers.delete(name);
  }),
}));

import { api, type NoteRef, type TreeNode, type VaultInfo } from "./api";
import { DEFAULT_CONFIG, useApp } from "./store";
import { clearSnapshots } from "./lib/vaultMemory";

const info = (root: string): VaultInfo => ({ root, name: root, drive: null, store_dir: "", store_on_this_pc: false, store_warning: null });
const tree: TreeNode[] = [{ name: "가.md", path: "가.md", kind: "note", mtime: 0 }];

/** Whether the new folder's index is filled; listNotes answers with what it holds when asked. */
let indexed: boolean;
/** Lets the slowest of the reads openVault waits for (the settings) answer. */
let answerConfig: () => void;
const tick = () => new Promise((r) => setTimeout(r, 0));
/** index-ready, as commands.rs sends it: no word of which folder it is about. */
const signal = () => handlers.get("index-ready")?.({ payload: 1 });
/** The new folder's index thread: the index is filled, then the one signal. */
const finishIndex = () => {
  indexed = true;
  signal();
};
const notes = () => useApp.getState().notes.length;

describe("index-ready while a note folder opens", () => {
  const initial = useApp.getState();
  beforeEach(() => {
    indexed = false;
    handlers.clear();
    clearSnapshots();
    const config = new Promise<void>((r) => (answerConfig = r));
    vi.spyOn(api, "openVault").mockImplementation(async (p) => info(p));
    vi.spyOn(api, "listTree").mockResolvedValue(tree);
    vi.spyOn(api, "listNotes").mockImplementation(async () => (indexed ? [{ path: "가.md", title: "가" } as NoteRef] : []));
    vi.spyOn(api, "getConfig").mockImplementation(async () => (await config, DEFAULT_CONFIG));
    vi.spyOn(api, "deviceTrust").mockResolvedValue({ git: false, backup_minutes: 0, custom_css: false });
    vi.spyOn(api, "getWorkspace").mockResolvedValue({ open_path: null, tabs: [] });
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    vi.spyOn(api, "folderExists").mockResolvedValue(true);
    vi.spyOn(api, "railAdd").mockResolvedValue({ entries: [], active: null });
    vi.spyOn(api, "railSetActive").mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    useApp.setState(initial, true);
  });

  it("fills the list when the signal comes after the folder is shown", async () => {
    const opening = useApp.getState().openVault("C:/새");
    await tick();
    answerConfig();
    await opening;
    expect(notes()).toBe(0);
    finishIndex();
    await tick();
    expect(notes()).toBe(1);
  });

  it("fills the list when the signal comes after the list was read but before the first folder is shown", async () => {
    const opening = useApp.getState().openVault("C:/새");
    await tick();
    finishIndex();
    await tick();
    answerConfig();
    await opening;
    await tick();
    expect(notes()).toBe(1);
  });

  it("fills the list when the signal comes while the folder switched from is still shown", async () => {
    useApp.setState({ vault: info("C:/이전"), notes: [] });
    const opening = useApp.getState().switchVault("C:/새");
    await tick();
    await tick();
    finishIndex();
    answerConfig();
    await opening;
    await tick();
    expect(useApp.getState().vault?.root).toBe("C:/새");
    expect(notes()).toBe(1);
  });

  it("a late signal of the previous folder does not use up the new folder's, sent before it is shown", async () => {
    useApp.setState({ vault: info("C:/이전"), notes: [] });
    const opening = useApp.getState().switchVault("C:/새");
    await tick();
    await tick();
    signal(); // the previous folder's
    await tick();
    finishIndex();
    answerConfig();
    await opening;
    await tick();
    expect(notes()).toBe(1);
  });

  it("a late signal of the previous folder does not use up the new folder's, sent after it is shown", async () => {
    useApp.setState({ vault: info("C:/이전"), notes: [] });
    const opening = useApp.getState().switchVault("C:/새");
    await tick();
    await tick();
    signal(); // the previous folder's
    answerConfig();
    await opening;
    await tick();
    expect(notes()).toBe(0);
    finishIndex();
    await tick();
    expect(notes()).toBe(1);
  });

  it("the read asked by the previous folder's signal, answered last, does not empty the list again", async () => {
    useApp.setState({ vault: info("C:/이전"), notes: [] });
    const opening = useApp.getState().switchVault("C:/새");
    await tick();
    await tick();
    signal(); // the previous folder's
    await tick();
    // From here each walk of the folder answers when told: the reads can finish in any order.
    const walks: (() => void)[] = [];
    vi.mocked(api.listTree).mockImplementation(() => new Promise((r) => walks.push(() => r(tree))));
    answerConfig();
    await opening;
    await tick();
    finishIndex();
    await tick();
    for (const walk of walks.reverse()) {
      walk();
      await tick();
    }
    expect(notes()).toBe(1);
  });
});

// The tree and the note list are two reads: either may fail, and an older read may answer last.
describe("refreshTree answers out of order", () => {
  const initial = useApp.getState();
  const named = (path: string) => [{ path, title: path }] as NoteRef[];
  const nodes = (path: string): TreeNode[] => [{ name: path, path, kind: "note", mtime: 0 }];
  const shown = () => ({ notes: useApp.getState().notes.map((n) => n.path), tree: useApp.getState().tree.map((n) => n.path) });

  /** An older read answers after a newer one. `null`: that read of the newer one fails. */
  async function newerThenOlder(newer: { tree: TreeNode[] | null; notes: NoteRef[] | null }) {
    let answerOld!: () => void;
    const tree = vi.spyOn(api, "listTree").mockImplementationOnce(() => new Promise((r) => (answerOld = () => r(nodes("old.md")))));
    const list = vi.spyOn(api, "listNotes").mockResolvedValueOnce(named("old.md"));
    if (newer.tree) tree.mockResolvedValueOnce(newer.tree);
    else tree.mockRejectedValueOnce({ code: "io", message: "읽지 못함" });
    if (newer.notes) list.mockResolvedValueOnce(newer.notes);
    else list.mockRejectedValueOnce({ code: "io", message: "읽지 못함" });
    const old = useApp.getState().refreshTree();
    await useApp.getState().refreshTree();
    const between = shown();
    answerOld();
    await old;
    return { between, after: shown() };
  }

  beforeEach(() => useApp.setState({ vault: info("C:/같은"), notes: named("before.md"), tree: nodes("before.md") }));
  afterEach(() => {
    vi.restoreAllMocks();
    useApp.setState(initial, true);
  });

  it("keeps the newer note list when the newer tree failed, and takes the older tree", async () => {
    const { between, after } = await newerThenOlder({ tree: null, notes: named("new.md") });
    expect(between).toEqual({ notes: ["new.md"], tree: ["before.md"] });
    expect(after).toEqual({ notes: ["new.md"], tree: ["old.md"] });
  });

  it("keeps the newer tree when the newer note list failed, and takes the older list", async () => {
    const { between, after } = await newerThenOlder({ tree: nodes("new.md"), notes: null });
    expect(between).toEqual({ notes: ["before.md"], tree: ["new.md"] });
    expect(after).toEqual({ notes: ["old.md"], tree: ["new.md"] });
  });

  it("takes the older answer when the newer read failed altogether", async () => {
    const { between, after } = await newerThenOlder({ tree: null, notes: null });
    expect(between).toEqual({ notes: ["before.md"], tree: ["before.md"] });
    expect(after).toEqual({ notes: ["old.md"], tree: ["old.md"] });
  });

  it("drops the older answer when the newer one brought both", async () => {
    const { after } = await newerThenOlder({ tree: nodes("new.md"), notes: named("new.md") });
    expect(after).toEqual({ notes: ["new.md"], tree: ["new.md"] });
  });
});
