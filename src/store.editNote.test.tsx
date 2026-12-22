// @vitest-environment jsdom
// editNote(속성·할 일·PDF 주석 등)와 열린 편집기(SCR-04): 분할창에 열린 노트도 편집기 글에 넣는다 (NFR-REL-01).
// 디스크에만 쓰면 편집기가 쥔 옛 글이 다음 저장에서 그 변경을 덮는다 (2026-12-22 검증 1번).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("./lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type VaultInfo } from "./api";
import { DEFAULT_CONFIG, useApp } from "./store";
import { clearSnapshots } from "./lib/vaultMemory";
import { toggleTaskLine } from "./lib/tasks";
import { Editor } from "./components/Editor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault = (root: string): VaultInfo => ({ root, name: "v", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null });
const initial = useApp.getState();
let host: HTMLDivElement;
let root: Root;
let disk: Record<string, string>;
let writes: [string, string][];

const pause = (ms = 0) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const views = () => [...host.querySelectorAll<HTMLElement>(".cm-editor")].map((e) => EditorView.findFromDOM(e)!);
const texts = () => views().map((v) => v.state.doc.toString());
const type = (v: EditorView, text: string) =>
  act(() => v.dispatch({ changes: { from: v.state.doc.length, insert: text }, userEvent: "input.type" }));
const flush = () => act(async () => void (await useApp.getState().flushEditor(true)));
const errors = () => useApp.getState().toasts.filter((t) => t.kind === "error").map((t) => t.message);
const append = (line: string) => (t: string) => t + line;
async function show(...panes: { path: string; side?: boolean }[]) {
  await act(async () => root.render(<>{panes.map((p) => <Editor key={p.path + p.side} {...p} />)}</>));
  await pause(10);
}
/** Makes the next call wait until the returned function is called. */
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

