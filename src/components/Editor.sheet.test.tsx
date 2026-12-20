// @vitest-environment jsdom
// SCR-04 시트 칸에서 한글 조합이 끝나기 전에 노트가 닫힐 때 (FR-EDT-12, NFR-REL-01). 조합 중인 글은
// 편집기를 닫을 때만 노트에 넣어 저장하고, 그 밖의 저장에서는 조합이 끝날 때까지 건드리지 않는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { forceParsing } from "@codemirror/language";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type TreeNode, type VaultInfo } from "../api";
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

/** The panes, as MainLayout shows them: another note is another editor. */
function Pane() {
  const path = useApp((s) => s.openPath);
  const split = useApp((s) => s.splitPath);
  return (
    <>
      {path && <Editor key={path} path={path} />}
      {split && <Editor key={`side:${split}`} path={split} side />}
    </>
  );
}
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const views = () => [...host.querySelectorAll<HTMLElement>(".cm-editor")].flatMap((el) => EditorView.findFromDOM(el) ?? []);
/**
 * Waits until every open pane has its editor and the editor's text is parsed to the end. CodeMirror
 * parses for 20 ms and goes on later: on a busy PC the sheet is still plain text then, with no cells.
 */
const ready = async () => {
  const { openPath, splitPath } = useApp.getState();
  const panes = [openPath, splitPath].filter(Boolean).length;
  const parsed = () => views().length === panes && views().every((v) => forceParsing(v, v.state.doc.length));
  for (let i = 0; i < 100 && !parsed(); i++) await wait(5);
  expect(parsed()).toBe(true);
};
const text = () => EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!.state.doc.toString();
const cell = () => host.querySelectorAll<HTMLTextAreaElement>("textarea.cm-sheet-cell")[2];
/** Types "한" into the cell holding "가"; the IME has not finished it. */
const compose = () =>
  act(() => {
    const input = cell();
    expect(input?.value).toBe("가");
    input.focus();
    expect(document.activeElement).toBe(input);
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    input.value = "한";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const treeOf = (paths: string[]): TreeNode[] => paths.map((path) => ({ name: path, path, kind: "note", mtime: 0 }));
const drafts = () =>
  Object.keys(localStorage)
    .filter((k) => k.startsWith("notevine.draft:"))
    .map((k) => JSON.parse(localStorage.getItem(k)!).text);
/** The user types at the end of the note, outside the sheet. */
const type = async (t: string) => {
  await act(() => {
    const v = views()[0];
    v.dispatch({ changes: { from: v.state.doc.length, insert: t }, userEvent: "input.type" });
  });
  await ready(); // the change is parsed anew
};
const open = async (path: string) => {
  await act(async () => useApp.getState().openNote(path));
  expect(useApp.getState().openPath).toBe(path);
  await ready();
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
    vi.spyOn(api, "listTree").mockImplementation(async () => treeOf(Object.keys(files)));
    vi.spyOn(api, "deleteEntry").mockImplementation(async (p) => {
      for (const f of Object.keys(files)) if (f === p || f.startsWith(`${p}/`)) delete files[f];
    });
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    useApp.setState({ vault, config: { ...DEFAULT_CONFIG, autosave_ms: 50 }, readMode: false, openPath: "a.md", tabs: [{ path: "a.md", back: [], forward: [] }] });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<Pane />));
    await ready();
    expect(cell()?.value).toBe("가");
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
    expect(drafts()).toEqual([COMPOSED]);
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

  // The last save of a closing editor would make the file again (the backend writes to a path with no file).
  it("does not bring back the note when the user deletes it", async () => {
    await compose();
    await act(async () => useApp.getState().remove("a.md"));
    await wait(100);
    expect(useApp.getState().openPath).toBeNull();
    expect(writes).toEqual([]);
    expect(Object.keys(files)).toEqual(["b.md"]);
  });

  it("does not bring back the note when the user deletes the folder it is in", async () => {
    files["폴더/안/c.md"] = SHEET;
    await open("폴더/안/c.md");
    await compose();
    await act(async () => useApp.getState().remove("폴더"));
    await wait(100);
    expect(writes).toEqual([]);
    expect(Object.keys(files)).toEqual(["a.md", "b.md"]);
  });

  it("does not bring back the note when it is deleted from the right pane", async () => {
    await act(async () => useApp.setState({ openPath: "b.md", tabs: [{ path: "b.md", back: [], forward: [] }], splitPath: "a.md" }));
    await ready();
    expect(cell()?.value).toBe("가");
    await compose();
    await act(async () => useApp.getState().remove("a.md"));
    await wait(100);
    expect(useApp.getState()).toMatchObject({ openPath: "b.md", splitPath: null });
    expect(writes).toEqual([]);
    expect(Object.keys(files)).toEqual(["b.md"]);
  });

  it("keeps text typed while the user's delete is under way aside, not in a new file", async () => {
    let done!: () => void;
    vi.mocked(api.deleteEntry).mockImplementation((p) => {
      delete files[p];
      return new Promise((r) => (done = () => r(undefined)));
    });
    await act(async () => useApp.setState({ config: { ...DEFAULT_CONFIG, autosave_ms: 100000 } }));
    let removing!: Promise<void>;
    await act(async () => void (removing = useApp.getState().remove("a.md")));
    await type("늦은 입력");
    await act(async () => (done(), removing));
    await wait(50);
    expect(writes).toEqual([]);
    expect(Object.keys(files)).toEqual(["b.md"]);
    expect(drafts()).toEqual([`${SHEET}늦은 입력`]); // offered if the note comes back from the bin
  });

  it("does not bring back a note another program deleted", async () => {
    await compose();
    delete files["a.md"];
    await act(async () => useApp.getState().refreshTree());
    await wait(100);
    expect(useApp.getState().openPath).toBeNull();
    expect(writes).toEqual([]);
    expect(Object.keys(files)).toEqual(["b.md"]);
  });

  for (const composing of [false, true])
    it(`saves ordinary unsaved text when another program deleted the note${composing ? ", with the cell being composed" : ""}`, async () => {
      await act(async () => useApp.setState({ config: { ...DEFAULT_CONFIG, autosave_ms: 100000 } }));
      await type("일반 입력");
      if (composing) await compose();
      delete files["a.md"];
      await act(async () => useApp.getState().refreshTree());
      await wait(50);
      expect(files["a.md"]).toBe(`${composing ? COMPOSED : SHEET}일반 입력`);
    });
});
