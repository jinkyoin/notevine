// @vitest-environment jsdom
// SCR-04, FR-PRP-07 노트 안 조건 표: 편집·읽기 모드에서 표로 보이고, 노트가 바뀌면 다시 읽고,
// 제목을 누르면 그 노트를 열고, 대화상자로 고칠 때만 블록 원문이 바뀐다. 표만 본 노트는 저장되지 않는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { forceParsing } from "@codemirror/language";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { api, type TableQuery, type TableResult, type TreeNode, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { Editor } from "./Editor";
import { QueryBuilder } from "./QueryBuilder";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const NOTE = "# 회의 모음\n\n```query\nwhere: type = 회의록 and #LX홀딩스\nshow: title, date, status\nsort: date desc\n```\n\n끝\n";
const RESULT: TableResult = {
  rows: [
    { path: "회의/b.md", title: "b", mtime: 20, props: { type: "회의록", date: "2026-12-15", status: "진행" } },
    { path: "기타/a.md", title: "a <b>굵게</b>", mtime: 10, props: { type: "회의록", date: "2026-12-01" } },
  ],
  total: 2,
  took_ms: 1,
};

let files: Record<string, string>;
let writes: string[];
let asked: TableQuery[];
let host: HTMLDivElement;
let root: Root;
const openNote = vi.fn();
// Set before the editor mounts: the editor takes `toast` as an effect dependency.
const toast = vi.fn();

function Pane() {
  const path = useApp((s) => s.openPath);
  return path ? <Editor key={path} path={path} /> : null;
}
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const view = () => EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
const ready = async () => {
  const parsed = () => !!host.querySelector(".cm-editor") && forceParsing(view(), view().state.doc.length);
  for (let i = 0; i < 100 && !parsed(); i++) await wait(5);
  // The parse ends after the first draw: the field builds the table on the next change.
  await act(async () => view().dispatch({}));
  for (let i = 0; i < 100 && !host.querySelector(".query-table, .note-view .query-block"); i++) await wait(5);
};
const rows = () => [...host.querySelectorAll(".query-table tbody tr")].filter((tr) => !tr.closest("[hidden]")).map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent));

