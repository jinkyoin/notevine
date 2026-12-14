// @vitest-environment jsdom
// 저장하지 못한 편집이 있을 때 화면을 바꾸는 경로: 결과를 기다리고, 실패면 묻는다 (NFR-REL-01).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { api, type TreeNode, type VaultInfo } from "./api";
import { DEFAULT_CONFIG, useApp } from "./store";
import { clearSnapshots } from "./lib/vaultMemory";
import { draftToOffer, keepDraft } from "./lib/drafts";

const note = (path: string): TreeNode => ({ name: path, path, kind: "note", mtime: 0 });
const info = (root: string): VaultInfo => ({ root, name: "v", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null });

/** An editor whose save fails: it has unsaved edits, and counts how often they were let go. */
function failingEditor(side = false, canKeep = true) {
  const editor = { discarded: 0, saves: 0 };
  useApp.getState().setFlushEditor(
    async () => {
      editor.saves++;
      return false;
    },
    side,
    {
      pending: () => editor.discarded === 0,
      discard: () => {
        if (!canKeep) return false;
        editor.discarded++;
        return true;
      },
    },
  );
  return editor;
}

/** Waits for the question and answers it. */
async function answer(yes: boolean) {
  await vi.waitFor(() => expect(useApp.getState().confirm).not.toBeNull());
  const c = useApp.getState().confirm!;
  useApp.setState({ confirm: null });
  c.resolve(yes);
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("leaving a note whose edits could not be saved", () => {
  const initial = useApp.getState();
  beforeEach(() => {
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined as never);
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    useApp.setState({ vault: info("D:/v"), tree: ["a.md", "b.md", "c.md", "d.pdf", "e.canvas"].map(note) });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearSnapshots();
    useApp.setState(initial, true);
    useApp.getState().setFlushEditor(async () => {});
    useApp.getState().setFlushEditor(async () => {}, true);
  });

  /** a.md in one tab, c.md shown in another whose back list has b.md. */
  function twoTabs() {
    const s = useApp.getState();
    s.openNote("a.md");
    s.openNote("b.md", undefined, undefined, { newTab: true });
    s.openNote("c.md");
  }

  it("asks before opening another note, and stays when told to cancel", async () => {
    useApp.getState().openNote("a.md");
    const ed = failingEditor();
    useApp.getState().openNote("b.md");
    expect(useApp.getState().openPath).toBe("a.md");
    await answer(false);
    await settle();
    expect(useApp.getState().openPath).toBe("a.md");
    expect(ed.discarded).toBe(0);
  });

  it("opens the other note when told to go on, keeping the text aside", async () => {
    useApp.getState().openNote("a.md");
    const ed = failingEditor();
    useApp.getState().openNote("b.md");
    await answer(true);
    await vi.waitFor(() => expect(useApp.getState().openPath).toBe("b.md"));
    expect(ed.discarded).toBe(1);
  });

  it("does not ask when the save works", async () => {
    useApp.getState().openNote("a.md");
    useApp.getState().setFlushEditor(async () => true, false, { pending: () => true, discard: () => true });
    useApp.getState().openNote("b.md");
    await vi.waitFor(() => expect(useApp.getState().openPath).toBe("b.md"));
    expect(useApp.getState().confirm).toBeNull();
  });

  const stays: [string, () => void][] = [
    ["closing the tab", () => useApp.getState().closeTab()],
    ["closing the other tabs", () => useApp.getState().closeOtherTabs("a.md")],
    ["stepping to the next tab", () => useApp.getState().stepTab(1)],
    ["going back", () => useApp.getState().goBack()],
    ["opening a PDF", () => useApp.getState().openPdf("d.pdf")],
    ["opening a canvas", () => useApp.getState().openCanvas("e.canvas")],
    ["opening a folder view", () => useApp.getState().setTableView("")],
  ];
  it.each(stays)("keeps the note on screen when %s is cancelled", async (_name, act) => {
    twoTabs();
    failingEditor();
    const before = useApp.getState();
    act();
    await answer(false);
    await settle();
    const after = useApp.getState();
    expect(after.openPath).toBe(before.openPath);
    expect(after.tabs).toEqual(before.tabs);
    expect(after).toMatchObject({ pdfView: null, canvasView: null, tableView: null });
  });

  it("keeps the note on screen when going forward or reopening a tab is cancelled", async () => {
    twoTabs();
    useApp.getState().goBack();
    useApp.getState().closeTab("a.md");
    expect(useApp.getState().openPath).toBe("b.md");
    failingEditor();
    useApp.getState().goForward();
    await answer(false);
    await settle();
    expect(useApp.getState().openPath).toBe("b.md");
    useApp.getState().reopenClosedTab();
    await answer(false);
    await settle();
    expect(useApp.getState().tabs.map((t) => t.path)).toEqual(["b.md"]);
  });

  it("keeps the right pane when replacing or closing it is cancelled", async () => {
    useApp.getState().openNote("a.md");
    useApp.getState().openSplit("b.md");
    failingEditor(true);
    useApp.getState().openSplit("c.md");
    await answer(false);
    await settle();
    expect(useApp.getState().splitPath).toBe("b.md");
    const closed = useApp.getState().closeSplit();
    await answer(false);
    expect(await closed).toBe(false);
    expect(useApp.getState().splitPath).toBe("b.md");
  });

  it("does not switch the note folder when cancelled", async () => {
    vi.spyOn(api, "folderExists").mockResolvedValue(true);
    const open = vi.spyOn(api, "openVault").mockResolvedValue(info("D:/w"));
    failingEditor();
    const switched = useApp.getState().switchVault("D:/w");
    await answer(false);
    expect(await switched).toBe(false);
    expect(open).not.toHaveBeenCalled();
    expect(useApp.getState()).toMatchObject({ vault: { root: "D:/v" }, switchLocked: false, switching: null });
  });

  it("switches the note folder when told to go on, keeping the text aside first", async () => {
    vi.spyOn(api, "folderExists").mockResolvedValue(true);
    vi.spyOn(api, "getConfig").mockResolvedValue(DEFAULT_CONFIG);
    vi.spyOn(api, "listTree").mockResolvedValue([]);
    vi.spyOn(api, "getWorkspace").mockResolvedValue({ open_path: null, tabs: [] });
    vi.spyOn(api, "recentVaults").mockResolvedValue([]);
    vi.spyOn(api, "railList").mockResolvedValue(null);
    vi.spyOn(api, "railAdd").mockResolvedValue({ entries: [], active: null });
    vi.spyOn(api, "railSetActive").mockResolvedValue(undefined);
    vi.spyOn(api, "deviceTrust").mockResolvedValue({ git: false, backup_minutes: 0, custom_css: false });
    let discardedBeforeOpen = false;
    const ed = failingEditor();
    vi.spyOn(api, "openVault").mockImplementation(async (p) => {
      discardedBeforeOpen = ed.discarded === 1;
      return info(p);
    });
    const switched = useApp.getState().switchVault("D:/w");
    await answer(true);
    expect(await switched).toBe(true);
    expect(discardedBeforeOpen).toBe(true);
  });

  it("does not close the note folder when cancelled", async () => {
    const close = vi.spyOn(api, "closeVault").mockResolvedValue(undefined);
    failingEditor();
    const closing = useApp.getState().closeVault();
    await answer(false);
    await closing;
    expect(close).not.toHaveBeenCalled();
    expect(useApp.getState().vault?.root).toBe("D:/v");
  });

  it("does not rename, move or delete when cancelled", async () => {
    const renamed = vi.spyOn(api, "renameEntry").mockResolvedValue("x.md");
    const moved = vi.spyOn(api, "moveEntry").mockResolvedValue("x/a.md");
    const deleted = vi.spyOn(api, "deleteEntry").mockResolvedValue(undefined);
    useApp.setState({ config: { ...DEFAULT_CONFIG, update_links_on_rename: false } });
    useApp.getState().openNote("a.md");
    failingEditor();
    for (const act of [() => useApp.getState().rename("a.md", "x"), () => useApp.getState().move("a.md", "x"), () => useApp.getState().remove("a.md")]) {
      const done = act();
      await answer(false);
      await done;
    }
    expect(renamed).not.toHaveBeenCalled();
    expect(moved).not.toHaveBeenCalled();
    expect(deleted).not.toHaveBeenCalled();
  });

  it("flushOrAsk: true after a save, the user's answer after a failed one", async () => {
    expect(await useApp.getState().flushOrAsk()).toBe(true);
    const ed = failingEditor();
    const no = useApp.getState().flushOrAsk();
    await answer(false);
    expect(await no).toBe(false);
    const yes = useApp.getState().flushOrAsk();
    await answer(true);
    expect(await yes).toBe(true);
    expect(ed.discarded).toBe(1);
  });

  it("does not go on when the unsaved text cannot be kept aside either", async () => {
    useApp.getState().openNote("a.md");
    failingEditor(false, false);
    useApp.getState().openNote("b.md");
    await answer(true);
    await settle();
    expect(useApp.getState().openPath).toBe("a.md");
    expect(useApp.getState().toasts.slice(-1)[0]).toMatchObject({ kind: "error" });
    const lang = useApp.getState().flushOrAsk();
    await answer(true);
    expect(await lang).toBe(false);
  });

  it("asks one question at a time: a second move waits for the first answer", async () => {
    useApp.getState().openNote("a.md");
    failingEditor();
    let asked = 0;
    // Every question counts, also one that pushes another aside.
    const stop = useApp.subscribe((st, prev) => void (st.confirm && st.confirm !== prev.confirm && asked++));
    useApp.getState().openNote("b.md");
    useApp.getState().openNote("c.md");
    await answer(true);
    await vi.waitFor(() => expect(useApp.getState().openPath).toBe("c.md"));
    await settle();
    stop();
    // The first answer kept the text aside; the second move then had nothing unsaved to ask about.
    expect(asked).toBe(1);
    expect(useApp.getState().confirm).toBeNull();
  });

  it("moves a note's kept text along with a rename", async () => {
    vi.spyOn(api, "renameEntry").mockResolvedValue("새.md");
    vi.spyOn(api, "listTree").mockResolvedValue(["새.md", "b.md"].map(note));
    useApp.setState({ config: { ...DEFAULT_CONFIG, update_links_on_rename: false } });
    keepDraft("D:/v", "a.md", "보관한 글", 1);
    await useApp.getState().rename("a.md", "새");
    expect(draftToOffer("D:/v", "a.md", "")).toBeNull();
    expect(draftToOffer("D:/v", "새.md", "")?.text).toBe("보관한 글");
    localStorage.clear();
  });

  it("tells when a kept text could not follow a rename, and keeps it under the old name", async () => {
    vi.spyOn(api, "renameEntry").mockResolvedValue("새.md");
    vi.spyOn(api, "listTree").mockResolvedValue(["새.md", "b.md"].map(note));
    useApp.setState({ config: { ...DEFAULT_CONFIG, update_links_on_rename: false } });
    keepDraft("D:/v", "a.md", "보관한 글", 1);
    const real = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (k.startsWith("notevine.draft:") && k.includes("새.md")) throw new DOMException("full", "QuotaExceededError");
      real.call(this, k, v);
    });
    await useApp.getState().rename("a.md", "새");
    expect(draftToOffer("D:/v", "a.md", "")?.text).toBe("보관한 글");
    expect(useApp.getState().toasts.slice(-1)[0]).toMatchObject({ kind: "error" });
    localStorage.clear();
  });

  it("closing the shown folder on the rail, cancelled, leaves the rail and asks once", async () => {
    const remove = vi.spyOn(api, "railRemove").mockResolvedValue({ entries: [], active: null });
    const open = vi.spyOn(api, "openVault").mockResolvedValue(info("D:/w"));
    useApp.setState({ rail: [{ path: "D:/v", name: "v" }, { path: "D:/w", name: "w" }] });
    failingEditor();
    let asked = 0;
    const stop = useApp.subscribe((st, prev) => void (st.confirm && !prev.confirm && asked++));
    const closing = useApp.getState().closeRailVault();
    await answer(false);
    await closing;
    stop();
    expect(asked).toBe(1);
    expect(remove).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(useApp.getState().rail.map((e) => e.path)).toEqual(["D:/v", "D:/w"]);
  });
});
