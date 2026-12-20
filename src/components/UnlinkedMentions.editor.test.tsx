// @vitest-environment jsdom
// SCR-07 "링크 안 된 언급"(FR-LNK-08)과 열린 편집기(SCR-04). 열린 노트는 디스크가 아니라 편집기 글에 링크를 넣는다.
// 리뷰 지적(P2): 저장(flush) 뒤에 친 글이나 저장 중인 글이 있으면, 디스크에 쓴 링크가 다음 자동 저장에 덮여 사라졌다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type Mention, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { clearSnapshots } from "../lib/vaultMemory";
import { registerLiveEditor } from "../lib/liveEditors";
import { Editor } from "./Editor";
import { UnlinkedMentions } from "./UnlinkedMentions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const info = (root: string): VaultInfo => ({ root, name: root, drive: null, store_dir: "", store_on_this_pc: false, store_warning: null });
const initial = useApp.getState();
const mention: Mention = { path: "source.md", title: "source", line: 1, at: 0, text: "KYWA", link: "[[기관|KYWA]]", before: "", after: "와 회의" };
/** What the backend makes of the editor's text: the mention on line 1, if still there. */
const linked = (text: string) =>
  text.startsWith("KYWA와") ? { text: text.replace(/^KYWA/, "[[기관|KYWA]]"), linked: 1, skipped: 0 } : { text, linked: 0, skipped: 1 };

let host: HTMLDivElement;
let root: Root;
let disk: string;
let known: string;
const writes: string[] = [];
const conflicts: string[] = [];
const pause = (ms = 0) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const click = () => act(() => host.querySelector<HTMLButtonElement>(".mention-row .mentions-act")!.click());
const views = () => [...host.querySelectorAll<HTMLElement>(".cm-editor")].map((e) => EditorView.findFromDOM(e)!);
const type = (view: EditorView, text: string) =>
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: text }, userEvent: "input.type" }));