describe("condition table in a note", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    files = { "모음.md": NOTE };
    writes = [];
    asked = [];
    openNote.mockReset();
    vi.spyOn(api, "readNote").mockImplementation(async (p) => files[p]);
    vi.spyOn(api, "writeNote").mockImplementation(async (path, t) => {
      writes.push(t);
      files[path] = t;
      return { warning: null, conflict: null, moved: null };
    });
    vi.spyOn(api, "queryTable").mockImplementation(async (q) => (asked.push(q), RESULT));
    vi.spyOn(api, "propertyKeys").mockResolvedValue(["type", "date", "status"]);
    vi.spyOn(api, "propertyValues").mockResolvedValue(["회의록"]);
    vi.spyOn(api, "listTree").mockResolvedValue([{ name: "모음.md", path: "모음.md", kind: "note", mtime: 0 }] as TreeNode[]);
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([{ tag: "LX홀딩스", count: 3 }]);
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    useApp.setState({
      vault,
      config: { ...DEFAULT_CONFIG, autosave_ms: 50 },
      readMode: false,
      openPath: "모음.md",
      tabs: [{ path: "모음.md", back: [], forward: [] }],
      openNote,
      toast,
    });
    toast.mockReset();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<Pane />));
    await ready();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    document.querySelectorAll(".modal-backdrop").forEach((m) => m.remove());
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
  });

  it("shows the matching notes as a read-only table and leaves the note's bytes alone", async () => {
    expect(rows()).toEqual([
      ["b", "2026-12-15", "진행"],
      ["a <b>굵게</b>", "2026-12-01", ""],
    ]);
    // Text, not HTML.
    expect(host.querySelector(".query-table b")).toBeNull();
    expect([...host.querySelectorAll(".query-table th")].map((th) => th.textContent)).toEqual(["제목", "date", "status"]);
    expect(host.querySelector(".query-table input")).toBeNull();
    expect(asked[0]).toMatchObject({
      tags: ["LX홀딩스"],
      conds: [{ key: "type", op: "eq", value: "회의록" }],
      sort: [{ key: "date", desc: true }],
      exclude: ["90.템플릿"],
      limit: 100,
    });
    await wait(150); // past the autosave
    expect(writes).toEqual([]);
    expect(view().state.doc.toString()).toBe(NOTE);
  });

  it("opens a note from its title, in a tab of its own", async () => {
    const link = host.querySelector<HTMLAnchorElement>(".query-title a")!;
    await act(async () => link.click());
    expect(openNote).toHaveBeenCalledWith("회의/b.md", undefined, undefined, { newTab: true });
  });

  it("reads again when notes change", async () => {
    const before = asked.length;
    await act(async () => useApp.setState({ savedSeq: useApp.getState().savedSeq + 1 }));
    await act(async () => useApp.setState({ externalSeq: useApp.getState().externalSeq + 1 }));
    await wait(20);
    expect(asked.length).toBe(before + 2);
  });

  it("changes the block only through the builder, and that can be undone", async () => {
    const edit = [...host.querySelectorAll<HTMLButtonElement>(".query-btn")].find((b) => b.textContent === "조건 고치기")!;
    await act(async () => edit.click());
    const dialog = document.querySelector(".query-builder")!;
    expect(dialog).not.toBeNull();
    // Take the tag condition away.
    const drop = [...dialog.querySelectorAll<HTMLButtonElement>("button[aria-label='조건 빼기']")][1];
    await act(async () => drop.click());
    const ok = [...dialog.querySelectorAll<HTMLButtonElement>(".modal-actions button")].find((b) => b.textContent === "고치기")!;
    await act(async () => ok.click());
    expect(document.querySelector(".query-builder")).toBeNull();
    const changed = NOTE.replace("where: type = 회의록 and #LX홀딩스", "where: type = 회의록");
    expect(view().state.doc.toString()).toBe(changed);
    await wait(150);
    expect(writes[writes.length - 1]).toBe(changed);
  });

  it("Esc closes the builder without touching the note", async () => {
    const edit = [...host.querySelectorAll<HTMLButtonElement>(".query-btn")].find((b) => b.textContent === "조건 고치기")!;
    await act(async () => edit.click());
    const dialog = document.querySelector<HTMLElement>(".query-builder")!;
    expect(document.activeElement).toBe(dialog);
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    const seen = vi.fn();
    window.addEventListener("keydown", seen);
    await act(async () => document.activeElement!.dispatchEvent(esc));
    window.removeEventListener("keydown", seen);
    expect(document.querySelector(".query-builder")).toBeNull();
    // The app's own Esc (read mode, closing views) didn't get it.
    expect(seen).not.toHaveBeenCalled();
    await wait(150);
    expect(view().state.doc.toString()).toBe(NOTE);
    expect(writes).toEqual([]);
  });

  it("doesn't write the builder's old conditions over a block changed meanwhile (review P2-2)", async () => {
    const edit = [...host.querySelectorAll<HTMLButtonElement>(".query-btn")].find((b) => b.textContent === "조건 고치기")!;
    await act(async () => edit.click());
    expect(document.querySelector(".query-builder")).not.toBeNull();
    // Meanwhile one line of the block changes (an AI edit, a property sync, a reload that kept the table).
    const changed = NOTE.replace("show: title, date, status", "show: title, owner");
    await act(async () => {
      const v = view();
      const at = v.state.doc.toString().indexOf("date, status");
      v.dispatch({ changes: { from: at, to: at + "date, status".length, insert: "owner" } });
    });
    await wait(10);
    expect(view().state.doc.toString()).toBe(changed);
    // The table stayed (same widget, new text), and so did the builder with the old conditions.
    const dialog = document.querySelector(".query-builder")!;
    expect(dialog).not.toBeNull();
    const ok = [...dialog.querySelectorAll<HTMLButtonElement>(".modal-actions button")].find((b) => b.textContent === "고치기")!;
    await act(async () => ok.click());
    expect(view().state.doc.toString()).toBe(changed);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("그사이 조건 표가 바뀌거나 지워져"), "error");
    expect(document.querySelector(".query-builder")).toBeNull();
  });

  it("never shows another folder's or query's rows while the new ones are read, nor follows stale rows (review P2-3)", async () => {
    expect(rows()).toHaveLength(2);
    let release!: (r: TableResult) => void;
    const later = () => new Promise<TableResult>((r) => (release = r));
    const OTHER: TableResult = { rows: [{ path: "B/c.md", title: "c", mtime: 1, props: {} }], total: 1, took_ms: 0 };
    vi.mocked(api.queryTable).mockImplementation((q) => (asked.push(q), later()));

    // Another note folder: A's rows go at once, "읽는 중…" until B's come.
    await act(async () => useApp.setState({ vault: { ...vault, root: "C:/B" } }));
    await wait(10);
    expect(rows()).toEqual([]);
    expect(host.querySelector(".cm-query .query-empty")?.textContent).toBe("읽는 중…");
    await act(async () => release(OTHER));
    expect(rows()).toEqual([["c", "", ""]]);

    // The same request read again after a save: the rows stay, but aren't followed until it's back.
    await act(async () => useApp.setState({ savedSeq: useApp.getState().savedSeq + 1 }));
    await wait(10);
    expect(rows()).toEqual([["c", "", ""]]);
    expect(host.querySelector(".cm-query .query-block")?.getAttribute("aria-busy")).toBe("true");
    await act(async () => host.querySelector<HTMLAnchorElement>(".query-title a")!.click());
    expect(openNote).not.toHaveBeenCalled();
    await act(async () => release(OTHER));
    await act(async () => host.querySelector<HTMLAnchorElement>(".query-title a")!.click());
    expect(openNote).toHaveBeenCalledWith("B/c.md", undefined, undefined, { newTab: true });

    // Another query (the block's text changed): the old query's rows go too.
    await act(async () => {
      const v = view();
      const at = v.state.doc.toString().indexOf("sort: date desc");
      v.dispatch({ changes: { from: at, to: at + "sort: date desc".length, insert: "sort: date asc" } });
    });
    await ready();
    expect(rows()).toEqual([]);
    await act(async () => release(RESULT));
    expect(rows()).toHaveLength(2);
  });

  it("reads `today` as the day the table is read, also after midnight (review P2-4)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2026, 11, 18, 23, 59, 30));
      await act(async () => {
        const v = view();
        const at = v.state.doc.toString().indexOf("sort: date desc");
        v.dispatch({ changes: { from: at, insert: "where: date >= today-1\n" } });
      });
      await ready();
      await wait(10);
      const dateCond = () => asked[asked.length - 1].conds.find((c) => c.key === "date")?.value;
      expect(dateCond()).toBe("2026-12-17");
      vi.setSystemTime(new Date(2026, 11, 19, 0, 0, 30));
      await act(async () => useApp.setState({ savedSeq: useApp.getState().savedSeq + 1 }));
      await wait(10);
      expect(dateCond()).toBe("2026-12-18");
    } finally {
      vi.useRealTimers();
    }
  });

  describe("a builder stays with the block it was opened on (review fix1 P2-1)", () => {
    const BLOCK = NOTE.slice(NOTE.indexOf("```query"), NOTE.indexOf("\n\n끝"));
    const TWO = "# 둘\n\n" + BLOCK + "\n\n" + BLOCK + "\n\n끝\n";
    const openFirstAndDropTag = async () => {
      await act(async () => view().dispatch({ changes: { from: 0, to: view().state.doc.length, insert: TWO } }));
      await ready();
      expect(host.querySelectorAll(".cm-query")).toHaveLength(2);
      await act(async () => host.querySelector<HTMLButtonElement>(".query-btn")!.click());
      // The tag condition (the second row) goes.
      await act(async () => document.querySelectorAll<HTMLButtonElement>('.query-builder [aria-label="조건 빼기"]')[1].click());
    };
    const save = async () => {
      const ok = document.querySelector<HTMLButtonElement>(".query-builder .primary");
      if (ok) await act(async () => ok.click());
    };

    it("doesn't write onto an identical block when its own block was taken out", async () => {
      await openFirstAndDropTag();
      const from = TWO.indexOf("```query");
      await act(async () => view().dispatch({ changes: { from, to: from + BLOCK.length + 2, insert: "" } }));
      await wait(20);
      const left = view().state.doc.toString();
      expect(left).toBe("# 둘\n\n" + BLOCK + "\n\n끝\n");
      await save();
      expect(view().state.doc.toString()).toBe(left);
      expect(toast).toHaveBeenCalledWith(expect.stringContaining("그사이 조건 표가 바뀌거나 지워져"), "error");
    });

    it("doesn't write when its block was replaced by the same text", async () => {
      await openFirstAndDropTag();
      const from = TWO.indexOf("```query");
      await act(async () => view().dispatch({ changes: { from, to: from + BLOCK.length, insert: BLOCK } }));
      await wait(20);
      await save();
      expect(view().state.doc.toString()).toBe(TWO);
      expect(toast).toHaveBeenCalledWith(expect.stringContaining("그사이 조건 표가 바뀌거나 지워져"), "error");
    });

    it("doesn't write onto the other block when the second one was opened and taken out", async () => {
      await act(async () => view().dispatch({ changes: { from: 0, to: view().state.doc.length, insert: TWO } }));
      await ready();
      await act(async () => host.querySelectorAll<HTMLButtonElement>(".cm-query .query-btn")[2].click());
      await act(async () => document.querySelectorAll<HTMLButtonElement>('.query-builder [aria-label="조건 빼기"]')[1].click());
      const second = TWO.lastIndexOf("```query");
      await act(async () => view().dispatch({ changes: { from: second - 2, to: second + BLOCK.length, insert: "" } }));
      await wait(20);
      const left = view().state.doc.toString();
      // Its table went away with it (the builder closed) or the builder stayed on the other block:
      // either way nothing is written there.
      const stayed = !!document.querySelector(".query-builder");
      await save();
      expect(view().state.doc.toString()).toBe(left);
      if (stayed) expect(toast).toHaveBeenCalled();
    });

    it("still writes into its block when text was put in above it (the block only moved)", async () => {
      await openFirstAndDropTag();
      const from = TWO.indexOf("```query");
      await act(async () => view().dispatch({ changes: [{ from: 0, insert: "위에 쓴 글\n\n" }, { from: from - 2, insert: " 덧붙임" }] }));
      await wait(20);
      expect(document.querySelector(".query-builder")).not.toBeNull();
      await save();
      const dropped = BLOCK.replace("where: type = 회의록 and #LX홀딩스", "where: type = 회의록");
      expect(view().state.doc.toString()).toBe("위에 쓴 글\n\n# 둘 덧붙임\n\n" + dropped + "\n\n" + BLOCK + "\n\n끝\n");
      expect(toast).not.toHaveBeenCalled();
    });
  });

  describe("rows aren't followed while the note folder switches (review fix1 P2-2)", () => {
    it("refuses a row click while a switch is checked or carried out, the screen still showing A", async () => {
      await act(async () => useApp.setState({ switching: "C:/B" }));
      await act(async () => host.querySelector<HTMLAnchorElement>(".query-title a")!.click());
      await act(async () => useApp.setState({ switching: "C:/B", switchLocked: true }));
      await act(async () => host.querySelector<HTMLAnchorElement>(".query-title a")!.click());
      expect(openNote).not.toHaveBeenCalled();
      expect(host.querySelector(".cm-query .query-block")?.getAttribute("aria-busy")).toBe("true");
      // The switch called off: A's rows are followed again.
      await act(async () => useApp.setState({ switching: null, switchLocked: false }));
      await wait(10);
      await act(async () => host.querySelector<HTMLAnchorElement>(".query-title a")!.click());
      expect(openNote).toHaveBeenCalledWith("회의/b.md", undefined, undefined, { newTab: true });
    });

    it("a row handler kept from folder A doesn't open its path in folder B", async () => {
      const link = host.querySelector<HTMLAnchorElement>(".query-title a")!;
      const propKey = Object.keys(link).find((k) => k.startsWith("__reactProps"))!;
      const oldHandler = (link as unknown as Record<string, { onClick: (e: { preventDefault: () => void }) => void }>)[propKey].onClick;
      vi.mocked(api.queryTable).mockImplementation(() => new Promise(() => {}));
      await act(async () => useApp.setState({ vault: { ...vault, root: "C:/B" } }));
      expect(rows()).toEqual([]);
      await act(async () => oldHandler({ preventDefault: () => {} }));
      expect(openNote).not.toHaveBeenCalled();
    });

    it("between openVault's answer and the new folder on screen, neither reads nor opens A's rows in B", async () => {
      let backend = "C:/A";
      const reads: { root: string; path: string }[] = [];
      let release!: (v: typeof DEFAULT_CONFIG) => void;
      vi.spyOn(api, "openVault").mockImplementation(async () => {
        backend = "C:/B";
        return { ...vault, root: backend };
      });
      vi.spyOn(api, "railAdd").mockResolvedValue(null as never);
      vi.spyOn(api, "getConfig").mockImplementation(() => new Promise((r) => (release = r)));
      vi.spyOn(api, "deviceTrust").mockResolvedValue(initial.trust);
      vi.spyOn(api, "getWorkspace").mockResolvedValue({ tabs: [], open_path: null } as never);
      vi.mocked(api.readNote).mockImplementation(async (path) => {
        reads.push({ root: backend, path });
        return "# backend " + backend;
      });
      const before = asked.length;
      // As switchVault does around openVault.
      useApp.setState({ openNote: initial.openNote, switchLocked: true, switching: "C:/B" });
      const opening = useApp.getState().openVault("C:/B");
      await wait(10);
      expect(backend).toBe("C:/B");
      expect(useApp.getState().vault?.root).toBe("C:/A");
      // A save meanwhile asks nothing of the backend (it would answer for B under A's key).
      await act(async () => useApp.setState({ savedSeq: useApp.getState().savedSeq + 1 }));
      await wait(10);
      expect(asked.length).toBe(before);
      await act(async () => host.querySelector<HTMLAnchorElement>(".query-title a")!.click());
      await wait(10);
      expect(reads.filter((r) => r.path === "회의/b.md")).toEqual([]);
      await act(async () => {
        release(DEFAULT_CONFIG);
        await opening;
      });
      useApp.setState({ switchLocked: false, switching: null });
    });

    it("drops an answer that comes back after the switch began", async () => {
      let release!: (r: TableResult) => void;
      vi.mocked(api.queryTable).mockImplementation((q) => (asked.push(q), new Promise<TableResult>((r) => (release = r))));
      await act(async () => useApp.setState({ savedSeq: useApp.getState().savedSeq + 1 }));
      await wait(10);
      await act(async () => useApp.setState({ switchLocked: true, switching: "C:/B" }));
      const OTHER: TableResult = { rows: [{ path: "B/only.md", title: "only-b", mtime: 1, props: {} }], total: 1, took_ms: 0 };
      await act(async () => release(OTHER));
      await wait(10);
      expect(rows().map((r) => r[0])).toEqual(["b", "a <b>굵게</b>"]);
    });
  });

  it("keeps a picked tag with a quote in it the same in the count and in the saved block (review fix1 P2-3)", async () => {
    await act(async () => host.querySelector<HTMLButtonElement>(".query-btn")!.click());
    const input = document.querySelector<HTMLInputElement>('.query-builder input[aria-label="태그"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, 'a"b');
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await wait(350);
    expect(asked[asked.length - 1]?.tags).toEqual(['a"b']);
    await act(async () => document.querySelector<HTMLButtonElement>(".query-builder .primary")!.click());
    const { parseQueryBlock } = await import("../lib/queryBlock");
    const doc = view().state.doc.toString();
    const body = doc.slice(doc.indexOf("```query\n") + 9, doc.lastIndexOf("\n```"));
    expect(body).toContain('#"a\\"b"');
    expect(parseQueryBlock(body)).toEqual({ spec: expect.objectContaining({ where: [{ kind: "prop", key: "type", op: "eq", value: "회의록" }, { kind: "tag", tag: 'a"b' }] }), warnings: [] });
    // The table reads the same tag the count did.
    await ready();
    await wait(10);
    expect(asked[asked.length - 1]?.tags).toEqual(['a"b']);
  });

  it.each([
    ["empty", "status ="],
    ["filled", "status !="],
  ])("saves a condition with a value changed to %s, without the hidden old value (review fix2 P2)", async (op, written) => {
    const at = NOTE.indexOf("show: ");
    await act(async () => view().dispatch({ changes: { from: at, insert: "where: status = 진행\n" } }));
    await ready();
    await act(async () => host.querySelector<HTMLButtonElement>(".query-btn")!.click());
    const dialog = document.querySelector(".query-builder")!;
    const status = [...dialog.querySelectorAll<HTMLSelectElement>('select[aria-label="비교"]')].find(
      (sel) => sel.closest(".qb-row")?.querySelector<HTMLInputElement>('input[aria-label="값"]')?.value === "진행",
    )!;
    await act(async () => {
      status.value = op;
      status.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await wait(350);
    // The count asks for the condition as it will be saved.
    expect(asked[asked.length - 1].conds).toContainEqual({ key: "status", op, value: "" });
    expect(dialog.querySelector(".query-warn")).toBeNull();
    const ok = dialog.querySelector<HTMLButtonElement>(".primary")!;
    expect(ok.disabled).toBe(false);
    await act(async () => ok.click());
    expect(toast).not.toHaveBeenCalled();
    const doc = view().state.doc.toString();
    expect(doc).toContain(`where: type = 회의록 and #LX홀딩스 and ${written} ""\n`);
    expect(doc).not.toContain("진행");
  });

  it("keeps the value box's text while a comparison is switched back and forth (review fix2 P2)", async () => {
    const at = NOTE.indexOf("show: ");
    await act(async () => view().dispatch({ changes: { from: at, insert: "where: status = 진행\n" } }));
    await ready();
    await act(async () => host.querySelector<HTMLButtonElement>(".query-btn")!.click());
    const dialog = document.querySelector(".query-builder")!;
    const row = [...dialog.querySelectorAll<HTMLElement>(".qb-row")].find((r) => r.querySelector<HTMLInputElement>('input[aria-label="값"]')?.value === "진행")!;
    const sel = row.querySelector<HTMLSelectElement>('select[aria-label="비교"]')!;
    for (const op of ["empty", "eq"]) {
      await act(async () => {
        sel.value = op;
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      });
    }
    expect(row.querySelector<HTMLInputElement>('input[aria-label="값"]')?.value).toBe("진행");
    await act(async () => dialog.querySelector<HTMLButtonElement>(".primary")!.click());
    expect(view().state.doc.toString()).toContain("where: type = 회의록 and #LX홀딩스 and status = 진행\n");
  });

  it("won't save a value the block text can't hold, and says so (review fix1 P2-3)", async () => {
    const done = vi.fn();
    const el = document.createElement("div");
    document.body.appendChild(el);
    const r = createRoot(el);
    const initialSpec = { from: [], where: [{ kind: "tag" as const, tag: "a\nb" }], show: [], sort: [], limit: null };
    await act(async () => r.render(<QueryBuilder initial={initialSpec} mode="edit" onCancel={() => {}} onDone={done} />));
    const ok = document.querySelector<HTMLButtonElement>(".query-builder .primary")!;
    expect(ok.disabled).toBe(true);
    expect(document.querySelector(".query-builder .query-warn")?.textContent).toContain("원문으로 그대로 쓸 수 없는 값");
    await act(async () => ok.click());
    expect(done).not.toHaveBeenCalled();
    await act(async () => r.unmount());
    el.remove();
  });

  it("shows the block's text when asked", async () => {
    const raw = [...host.querySelectorAll<HTMLButtonElement>(".query-btn")].find((b) => b.textContent === "원문 편집")!;
    await act(async () => raw.click());
    await wait(10);
    expect(host.querySelector(".cm-query")).toBeNull();
    expect(host.querySelectorAll(".cm-query-raw").length).toBe(5);
  });

  it("shows the table in read mode too, without the edit buttons", async () => {
    await act(async () => useApp.getState().setReadMode(true));
    for (let i = 0; i < 100 && !host.querySelector(".note-view .query-table"); i++) await wait(5);
    expect(host.querySelector(".note-view .query-table")).not.toBeNull();
    expect(host.querySelector(".note-view pre code.language-query")).toBeNull();
    expect(rows()).toHaveLength(2);
    // The hidden editor's table doesn't read meanwhile.
    const before = asked.length;
    await act(async () => useApp.setState({ savedSeq: useApp.getState().savedSeq + 1 }));
    await wait(20);
    expect(asked.length).toBe(before + 1);
    expect(host.querySelectorAll(".note-view .query-btn")).toHaveLength(0);
    await wait(150);
    expect(writes).toEqual([]);
  });
});
