// @vitest-environment jsdom
// SCR-04 시트 칸에서 한글 조합이 끝나기 전에 노트가 닫힐 때 (FR-EDT-12, NFR-REL-01). 조합 중인 글은
// 편집기를 닫을 때만 노트에 넣어 저장하고, 그 밖의 저장에서는 조합이 끝날 때까지 건드리지 않는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { Editor } from "./Editor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no layout: CodeMirror's measuring asks ranges for rectangles.
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const SHEET = "머리\n\n```sheet\n품목 | 수량\n가 | 2\n```\n";
const COMPOSED = SHEET.replace("가 |", "한 |");

let files: Record<string, string>;
let writes: { path: string; text: string }[];
let writeFails: boolean;
let host: HTMLDivElement;
let root: Root;

/** The main pane, as MainLayout shows it: another note is another editor. */
function Pane() {
  const path = useApp((s) => s.openPath);
  return path ? <Editor key={path} path={path} /> : null;
}
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const text = () => EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!.state.doc.toString();
const cell = () => host.querySelectorAll<HTMLInputElement>("input.cm-sheet-cell")[2];
/** Types "한" into the cell holding "가"; the IME has not finished it. */
const compose = () =>
  act(() => {
    const input = cell();
    input.focus();
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.value = "한";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const open = async (path: string) => {
  await act(async () => useApp.getState().openNote(path));
  await wait(20);
};

describe("a sheet cell whose text is still being composed", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    files = { "a.md": SHEET, "b.md": "둘째 노트\n" };
    writes = [];
    writeFails = false;
    vi.spyOn(api, "readNote").mockImplementation(async (p) => files[p]);
    vi.spyOn(api, "writeNote").mockImplementation(async (path, t) => {
      if (writeFails) throw { code: "io", message: "잠김" };
      writes.push({ path, text: t });
      files[path] = t;
      return { warning: null, conflict: null, moved: null };
    });
    vi.spyOn(api, "listTree").mockResolvedValue([]);
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    useApp.setState({ vault, config: { ...DEFAULT_CONFIG, autosave_ms: 50 }, readMode: false, openPath: "a.md", tabs: [{ path: "a.md", back: [], forward: [] }] });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<Pane />));
    await wait(20);
    expect(cell().value).toBe("가");
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
  });

  it("is saved to its note when another note opens", async () => {
    await compose();
    await open("b.md");
    expect(text()).toBe("둘째 노트\n");
    expect(writes).toEqual([{ path: "a.md", text: COMPOSED }]);

    await open("a.md");
    expect(cell().value).toBe("한");
  });

  it("is kept aside when that last save fails", async () => {
    writeFails = true;
    await compose();
    await open("b.md");
    const kept = Object.keys(localStorage).filter((k) => k.startsWith("notevine.draft:"));
    expect(kept.map((k) => JSON.parse(localStorage.getItem(k)!).text)).toEqual([COMPOSED]);
  });

  it("is left alone by every save of an open note, and written once the composition ends and the cell is left", async () => {
    await compose();
    await act(async () => void (await useApp.getState().flushEditor())); // before AI, links, etc.
    await act(async () => void (await useApp.getState().flushOrAsk()));
    await act(async () => void (await useApp.getState().flushEditor(true))); // Ctrl+S
    await act(async () => useApp.setState({ externalSeq: useApp.getState().externalSeq + 1, externalPaths: ["a.md"] }));
    await wait(100); // past the autosave
    expect(text()).toBe(SHEET);
    expect(writes.filter((w) => w.text !== SHEET)).toEqual([]);
    expect(document.activeElement).toBe(cell());
    expect(cell().value).toBe("한");

    await act(() => {
      cell().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      cell().blur();
    });
    expect(text()).toBe(COMPOSED);
    await wait(100);
    expect(files["a.md"]).toBe(COMPOSED);
  });

  it("is never written into the other folder when the note closes at the end of a folder switch", async () => {
    await compose();
    // As switchVault leaves it: the other folder is open in the backend, the editor still locked.
    await act(async () => useApp.setState({ switchLocked: true }));
    await act(async () => useApp.setState({ vault: { ...vault, root: "C:/B" }, openPath: null, tabs: [] }));
    await act(async () => useApp.setState({ switchLocked: false }));
    await wait(100);
    expect(writes).toEqual([]);
  });
});
