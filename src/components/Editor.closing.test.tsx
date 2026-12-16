// @vitest-environment jsdom
// 닫힌 편집기의 마지막 저장이 앞선 저장 뒤에 줄을 서 있을 때 노트 폴더가 바뀌면 안 된다 (FR-VLT-07,
// NFR-REL-01). 저장은 노트의 상대 경로로 보내므로, 바뀐 뒤에 보내면 새 폴더의 같은 이름 노트를 덮는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { clearSnapshots } from "../lib/vaultMemory";
import { Editor } from "./Editor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no layout: CodeMirror's measuring asks ranges for rectangles.
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const info = (root: string): VaultInfo => ({ root, name: root, drive: null, store_dir: "", store_on_this_pc: false, store_warning: null });
let files: Record<string, string>;
/** The folder open in the backend; null: none. */
let open: string | null;
let held: (() => void)[];
let host: HTMLDivElement;
let root: Root;

function Pane() {
  const vault = useApp((s) => s.vault);
  const path = useApp((s) => s.openPath);
  return path && <Editor key={`${vault?.root}:${path}`} path={path} />;
}
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));
const type = (t: string) =>
  act(() => {
    const v = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    v.dispatch({ changes: { from: v.state.doc.length, insert: t }, userEvent: "input.type" });
  });

describe("a closed editor's save waiting behind another", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    files = { "C:/A/a.md": "가\n", "C:/B/a.md": "다른 폴더의 글\n" };
    open = "C:/A";
    held = [];
    vi.spyOn(api, "openVault").mockImplementation(async (p) => info((open = p)));
    vi.spyOn(api, "closeVault").mockImplementation(async () => void (open = null));
    vi.spyOn(api, "folderExists").mockResolvedValue(true);
    vi.spyOn(api, "railList").mockResolvedValue(null);
    vi.spyOn(api, "getConfig").mockResolvedValue(DEFAULT_CONFIG);
    vi.spyOn(api, "deviceTrust").mockResolvedValue({ git: false, backup_minutes: 0, custom_css: false });
    vi.spyOn(api, "getWorkspace").mockResolvedValue({ open_path: null, tabs: [] });
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    vi.spyOn(api, "listTree").mockImplementation(async () =>
      Object.keys(files)
        .filter((f) => f.startsWith(`${open}/`))
        .map((f) => ({ name: f.slice(5), path: f.slice(5), kind: "note" as const, mtime: 0 })),
    );
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(api, "readNote").mockImplementation(async (p) => files[`${open}/${p}`]);
    // As the backend does: the folder open when the save arrives is the one written to.
    vi.spyOn(api, "writeNote").mockImplementation(async (p, t) => {
      const to = open;
      await new Promise<void>((r) => held.push(r));
      if (to === null) throw { code: "no_vault", message: "열린 노트 폴더가 없습니다" };
      files[`${to}/${p}`] = t;
      return { warning: null, conflict: null, moved: null };
    });
    useApp.setState({
      vault: info("C:/A"),
      tree: await api.listTree(),
      config: { ...DEFAULT_CONFIG, autosave_ms: 100_000 },
      readMode: false,
      openPath: "a.md",
      tabs: [{ path: "a.md", back: [], forward: [] }],
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<Pane />));
    await settle();
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    while (held.length) {
      held.shift()!();
      await settle();
    }
    host.remove();
    vi.restoreAllMocks();
    clearSnapshots();
    useApp.setState(initial, true);
    localStorage.clear();
  });

  for (const [name, leave, then] of [
    ["another folder opens", () => useApp.getState().switchVault("C:/B"), "C:/B"],
    ["the folder closes", () => useApp.getState().closeVault(), null],
  ] as const)
    it(`is written before ${name}`, async () => {
      // "A" is being saved, "B" is typed, and another program deletes the note: its editor closes.
      await type("A");
      void useApp.getState().flushEditor();
      await type("B");
      await act(async () => useApp.setState({ tree: [] }));
      delete files["C:/A/a.md"];
      await act(async () => useApp.getState().refreshTree());
      expect(useApp.getState().openPath).toBeNull();

      await act(async () => void leave());
      await settle();
      while (held.length) {
        await act(async () => held.shift()!());
        await settle();
      }
      expect(files).toEqual({ "C:/A/a.md": "가\nAB", "C:/B/a.md": "다른 폴더의 글\n" });
      expect(open).toBe(then);
    });
});
