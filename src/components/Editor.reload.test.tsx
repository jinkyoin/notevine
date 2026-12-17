// @vitest-environment jsdom
// SCR-04 외부 변경 재로드 경합 (P4, NFR-REL-02). 다른 프로그램이 노트를 바꿔 편집기가 디스크 글을
// 다시 읽는 사이에 사용자가 입력하면, 그 입력이 재로드 글에 덮여 사라지면 안 된다. 그사이 입력이
// 있었으면 재로드하지 않고 충돌 처리(내 글은 충돌 사본으로)로 넘긴다. 재로드는 Ctrl+Z로 되돌릴 수 있다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { Editor } from "./Editor";
import * as emergency from "../lib/emergency";
import { viewKey } from "../lib/vaultMemory";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no layout: CodeMirror's measuring asks ranges for rectangles.
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const PATH = "폴더/노트.md";

/**
 * The file on disk. Like the backend (vault.rs), a read takes what the disk holds when it runs and
 * from then on counts it as the note's own ("known"); a held read only answers later.
 */
let disk: string;
let known: string | null;
let heldReads: (() => void)[];
let holdReads: boolean;
let writes: { path: string; text: string }[];
let created: { dir: string; name: string | undefined; text: string | undefined }[];
/** Conflict copies the backend made for a write that met another program's change. */
let backendCopies: string[];
let heldWrites: (() => void)[];
/** Make the held writes fail instead, in the order they were asked. */
let failWrites: (() => void)[];
let holdWrites: boolean;
let createFails: boolean;
/** Order of backend calls for the note. */
let calls: string[];

function fakeBackend() {
  disk = "첫 줄\n";
  known = null;
  backendCopies = [];
  heldReads = [];
  holdReads = false;
  writes = [];
  created = [];
  heldWrites = [];
  failWrites = [];
  holdWrites = false;
  createFails = false;
  calls = [];
  vi.spyOn(api, "readNote").mockImplementation(() => {
    calls.push("read");
    const read = disk;
    known = read;
    if (!holdReads) return Promise.resolve(read);
    return new Promise((resolve) => heldReads.push(() => resolve(read)));
  });
  vi.spyOn(api, "writeNote").mockImplementation(async (path, text) => {
    calls.push("write");
    if (holdWrites) await new Promise<void>((resolve, reject) => {
      heldWrites.push(resolve);
      failWrites.push(() => reject({ code: "io", message: "잠김" }));
    });
    calls.push("written");
    if (path === PATH && known !== null && known !== disk) {
      // Another program wrote since the note was read: disk stays, the text goes beside it.
      backendCopies.push(text);
      return { warning: null, conflict: "폴더/노트 (충돌).md", moved: null };
    }
    writes.push({ path, text });
    if (path === PATH) {
      disk = text;
      known = text;
    }
    return { warning: null, conflict: null, moved: null };
  });
  vi.spyOn(api, "createNote").mockImplementation(async (dir, name, text) => {
    if (createFails) throw { code: "io", message: "디스크가 꽉 찼습니다" };
    created.push({ dir, name, text });
    return `${dir ? `${dir}/` : ""}${name}.md`;
  });
  vi.spyOn(api, "listTree").mockResolvedValue([]);
  vi.spyOn(api, "listNotes").mockResolvedValue([]);
  vi.spyOn(api, "allTags").mockResolvedValue([]);
}

let host: HTMLDivElement;
let root: Root;
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const view = () => EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
const text = () => view().state.doc.toString();
/** The user types at the end of the note. */
const type = (s: string) => act(() => view().dispatch({ changes: { from: view().state.doc.length, insert: s }, userEvent: "input.type" }));
/** Another program changed the note: the watcher's event reaches the store. */
const external = (next: string) =>
  act(() => {
    disk = next;
    const s = useApp.getState();
    useApp.setState({ externalSeq: s.externalSeq + 1, externalPaths: [PATH] });
  });

