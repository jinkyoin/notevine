// @vitest-environment jsdom
// FR-EXP-01·02 PDF 내보내기·인쇄가 읽는 글 (재리뷰 P2). 시트 칸에 입력하고 초점을 둔 채 내보내도
// 왼쪽·오른쪽 편집기 모두 화면의 최신 글을 낸다. 디스크에는 쓰지 않는다. 한글 조합 중에는 조합을 깨지 않는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn(async () => "E:/orca/tmp/out/노트.pdf") }));

import { api, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { Editor } from "./Editor";
import { registerAppCommands } from "../appCommands";
import { dispatchKey, setKeyOverrides } from "../commands";
import { exportNotePdf } from "../lib/printNote";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no layout: CodeMirror's measuring asks ranges for rectangles.
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "E:/orca/tmp/vault", name: "vault", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const PATH = "표.md";
const FENCE = "```";
const DOCS = {
  sheet: `글\n\n${FENCE}sheet\n항목 | 금액\n가 | 1,000\n${FENCE}\n`,
  table: "글\n\n| 항목 | 금액 |\n| --- | --- |\n| 가 | 1,000 |\n\n끝\n",
};
let DOC: string;

let writes: string[];
let printed: string[];

let host: HTMLDivElement;
let root: Root;
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const editors = () => [...host.querySelectorAll<HTMLElement>(".cm-editor")].map((e) => EditorView.findFromDOM(e)!);
/** The cell of 가 in the given pane's grid. */
const nameCell = (pane: number) => editors()[pane].dom.querySelectorAll<HTMLTextAreaElement>("textarea.cm-cell-field")[2];
const typeInto = (input: HTMLTextAreaElement, text: string) =>
  act(() => {
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

async function show(panes: ("main" | "side")[]) {
  await act(async () => root.render(<>{panes.map((p) => <Editor key={p} path={PATH} side={p === "side"} />)}</>));
  await wait(50);
  // The grid is drawn once the block is parsed.
  for (const v of editors()) await act(() => v.dispatch({ selection: { anchor: 0 } }));
  await vi.waitFor(() => expect(nameCell(panes.length - 1)).toBeTruthy());
}

describe.each(["sheet", "table"] as const)("what a PDF export or print takes from the editor, from a %s (FR-EXP-01·02)", (kind) => {
  const initial = useApp.getState();
  beforeEach(async () => {
    DOC = DOCS[kind];
    writes = [];
    printed = [];
    vi.spyOn(api, "readNote").mockResolvedValue(DOC);
    vi.spyOn(api, "writeNote").mockImplementation(async (_p, text) => {
      writes.push(text);
      return { warning: null, conflict: null, moved: null };
    });
    vi.spyOn(api, "listTree").mockResolvedValue([]);
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(api, "backupStatus").mockResolvedValue({ encrypted: false } as never);
    vi.spyOn(api, "printToPdf").mockImplementation(async () => {
      printed.push(document.querySelector(".nv-print")?.textContent ?? "");
    });
    // A long autosave: what reaches the disk here would be the export's doing.
    useApp.setState({ vault, config: { ...DEFAULT_CONFIG, autosave_ms: 600_000 }, readMode: false, openPath: PATH });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    setKeyOverrides({});
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
  });

  it("the main pane, by a shortcut with the focus still in the sheet cell: the latest text, nothing saved", async () => {
    await show(["main"]);
    const off = registerAppCommands();
    setKeyOverrides({ "note.exportPdf": "Ctrl+Shift+E" });
    const cell = nameCell(0);
    cell.focus();
    await typeInto(cell, "최신글");
    const key = (isComposing: boolean) =>
      new KeyboardEvent("keydown", { key: "E", code: "KeyE", ctrlKey: true, shiftKey: true, isComposing, cancelable: true });
    // While a syllable is being composed the shortcut does nothing (commands.dispatchKey), so it is never broken.
    expect(dispatchKey(key(true))).toBe(false);
    expect(dispatchKey(key(false))).toBe(true);
    await vi.waitFor(() => expect(printed).toHaveLength(1));
    off();
    expect(printed[0]).toContain("최신글");
    expect(printed[0]).not.toContain("가");
    expect(writes).toEqual([]);
    expect(document.activeElement).toBe(cell);
  });

  it("the right pane, from its menu with the focus still in the sheet cell: the latest text, nothing saved", async () => {
    await show(["side"]);
    const cell = nameCell(0);
    cell.focus();
    await typeInto(cell, "최신글");
    await act(() => exportNotePdf(PATH));
    expect(printed).toHaveLength(1);
    expect(printed[0]).toContain("최신글");
    expect(printed[0]).not.toContain("가");
    expect(writes).toEqual([]);
  });

  it("both panes on the note, typed into the right pane's cell: the right pane's latest text", async () => {
    await show(["main", "side"]);
    const cell = nameCell(1);
    cell.focus();
    await typeInto(cell, "최신글");
    await act(() => exportNotePdf(PATH));
    // The main pane still shows the text before (nothing was saved): the right pane, being typed in, counts.
    expect(editors()[0].state.doc.toString()).toBe(DOC);
    expect(printed[0]).toContain("최신글");
    expect(writes).toEqual([]);
    // From a menu the keyboard has left the cell (which writes it into the right pane): still that pane's text.
    cell.blur();
    await typeInto(nameCell(1), "더 새 글");
    await act(() => exportNotePdf(PATH));
    expect(printed[1]).toContain("더 새 글");
    expect(writes).toEqual([]);
  });

  it("a cell being composed: its text so far is in the PDF, the composition and the note are left as they are", async () => {
    await show(["main"]);
    const cell = nameCell(0);
    cell.focus();
    await act(() => cell.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
    await typeInto(cell, "최신");
    const before = editors()[0].state.doc.toString();
    await act(() => exportNotePdf(PATH));
    expect(printed[0]).toContain("최신");
    expect(editors()[0].state.doc.toString()).toBe(before);
    expect(document.activeElement).toBe(cell);
    expect(writes).toEqual([]);
  });
});