beforeEach(() => {
  localStorage.clear();
  disk = { "main.md": "주 노트\n", "side.md": "- [ ] 할 일\n본문\n" };
  writes = [];
  // Autosave far off unless a test waits for it.
  useApp.setState(
    { ...initial, vault: vault("E:/A"), notes: [], config: { ...DEFAULT_CONFIG, autosave_ms: 60_000 }, readMode: false, openPath: "main.md", splitPath: "side.md" },
    true,
  );
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(api, "listTree").mockResolvedValue([]);
  vi.spyOn(api, "listNotes").mockResolvedValue([]);
  vi.spyOn(api, "allTags").mockResolvedValue([]);
  vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
  vi.spyOn(api, "readNote").mockImplementation(async (p) => disk[p]);
  vi.spyOn(api, "writeNote").mockImplementation(async (p, text) => {
    writes.push([p, text]);
    disk[p] = text;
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

describe("editNote on a note open in the split pane", () => {
  it("keeps a property through the pane's next forced save", async () => {
    await show({ path: "main.md" }, { path: "side.md", side: true });
    await act(() => useApp.getState().setNoteProperty("side.md", "status", "완료"));
    expect(disk["side.md"]).toContain("status: 완료");
    expect(texts()[1]).toBe(disk["side.md"]);
    await flush();
    expect(disk["side.md"]).toContain("status: 완료");
    expect(disk["main.md"]).toBe("주 노트\n");
  });

  it("keeps a ticked task, the typing before it and the typing after it through autosave", async () => {
    useApp.setState({ config: { ...DEFAULT_CONFIG, autosave_ms: 50 } });
    await show({ path: "main.md" }, { path: "side.md", side: true });
    type(views()[1], "저장 전 입력\n");
    await act(async () => void (await useApp.getState().editNote("side.md", (t) => toggleTaskLine(t, 1, "할 일"), "실패")));
    type(views()[1], "이어서 입력\n");
    await pause(150);
    expect(disk["side.md"]).toBe(texts()[1]);
    expect(disk["side.md"]).toMatch(/^- \[x\] 할 일.*\n본문\n저장 전 입력\n이어서 입력\n$/);
    expect(errors()).toEqual([]);
  });

  it("keeps what is typed while the change is being saved", async () => {
    await show({ path: "side.md", side: true });
    const held = gate();
    vi.mocked(api.writeNote).mockImplementationOnce(async (p, text) => {
      await held.wait;
      disk[p] = text;
      return { warning: null, conflict: null, moved: null };
    });
    const editing = useApp.getState().editNote("side.md", append("추가\n"), "실패");
    await pause();
    type(views()[0], "입력\n");
    held.open();
    expect(await act(() => editing)).toBe(true);
    await flush();
    expect(disk["side.md"]).toBe("- [ ] 할 일\n본문\n추가\n입력\n");
  });

  it("changes the note in both panes when both show it", async () => {
    useApp.setState({ openPath: "side.md" });
    await show({ path: "side.md" }, { path: "side.md", side: true });
    await act(() => useApp.getState().setNoteProperty("side.md", "status", "완료"));
    await flush();
    expect(texts()[0]).toContain("status: 완료");
    expect(texts()[1]).toBe(texts()[0]);
    expect(disk["side.md"]).toBe(texts()[0]);
  });

  it("changes nothing and says so when the change can't be worked out", async () => {
    await show({ path: "main.md" }, { path: "side.md", side: true });
    expect(await act(() => useApp.getState().editNote("side.md", () => null, "바꾸지 못함"))).toBe(false);
    expect(errors()).toEqual(["바꾸지 못함"]);
    expect(writes).toEqual([]);
  });

  it("reports failure while the editor takes no changes (folder switch)", async () => {
    await show({ path: "side.md", side: true });
    useApp.setState({ switchLocked: true });
    expect(await act(() => useApp.getState().editNote("side.md", append("추가\n"), "바꾸지 못함"))).toBe(false);
    expect(errors()).toEqual(["바꾸지 못함"]);
    expect(texts()[0]).toBe("- [ ] 할 일\n본문\n");
  });
});

describe("editNote while the note is being opened", () => {
  it("waits for an editor still reading the note and changes it there", async () => {
    const held = gate();
    vi.mocked(api.readNote).mockImplementationOnce(async (p) => {
      const text = disk[p];
      await held.wait;
      return text;
    });
    await show({ path: "side.md", side: true });
    const editing = useApp.getState().editNote("side.md", append("추가\n"), "실패");
    await pause(10);
    held.open();
    expect(await act(() => editing)).toBe(true);
    await flush();
    expect(texts()[0]).toBe("- [ ] 할 일\n본문\n추가\n");
    expect(disk["side.md"]).toBe("- [ ] 할 일\n본문\n추가\n");
  });

  it.each([
    ["the text from before", false],
    ["the new text", true],
  ])("an editor opened during the write that read %s ends with the change once", async (_what, readsNew) => {
    const held = gate();
    vi.mocked(api.writeNote).mockImplementationOnce(async (p, text) => {
      if (readsNew) disk[p] = text;
      await held.wait;
      disk[p] = text;
      return { warning: null, conflict: null, moved: null };
    });
    const editing = useApp.getState().editNote("side.md", append("추가\n"), "실패");
    await pause(10);
    await show({ path: "side.md", side: true });
    act(() => views()[0].dispatch({ changes: { from: 0, insert: "입력\n" }, userEvent: "input.type" }));
    held.open();
    expect(await act(() => editing)).toBe(true);
    await flush();
    expect(disk["side.md"]).toBe("입력\n- [ ] 할 일\n본문\n추가\n");
    expect(texts()[0]).toBe(disk["side.md"]);
  });

  it("does not write into another note folder opened meanwhile", async () => {
    const held = gate();
    vi.mocked(api.readNote).mockImplementationOnce(async (p) => (await held.wait, disk[p]));
    const editing = useApp.getState().editNote("side.md", append("추가\n"), "실패");
    await pause();
    useApp.setState({ vault: vault("E:/B") });
    held.open();
    expect(await act(() => editing)).toBe(false);
    expect(writes).toEqual([]);
  });

  it("goes after the last save of an editor just closed", async () => {
    await show({ path: "side.md", side: true });
    type(views()[0], "닫기 전 입력\n");
    const held = gate();
    vi.mocked(api.writeNote).mockImplementationOnce(async (p, text) => {
      await held.wait;
      disk[p] = text;
      return { warning: null, conflict: null, moved: null };
    });
    await show();
    const editing = useApp.getState().editNote("side.md", append("추가\n"), "실패");
    await pause(10);
    held.open();
    expect(await act(() => editing)).toBe(true);
    expect(disk["side.md"]).toBe("- [ ] 할 일\n본문\n닫기 전 입력\n추가\n");
  });
});