beforeEach(() => {
  localStorage.clear();
  disk = "KYWA와 회의\n";
  known = disk;
  writes.length = 0;
  conflicts.length = 0;
  useApp.setState({ ...initial, vault: info("E:/A"), notes: [], config: { ...DEFAULT_CONFIG, autosave_ms: 100 }, readMode: false }, true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(api, "unlinkedMentions").mockResolvedValue({ items: [mention], total: 1, took_ms: 0 });
  vi.spyOn(api, "listTree").mockResolvedValue([]);
  vi.spyOn(api, "listNotes").mockResolvedValue([]);
  vi.spyOn(api, "allTags").mockResolvedValue([]);
  vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
  vi.spyOn(api, "readNote").mockImplementation(async (p) => {
    if (p !== "source.md") return "";
    known = disk;
    return disk;
  });
  // Like the backend: a write over text this editor did not read is a conflict, kept as a copy.
  vi.spyOn(api, "writeNote").mockImplementation(async (p, text) => {
    if (p !== "source.md") return { warning: null, conflict: null, moved: null };
    if (known !== disk) {
      conflicts.push(text);
      return { warning: null, conflict: "copy.md", moved: null };
    }
    writes.push(text);
    disk = text;
    known = text;
    return { warning: null, conflict: null, moved: null };
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  clearSnapshots();
  useApp.setState(initial, true);
  localStorage.clear();
});

describe("linking mentions in a note open in an editor", () => {
  it("keeps what is typed while the link is worked out, and the link", async () => {
    const onDisk = vi.spyOn(api, "linkMentions");
    let answer!: () => void;
    const plan = vi.spyOn(api, "linkMentionsText").mockImplementation(async (r, _p, text) => {
      expect(r).toBe("E:/A");
      if (plan.mock.calls.length === 1) await new Promise<void>((go) => (answer = go));
      return linked(text);
    });
    await act(async () => root.render(<><Editor path="source.md" /><UnlinkedMentions path="기관.md" /></>));
    await pause(20);
    click();
    await pause();
    expect(plan).toHaveBeenCalledTimes(1);
    type(views()[0], "입력"); // typed after the save the link waited for
    await act(async () => answer());
    await pause(250);
    expect(onDisk).not.toHaveBeenCalled();
    expect(plan).toHaveBeenCalledTimes(2); // asked again with the typed text
    expect(views()[0].state.doc.toString()).toBe("[[기관|KYWA]]와 회의\n입력");
    expect(disk).toBe("[[기관|KYWA]]와 회의\n입력");
    expect(conflicts).toEqual([]);
  });

  it("goes after a save still on its way, and Ctrl+Z takes the link back", async () => {
    vi.spyOn(api, "linkMentionsText").mockImplementation(async (_r, _p, text) => linked(text));
    await act(async () => root.render(<><Editor path="source.md" /><UnlinkedMentions path="기관.md" /></>));
    await pause(20);
    // Unsaved typing with its save not yet run.
    type(views()[0], "더 친 글");
    click();
    await pause(250);
    const view = views()[0];
    expect(view.state.doc.toString()).toBe("[[기관|KYWA]]와 회의\n더 친 글");
    expect(disk).toBe("[[기관|KYWA]]와 회의\n더 친 글");
    // The text before went to disk (and its history version) first.
    expect(writes[0]).toBe("KYWA와 회의\n더 친 글");
    expect(conflicts).toEqual([]);
    const { undo } = await import("@codemirror/commands");
    act(() => void undo(view));
    expect(view.state.doc.toString()).toBe("KYWA와 회의\n더 친 글");
  });

  it("works in the split pane, and with the same note in both panes", async () => {
    const onDisk = vi.spyOn(api, "linkMentions");
    vi.spyOn(api, "linkMentionsText").mockImplementation(async (_r, _p, text) => linked(text));
    // The note that is mentioned in the main pane, the mentioning note in the side pane.
    await act(async () => root.render(<><Editor path="기관.md" /><Editor path="source.md" side /><UnlinkedMentions path="기관.md" /></>));
    await pause(20);
    type(views()[1], "옆에서 친 글");
    click();
    await pause(250);
    expect(onDisk).not.toHaveBeenCalled();
    expect(disk).toBe("[[기관|KYWA]]와 회의\n옆에서 친 글");
    expect(conflicts).toEqual([]);
    await act(async () => root.render(<div />));

    // One note in both panes: put into both.
    disk = "KYWA와 회의\n";
    known = disk;
    await act(async () => root.render(<><Editor path="source.md" /><Editor path="source.md" side /><UnlinkedMentions path="기관.md" /></>));
    await pause(20);
    click();
    await pause(250);
    expect(views().map((v) => v.state.doc.toString())).toEqual(["[[기관|KYWA]]와 회의\n", "[[기관|KYWA]]와 회의\n"]);
    expect(disk).toBe("[[기관|KYWA]]와 회의\n");
    expect(conflicts).toEqual([]);
  });

  // Second review (P2): the main pane alone got the links; the side pane's save wrote them away.
  it("puts the links into both panes of one note, keeping the side pane's typing", async () => {
    vi.spyOn(api, "linkMentionsText").mockImplementation(async (_r, _p, text) => linked(text));
    await act(async () => root.render(<><Editor path="source.md" /><Editor path="source.md" side /><UnlinkedMentions path="기관.md" /></>));
    await pause(20);
    type(views()[1], "옆 입력");
    click();
    await pause(250);
    expect(views().map((v) => v.state.doc.toString())).toEqual(["[[기관|KYWA]]와 회의\n", "[[기관|KYWA]]와 회의\n옆 입력"]);
    await act(async () => void (await useApp.getState().flushEditor(true)));
    await pause(250);
    expect(disk).toContain("[[기관|KYWA]]");
    expect(disk).toContain("옆 입력");
    expect(conflicts).toEqual([]);
  });

  it("changes no pane when a mention was typed over in one of them", async () => {
    const onDisk = vi.spyOn(api, "linkMentions");
    vi.spyOn(api, "linkMentionsText").mockImplementation(async (_r, _p, text) => linked(text));
    await act(async () => root.render(<><Editor path="source.md" /><Editor path="source.md" side /><UnlinkedMentions path="기관.md" /></>));
    await pause(20);
    const side = views()[1];
    act(() => side.dispatch({ changes: { from: 0, to: 4, insert: "기관" }, userEvent: "input.type" }));
    click();
    await pause(250);
    expect(views().map((v) => v.state.doc.toString())).toEqual(["KYWA와 회의\n", "기관와 회의\n"]);
    expect(onDisk).not.toHaveBeenCalled();
  });

  // Second review (P2): sorted as closed, then opened while another editor's save waited.
  it("goes through the editor of a note opened while another note saved first", async () => {
    let saved!: () => void;
    const off = registerLiveEditor({
      root: "E:/A",
      path: "pending.md",
      side: false,
      text: () => "다른 노트",
      replace: () => true,
      save: () => new Promise<boolean>((r) => (saved = () => r(true))),
    });
    vi.mocked(api.unlinkedMentions).mockResolvedValue({ items: [mention, { ...mention, path: "pending.md" }], total: 2, took_ms: 0 });
    const onDisk = vi.spyOn(api, "linkMentions");
    vi.spyOn(api, "linkMentionsText").mockImplementation(async (_r, p, text) => (p === "기관.md" ? linked(text) : { text, linked: 0, skipped: 1 }));
    await act(async () => root.render(<UnlinkedMentions path="기관.md" />));
    await pause(20);
    act(() => host.querySelector<HTMLButtonElement>(".mentions-head .mentions-act")!.click());
    await pause(20);
    await act(async () => root.render(<><UnlinkedMentions path="기관.md" /><Editor path="source.md" /></>));
    await pause(20);
    type(views()[0], "새로 연 뒤 입력");
    await act(async () => saved());
    await pause(250);
    off();
    expect(onDisk).not.toHaveBeenCalled();
    expect(views()[0].state.doc.toString()).toBe("[[기관|KYWA]]와 회의\n새로 연 뒤 입력");
    expect(disk).toBe("[[기관|KYWA]]와 회의\n새로 연 뒤 입력");
    expect(conflicts).toEqual([]);
  });

  it("puts the links into an editor that opened the note while the disk write ran", async () => {
    let write!: () => void;
    vi.spyOn(api, "linkMentionsText").mockImplementation(async (_r, _p, text) => linked(text));
    vi.spyOn(api, "linkMentions").mockImplementation(async () => {
      await new Promise<void>((r) => (write = r));
      disk = "[[기관|KYWA]]와 회의\n";
      known = disk; // write_tracked moves the shared known text on
      return { linked: 1, skipped: 0, notes: ["source.md"], texts: ["[[기관|KYWA]]와 회의\n"], failed: [] };
    });
    await act(async () => root.render(<UnlinkedMentions path="기관.md" />));
    await pause(20);
    click();
    await pause(20);
    // Opened (reading the text before the write) and typed in while the request runs.
    await act(async () => root.render(<><UnlinkedMentions path="기관.md" /><Editor path="source.md" /></>));
    await pause(20);
    type(views()[0], "입력");
    await act(async () => write());
    await pause(250);
    await act(async () => void (await useApp.getState().flushEditor(true)));
    await pause(50);
    expect(views()[0].state.doc.toString()).toBe("[[기관|KYWA]]와 회의\n입력");
    expect(disk).toBe("[[기관|KYWA]]와 회의\n입력");
  });

  // Third review (P3): a repair that keeps meeting typing gave up without a word.
  it("says so when typing keeps the links out of an editor opened during the disk write", async () => {
    let finishRead!: () => void;
    let reply!: () => void;
    vi.mocked(api.readNote).mockImplementation(async (p) => {
      if (p !== "source.md") return "";
      const snapshot = disk;
      known = snapshot;
      await new Promise<void>((r) => (finishRead = r));
      return snapshot;
    });
    vi.spyOn(api, "linkMentions").mockImplementation(async () => {
      disk = "[[기관|KYWA]]와 회의\n";
      known = disk;
      await new Promise<void>((r) => (reply = r));
      return { linked: 1, skipped: 0, notes: ["source.md"], texts: ["[[기관|KYWA]]와 회의\n"], failed: [] };
    });
    let plans = 0;
    vi.spyOn(api, "linkMentionsText").mockImplementation(async (_r, _p, text) => {
      plans++;
      type(views()[0], "x"); // typing every time the repair asks
      return linked(text);
    });
    const toast = vi.fn();
    useApp.setState({ toast, config: { ...DEFAULT_CONFIG, autosave_ms: 10000 } });
    await act(async () => root.render(<><UnlinkedMentions path="기관.md" /><Editor path="source.md" /></>));
    await pause(30);
    click();
    await pause(30);
    await act(async () => finishRead());
    await pause(30);
    type(views()[0], "입력");
    await act(async () => reply());
    await pause(100);
    expect(plans).toBe(3);
    expect(toast).toHaveBeenCalledWith(
      "링크로 바꾸지 못한 노트가 있습니다: source.md(입력 중이라 편집기 글에는 넣지 못했습니다. 다시 바꾸기를 누르세요)",
      "error",
    );
  });

  // Fourth review (P3): an editor that opened with the old text while the disk write ran.
  describe("opened with the old text during the disk write", () => {
    const NEW = "[[기관|KYWA]]와 회의\n";
    /** Opens the note, does `edit` before the write lands, then each of `during` while the repair asks. */
    const run = async (edit: () => void, during: (() => void)[] = [], readsNew = false) => {
      const toast = vi.fn();
      useApp.setState({ toast, config: { ...DEFAULT_CONFIG, autosave_ms: 10000 } });
      let reply!: () => void;
      let answer!: () => void;
      vi.spyOn(api, "linkMentions").mockImplementation(async () => {
        if (readsNew) disk = known = NEW;
        await new Promise<void>((r) => (reply = r));
        if (!readsNew) disk = known = NEW;
        return { linked: 1, skipped: 0, notes: ["source.md"], texts: [NEW], failed: [] };
      });
      const plan = vi.spyOn(api, "linkMentionsText").mockImplementation(async (_r, _p, text) => {
        if (plan.mock.calls.length <= during.length) await new Promise<void>((r) => (answer = r));
        return linked(text);
      });
      await act(async () => root.render(<UnlinkedMentions path="기관.md" />));
      await pause(20);
      click();
      await pause(20);
      await act(async () => root.render(<><UnlinkedMentions path="기관.md" /><Editor path="source.md" /></>));
      await pause(20);
      edit();
      await act(async () => reply());
      await pause(20);
      for (const step of during) {
        step();
        await act(async () => answer());
        await pause(20);
      }
      await pause(50);
      return { plan, toasts: toast.mock.calls.map((c) => c[0] as string) };
    };
    const close = () => act(() => root.render(<UnlinkedMentions path="기관.md" />));
    const addLineAbove = () => act(() => views()[0].dispatch({ changes: { from: 0, insert: "새 줄\n" }, userEvent: "input.type" }));

    it("says so when a line typed above the mention keeps the link out", async () => {
      const { plan, toasts } = await run(addLineAbove);
      expect(plan).toHaveBeenCalledTimes(1);
      expect(views()[0].state.doc.toString()).toBe("새 줄\nKYWA와 회의\n");
      expect(toasts).toEqual([
        "링크로 바꾸지 못한 노트가 있습니다: source.md(그사이 고친 글이라 편집기 글에 일부 링크를 넣지 못했습니다. 다시 바꾸기를 누르세요)",
      ]);
    });

    it("is no failure in an editor that read the new text, typed in or not", async () => {
      const { toasts } = await run(addLineAbove, [], true);
      expect(views()[0].state.doc.toString()).toBe(`새 줄\n${NEW}`);
      expect(toasts).toEqual([expect.stringContaining("1곳을 링크로 바꿨습니다")]);
    });

    it("is no failure when the editor just closes", async () => {
      const { toasts } = await run(() => {}, [close]);
      expect(disk).toBe(NEW);
      expect(toasts).toEqual([expect.stringContaining("1곳을 링크로 바꿨습니다")]);
    });

    it("is no typing message when it closes on the last try", async () => {
      const { plan, toasts } = await run(() => {}, [() => type(views()[0], "가"), () => type(views()[0], "나"), close]);
      expect(plan).toHaveBeenCalledTimes(3);
      // Its last save wrote the text without the link: said as such.
      expect(disk).toBe("KYWA와 회의\n가나");
      expect(toasts).toEqual([expect.stringContaining("편집기를 닫을 때 저장한 글에 링크가 빠졌습니다")]);
    });

    it("says so when the closing editor's save took the link out", async () => {
      const { toasts } = await run(addLineAbove, [close]);
      expect(disk).toBe("새 줄\nKYWA와 회의\n");
      expect(toasts).toEqual([
        "링크로 바꾸지 못한 노트가 있습니다: source.md(편집기를 닫을 때 저장한 글에 링크가 빠졌습니다. 다시 바꾸기를 누르세요)",
      ]);
    });
  });

  it("puts nothing in when the note folder changed meanwhile", async () => {
    let answer!: () => void;
    vi.spyOn(api, "linkMentionsText").mockImplementation(async (_r, _p, text) => {
      await new Promise<void>((go) => (answer = go));
      return linked(text);
    });
    await act(async () => root.render(<><Editor path="source.md" /><UnlinkedMentions path="기관.md" /></>));
    await pause(20);
    click();
    await pause();
    act(() => useApp.setState({ vault: info("E:/B") }));
    await act(async () => answer());
    await pause(250);
    expect(views()[0].state.doc.toString()).toBe("KYWA와 회의\n");
    expect(disk).toBe("KYWA와 회의\n");
  });
});