describe("reloading a note another program changed", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    fakeBackend();
    useApp.setState({ vault, config: { ...DEFAULT_CONFIG, autosave_ms: 100 }, readMode: false });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<Editor path={PATH} />));
    await wait(0);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
  });

  it("shows the other program's text, and Ctrl+Z brings back the text before it", async () => {
    expect(text()).toBe("첫 줄\n");
    await external("첫 줄\n다른 프로그램\n");
    await wait(0);
    expect(text()).toBe("첫 줄\n다른 프로그램\n");
    // Not an edit: nothing is written back.
    await wait(200);
    expect(writes).toEqual([]);

    await act(() => undo(view()));
    expect(text()).toBe("첫 줄\n");
  });

  it("keeps what the user typed while the note was being read again", async () => {
    holdReads = true;
    await external("첫 줄\n다른 프로그램\n");
    await wait(0);
    expect(heldReads).toHaveLength(1);
    // Typed while the read is on its way.
    await type("내 입력");
    await act(async () => heldReads.shift()!());
    await wait(300); // past the autosave

    // The other program's text stays on disk, untouched by a save of the editor's text...
    expect(disk).toBe("첫 줄\n다른 프로그램\n");
    expect(writes.filter((w) => w.path === PATH && !w.text.includes("다른 프로그램"))).toEqual([]);
    // ...and what the user typed is not lost: it went to a conflict copy beside the note.
    expect(created).toHaveLength(1);
    expect(created[0].dir).toBe("폴더");
    expect(created[0].name).toMatch(/^노트 \(충돌 \d{4}-\d{2}-\d{2} \d{4}\)$/);
    expect(created[0].text).toBe("첫 줄\n내 입력");
    const told = useApp.getState().toasts.find((t) => t.kind === "error");
    expect(told?.message).toContain("노트 (충돌");
    expect(told?.action?.label).toBe("열기");
    // The editor shows the note as it is on disk; Ctrl+Z goes back to the typed text.
    expect(text()).toBe("첫 줄\n다른 프로그램\n");
    await act(() => undo(view()));
    expect(text()).toBe("첫 줄\n내 입력");
  });

  it("keeps the typed text aside when its copy cannot be written either, beside a draft already there", async () => {
    holdReads = true;
    createFails = true;
    const earlier = localStorage.length;
    localStorage.setItem("notevine.draft:" + viewKey(vault.root, PATH), JSON.stringify({ text: "먼저 보관한 글", at: Date.now(), gen: 1 }));
    await external("첫 줄\n다른 프로그램\n");
    await wait(0);
    await type("내 입력");
    await act(async () => heldReads.shift()!());
    await wait(300);

    expect(disk).toBe("첫 줄\n다른 프로그램\n");
    // Offered again when the note opens (lib/drafts), and Ctrl+Z still has it.
    const kept = Object.keys(localStorage).filter((k) => k.startsWith("notevine.draft:"));
    expect(kept).toHaveLength(earlier + 2);
    expect(kept.map((k) => JSON.parse(localStorage.getItem(k)!).text).sort()).toEqual(["먼저 보관한 글", "첫 줄\n내 입력"]);
    expect(useApp.getState().toasts.some((t) => t.kind === "error" && t.message.includes("따로 저장하지 못했습니다"))).toBe(true);
    await act(() => undo(view()));
    expect(text()).toBe("첫 줄\n내 입력");
  });

  it("lets a write on its way land before reading the note again", async () => {
    holdWrites = true;
    calls = []; // the note's first read
    await type("내 입력");
    await wait(150); // the autosave reached the backend and is not answered yet
    expect(calls).toEqual(["write"]);
    await external("첫 줄\n다른 프로그램\n");
    await wait(0);
    // Read before the write landed, the disk text would count as the note's own and the write overwrite it.
    expect(calls).toEqual(["write"]);
    await act(async () => heldWrites.shift()!());
    await wait(0);
    // (The write met the change: the backend kept the other text and its conflict path reads again too.)
    expect(calls.slice(0, 3)).toEqual(["write", "written", "read"]);
  });

  it("holds a save made while the note is read again until the read is settled (Ctrl+S during the read)", async () => {
    holdReads = true;
    await external("첫 줄\n다른 프로그램\n");
    await wait(0);
    expect(heldReads).toHaveLength(1);
    // The backend took the other program's text as the note's own when the read ran.
    // Typed and saved while the answer is on its way: a write now would overwrite that text.
    await type("내 입력");
    const flushed = useApp.getState().flushEditor(true);
    await wait(200); // the autosave too
    expect(writes.filter((w) => w.path === PATH)).toEqual([]);

    await act(async () => heldReads.shift()!());
    await act(() => flushed);
    await wait(200);

    expect(disk).toBe("첫 줄\n다른 프로그램\n");
    expect([...created.map((c) => c.text), ...backendCopies]).toContain("첫 줄\n내 입력");
    expect(text()).toBe("첫 줄\n다른 프로그램\n");
  });

  it("does not write the typed text over the other program's when the note closes during the read", async () => {
    holdReads = true;
    await external("첫 줄\n다른 프로그램\n");
    await wait(0);
    await type("내 입력");
    // The note closes (another note opened): its last save waits for the read.
    await act(async () => root.render(<></>));
    await wait(50);
    expect(writes.filter((w) => w.path === PATH)).toEqual([]);

    await act(async () => heldReads.shift()!());
    await wait(50);
    expect(disk).toBe("첫 줄\n다른 프로그램\n");
    expect([...created.map((c) => c.text), ...backendCopies]).toContain("첫 줄\n내 입력");
  });

  it("never writes the typed text over the other program's, even when neither a copy nor app data takes it", async () => {
    holdReads = true;
    createFails = true;
    await external("첫 줄\n다른 프로그램\n");
    await wait(0);
    await type("내 입력");
    // The note closes while the read is on its way; its last save waits.
    await act(async () => root.render(<></>));
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    await act(async () => heldReads.shift()!());
    await wait(50);
    full.mockRestore();

    // The other program's text stays on disk...
    expect(disk).toBe("첫 줄\n다른 프로그램\n");
    expect(writes.filter((w) => w.path === PATH)).toEqual([]);
    // ...and the typed text is held in memory, to be taken out again (and asked about on quit).
    const held = emergency.unkeptList();
    expect(held.map((u) => u.text)).toEqual(["첫 줄\n내 입력"]);
    held.forEach(emergency.forgetUnkept);
  });

  // A save already waiting behind a write holds the text it will write. When that write meets the
  // other program's change, reading the note again would count the disk text as the note's own (the
  // waiting save then overwrites it) and put it in the editor in place of the newest typing.
  it("does not reload over a newer save waiting behind a write that met the change", async () => {
    holdWrites = true;
    await type("하나");
    await wait(150); // the autosave reached the backend and is not answered yet
    await type("둘");
    const left = useApp.getState().flushEditor(); // leaving the note saves the newest text first
    await external("다른 프로그램\n");
    await act(async () => heldWrites.shift()!());
    await wait(0);
    expect(text()).toContain("하나둘");
    holdWrites = false;
    await act(async () => heldWrites.splice(0).forEach((go) => go()));
    await act(() => left);
    await wait(50);

    expect(disk).toBe("다른 프로그램\n");
    expect(backendCopies).toContain("첫 줄\n하나둘");
    expect(text()).toBe("다른 프로그램\n"); // the last save met the change too and reloads
  });

  it("keeps the newest text aside when that waiting save fails and the user goes on", async () => {
    holdWrites = true;
    await type("하나");
    await wait(150);
    await type("둘");
    const left = useApp.getState().flushOrAsk();
    await external("다른 프로그램\n");
    await act(async () => heldWrites.shift()!());
    await wait(0);
    // The file is locked by now: the save of the newest text fails.
    await act(async () => failWrites[failWrites.length - 1]());
    await wait(0);
    await act(async () => useApp.getState().confirm!.resolve(true)); // "저장하지 않고 진행": kept aside, it says
    expect(await left).toBe(true);

    const kept = Object.keys(localStorage).filter((k) => k.startsWith("notevine.draft:"));
    expect(kept.map((k) => JSON.parse(localStorage.getItem(k)!).text)).toEqual(["첫 줄\n하나둘"]);
  });

  it("does not write the old text back when Ctrl+S meets the reload of a note being closed", async () => {
    holdReads = true;
    await external("다른 프로그램\n");
    await wait(0);
    void useApp.getState().flushEditor(true); // Ctrl+S: waits for the read
    await act(async () => root.render(<></>)); // nothing typed: the note closes at once
    await act(async () => heldReads.shift()!());
    await wait(50);

    expect(writes).toEqual([]);
    expect(disk).toBe("다른 프로그램\n");
  });

  // While the note folder switches, the editor takes no changes (switchGuard). The reload is not an
  // edit: kept out too, the save waiting for it would write the old text over the other program's.
  for (const typed of [true, false])
    it(`shows the other program's text when its reload ends during a folder switch (${typed ? "typed during the read" : "Ctrl+S during the read"})`, async () => {
      holdReads = true;
      await external("다른 프로그램\n");
      await wait(0);
      if (typed) await type("내 입력");
      else void useApp.getState().flushEditor(true);
      useApp.setState({ switchLocked: true }); // as switchVault does, before it saves
      const left = useApp.getState().flushOrAsk();
      await act(async () => heldReads.shift()!());
      await act(() => left);
      await wait(50);

      expect(disk).toBe("다른 프로그램\n");
      expect(text()).toBe("다른 프로그램\n");
      expect(created.map((c) => c.text)).toEqual(typed ? ["첫 줄\n내 입력"] : []);
    });

  it("still takes no other change during a folder switch, before and after such a reload", async () => {
    const tryAll = async () => {
      const before = text();
      await type("입력");
      await act(() => view().dispatch({ changes: { from: 0, to: 1 }, userEvent: "delete.backward" }));
      await act(() => view().dispatch({ changes: { from: 0, insert: "붙여넣기" }, userEvent: "input.paste" }));
      await act(() => view().dispatch({ changes: { from: 0, insert: "표시 없는 변경" } }));
      await act(() => void useApp.getState().editText((t) => `속성\n${t}`)); // the properties panel
      expect(text()).toBe(before);
    };
    holdReads = true;
    await external("다른 프로그램\n");
    await wait(0);
    useApp.setState({ switchLocked: true });
    await tryAll();
    await act(async () => heldReads.shift()!());
    await wait(0);
    expect(text()).toBe("다른 프로그램\n");
    await tryAll();
    await wait(200); // past the autosave
    expect(writes).toEqual([]);

    useApp.setState({ switchLocked: false }); // the switch was called off
    await type("다시 입력");
    expect(text()).toBe("다른 프로그램\n다시 입력");
  });
});
