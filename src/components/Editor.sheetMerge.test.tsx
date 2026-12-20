// @vitest-environment jsdom
// FR-EDT-12: merging sheet cells that hold text, with the app's own dialog and note editor.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { ConfirmDialog } from "./ConfirmDialog";
import { Editor } from "./Editor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const NOTE = "앞\n\n```sheet\n가 | 나\n영업 | 1\n총무 | =B2\n```\n";
let host: HTMLDivElement;
let root: Root;

const view = () => EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
const text = () => view().state.doc.toString();
const modal = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".modal button")].find((b) => b.textContent === label)!;
const toasts = () => useApp.getState().toasts.map((t) => t.message);
const cell = (r: number, c: number) => host.querySelector<HTMLTextAreaElement>(`textarea[data-r="${r}"][data-c="${c}"]`)!;
const merge = (c: number) =>
  act(async () => {
    cell(1, c).focus();
    cell(1, c).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true, cancelable: true }));
    host.querySelector<HTMLButtonElement>("button[data-act=merge]")!.click();
  });

describe("merging cells with text", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    vi.spyOn(api, "readNote").mockResolvedValue(NOTE);
    vi.spyOn(api, "writeNote").mockResolvedValue({ warning: null, conflict: null, moved: null });
    vi.spyOn(api, "listTree").mockResolvedValue([{ name: "a.md", path: "a.md", kind: "note", mtime: 0 }]);
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    useApp.setState({ vault, config: { ...DEFAULT_CONFIG, autosave_ms: 100000 }, readMode: false, openPath: "a.md", tabs: [{ path: "a.md", back: [], forward: [] }] });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () =>
      root.render(
        <>
          <Editor path="a.md" />
          <ConfirmDialog />
        </>,
      ),
    );
    for (let i = 0; i < 100 && !host.querySelector(".cm-editor"); i++) await act(() => new Promise<void>((r) => setTimeout(r, 5)));
    ensureSyntaxTree(view().state, NOTE.length, 5000);
    await act(() => view().dispatch({ selection: { anchor: 0 } }));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
  });

  it("asks, with joining them as the main answer", async () => {
    await merge(0);
    const dialog = host.querySelector(".modal")!;
    expect(dialog.textContent).toContain('맨 위 글만 남기면 "영업"만 남고 나머지 1칸의 글은 지워집니다.');
    expect(dialog.textContent).not.toContain("수식은");
    expect([...dialog.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["취소", "맨 위 글만 남기기", "모두 이어 붙이기"]);
    expect(document.activeElement).toBe(modal("모두 이어 붙이기"));
    expect(text()).toBe(NOTE);
  });

  it("joins them, a formula as its result, which it says beforehand", async () => {
    await merge(1);
    expect(host.querySelector(".modal")!.textContent).toContain("모두 이어 붙이면 수식은 지금 계산된 값으로 들어갑니다.");
    await act(async () => modal("모두 이어 붙이기").click());
    expect(text()).toContain("영업 | 1 1\n총무 | {^}");
    expect(document.activeElement).toBe(cell(1, 1));
  });

  it("keeps only the top text", async () => {
    await merge(0);
    await act(async () => modal("맨 위 글만 남기기").click());
    expect(text()).toContain("영업 | 1\n{^} | =B2");
  });

  it("changes nothing on cancel, and the cells stay picked", async () => {
    await merge(0);
    await act(async () => modal("취소").click());
    expect(text()).toBe(NOTE);
    expect(host.querySelectorAll(".cm-sheet-picked")).toHaveLength(2);
    expect(document.activeElement).toBe(cell(1, 0));
  });

  it("doesn't merge in a note gone over to reading meanwhile, and says so", async () => {
    await merge(0);
    await act(async () => useApp.setState({ readMode: true }));
    await act(async () => modal("맨 위 글만 남기기").click());
    expect(text()).toBe(NOTE);
    expect(toasts()).toEqual(["그사이 노트가 바뀌어 칸을 합치지 않았습니다. 다시 해 보세요"]);
  });
});
