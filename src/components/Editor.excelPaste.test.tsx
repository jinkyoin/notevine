// @vitest-environment jsdom
// FR-EDT-12: the question about a big Excel table, with the app's own dialog and note editor.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type TreeNode, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { excelHtml } from "../lib/excelPaste.fixtures";
import { ConfirmDialog } from "./ConfirmDialog";
import { Editor } from "./Editor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const ROWS = 1001;
const HTML = excelHtml(Array.from({ length: ROWS }, (_, r) => `<tr>${"<td>1</td>".repeat(4)}<td>${r}</td></tr>`).join(""));
const TEXT = Array.from({ length: ROWS }, (_, r) => `1\t1\t1\t1\t${r}\r\n`).join("");

let files: Record<string, string>;
let writes: string[];
let host: HTMLDivElement;
let root: Root;

function Pane() {
  const path = useApp((s) => s.openPath);
  return (
    <>
      {path && <Editor key={path} path={path} />}
      <ConfirmDialog />
    </>
  );
}
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const view = () => EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
const text = () => view().state.doc.toString();
const dialog = () => host.querySelector<HTMLElement>(".modal");
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".modal button")].find((b) => b.textContent === label)!;
const click = (label: string) => act(async () => button(label).click());
const shownNote = async (path: string) => {
  for (let i = 0; i < 100 && !(host.querySelector(".cm-editor") && text() === files[path]); i++) await wait(5);
  expect(text()).toBe(files[path]);
};
const pasteBig = async () => {
  const e = new Event("paste", { bubbles: true, cancelable: true });
  const data: Record<string, string> = { "text/html": HTML, "text/plain": TEXT };
  Object.defineProperty(e, "clipboardData", { value: { items: [], files: [], types: Object.keys(data), getData: (t: string) => data[t] ?? "" } });
  await act(async () => void view().contentDOM.dispatchEvent(e));
  expect(dialog()).not.toBeNull();
};
const toasts = () => useApp.getState().toasts.map((t) => t.message);
const REFUSED = "그사이 노트나 커서 위치가 바뀌어 표를 붙이지 않았습니다. 다시 붙여 넣으세요";

describe("pasting an Excel table of more than 5,000 cells into a note", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    files = { "a.md": "앞\n\n", "b.md": "앞\n\n" }; // the same text: only the note differs
    writes = [];
    vi.spyOn(api, "readNote").mockImplementation(async (p) => files[p]);
    vi.spyOn(api, "writeNote").mockImplementation(async (p, t) => {
      writes.push(p);
      files[p] = t;
      return { warning: null, conflict: null, moved: null };
    });
    vi.spyOn(api, "listTree").mockImplementation(async () => Object.keys(files).map((p): TreeNode => ({ name: p, path: p, kind: "note", mtime: 0 })));
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    useApp.setState({ vault, config: { ...DEFAULT_CONFIG, autosave_ms: 100000 }, readMode: false, openPath: "a.md", tabs: [{ path: "a.md", back: [], forward: [] }] });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root.render(<Pane />));
    await shownNote("a.md");
    await act(() => view().dispatch({ selection: { anchor: 3 } }));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
  });

  it("asks with the table's size and offers a sheet, text or nothing", async () => {
    await pasteBig();
    expect(dialog()!.textContent).toContain("1001행 x 5열");
    expect(dialog()!.textContent).toContain("몇 초 멈출 수 있습니다");
    expect([...dialog()!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["취소", "글자로 붙이기", "시트로 바꾸기"]);
    expect(document.activeElement).toBe(button("시트로 바꾸기"));
  });

  it("puts in the text, and the keyboard is back in the note", async () => {
    await pasteBig();
    await click("글자로 붙이기");
    expect(dialog()).toBeNull();
    expect(text() === "앞\n\n" + TEXT.replace(/\r\n/g, "\n")).toBe(true);
    expect(view().hasFocus).toBe(true);
    await act(() => void undo(view()));
    expect(text()).toBe("앞\n\n");
  });

  it("puts in the sheet", async () => {
    await pasteBig();
    await click("시트로 바꾸기");
    expect(dialog()).toBeNull();
    expect(text().startsWith("앞\n\n```sheet\n1 | 1 | 1 | 1 | 0\n")).toBe(true);
    await act(() => void undo(view()));
    expect(text()).toBe("앞\n\n");
    // Drawing a sheet of 5,000 cells (each a wrapping field with its sizer) takes seconds in jsdom on a busy machine.
  }, 30_000);

  const closing: [string, () => void][] = [
    ["Cancel", () => button("취소").click()],
    ["Esc", () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))],
    ["a click outside", () => host.querySelector(".modal-backdrop")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))],
    ["another question", () => void useApp.getState().ask("다른 질문", "", "예")],
  ];
  for (const [what, close] of closing)
    it(`puts in nothing after ${what}`, async () => {
      await pasteBig();
      await act(async () => close());
      expect(text()).toBe("앞\n\n");
      expect(view().state.doc.lines).toBe(3);
      expect(toasts()).toEqual([]);
      // The keyboard goes back to the note, or stays with the question now on screen.
      if (what === "another question") expect(dialog()!.contains(document.activeElement)).toBe(true);
      else expect(view().hasFocus).toBe(true);
    });

  for (const choice of ["시트로 바꾸기", "글자로 붙이기"]) {
    it(`${choice}: not into another note opened meanwhile`, async () => {
      await pasteBig();
      await act(async () => useApp.getState().openNote("b.md"));
      await shownNote("b.md");
      await act(() => view().dispatch({ selection: { anchor: 3 } }));
      await click(choice);
      expect(text()).toBe("앞\n\n");
      expect(files).toEqual({ "a.md": "앞\n\n", "b.md": "앞\n\n" });
      expect(writes).toEqual([]);
      expect(toasts()).toEqual([REFUSED]);
    });

    it(`${choice}: not once another folder is open, even with the same note path and text`, async () => {
      await pasteBig();
      await act(async () => useApp.setState({ vault: { ...vault, root: "C:/B" } }));
      await click(choice);
      expect(text()).toBe("앞\n\n");
      expect(toasts()).toEqual([REFUSED]);
    });

    it(`${choice}: not after another program changed the note`, async () => {
      await pasteBig();
      files["a.md"] = "앞\n\n밖에서 고침";
      await act(async () => useApp.setState({ externalSeq: useApp.getState().externalSeq + 1, externalPaths: ["a.md"] }));
      await shownNote("a.md");
      await click(choice);
      expect(text()).toBe("앞\n\n밖에서 고침");
      expect(toasts()).toEqual([REFUSED]);
    });

    it(`${choice}: not into a note switched to reading`, async () => {
      await pasteBig();
      await act(async () => useApp.setState({ readMode: true }));
      await click(choice);
      expect(text()).toBe("앞\n\n");
      expect(toasts()).toEqual([REFUSED]);
    });
  }
});
