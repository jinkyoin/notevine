// @vitest-environment jsdom
// 보관하지 못한 편집 글(P6, NFR-REL-01)은 그 글을 낸 오류 화면(AreaBoundary)이 사라져도 되찾을 수 있다.
// 노트 폴더를 바꾸면 MainLayout이 통째로 새로 만들어져 경계도 사라지므로, 앱 수준 알림(UnkeptNotice)이
// 메모리에만 남은 글을 보여 주고 복사·다시 보관·버리기(확인 후)를 제공한다.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { draftToOffer, extraDrafts } from "../lib/drafts";
import { forgetUnkept, hasUnkept, unkeptList } from "../lib/emergency";
import { AreaBoundary } from "./ErrorBoundary";
import { Editor } from "./Editor";
import { UnkeptNotice } from "./UnkeptNotice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const PATH = "노트.md";

/** Every text app data holds for the note: its draft, then the ones kept beside it (offered on opening). */
const keptTexts = () => {
  const main = draftToOffer(vault.root, PATH, "첫 줄\n")?.text;
  return [...(main === undefined ? [] : [main]), ...extraDrafts(vault.root, PATH).map((e) => e.draft.text)];
};

let host: HTMLDivElement;
let root: Root;
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const view = () => EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
const type = (s: string) => act(() => view().dispatch({ changes: { from: view().state.doc.length, insert: s }, userEvent: "input.type" }));
const notice = () => host.querySelector(".unkept-notice");
const button = (scope: Element | null, label: string) => [...(scope?.querySelectorAll("button") ?? [])].find((b) => b.textContent === label);

let explode: () => void = () => {};
function Bomb() {
  const [boom, setBoom] = useState(false);
  explode = () => setBoom(true);
  if (boom) throw new Error("그리다 실패");
  return null;
}

/** The app: the notice, and the folder's screen in an area boundary (gone when the folder changes). */
const app = (folder: string | null) => (
  <>
    <UnkeptNotice />
    {folder && (
      <AreaBoundary key={folder}>
        <Bomb />
        <Editor path={PATH} />
      </AreaBoundary>
    )}
  </>
);

describe("text only in memory after its error screen is gone", () => {
  const initial = useApp.getState();
  let full: ReturnType<typeof vi.spyOn>;
  let asked: string[];
  let answer: boolean;
  let copied: string[];

  beforeEach(async () => {
    asked = [];
    answer = false;
    copied = [];
    vi.spyOn(api, "readNote").mockResolvedValue("첫 줄\n");
    vi.spyOn(api, "writeNote").mockImplementation(() => new Promise(() => {}));
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    useApp.setState({
      vault,
      config: { ...DEFAULT_CONFIG, autosave_ms: 60_000 },
      readMode: false,
      ask: async (title: string) => (asked.push(title), answer),
    });
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (t: string) => void copied.push(t) }, configurable: true });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(app("C:/A")));
    await wait(0);
    await type("저장 안 된 글");
    full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    await act(async () => explode());
    // Another folder opens: the whole screen, its error screen with it, is made anew.
    await act(async () => root.render(app("C:/B")));
    await wait(0);
  });
  afterEach(async () => {
    full.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    unkeptList().forEach(forgetUnkept);
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  });

  it("is still shown, and can be copied", async () => {
    expect(hasUnkept()).toBe(true);
    expect(notice()?.textContent).toContain("보관하지 못한 편집 글");
    expect(notice()?.textContent).toContain(PATH);
    await act(async () => button(notice(), "내용 복사")!.click());
    expect(copied.join()).toContain("첫 줄\n저장 안 된 글");
  });

  it("can be kept again once app data takes it, also after the first folder opens again", async () => {
    await act(async () => root.render(app("C:/A")));
    await wait(0);
    expect(notice()).not.toBeNull();
    full.mockRestore();
    await act(async () => button(notice(), "다시 보관")!.click());
    expect(keptTexts()).toEqual(["첫 줄\n저장 안 된 글"]);
    expect(hasUnkept()).toBe(false);
    expect(notice()).toBeNull();
  });

  it("is given up only when the user confirms", async () => {
    await act(async () => button(notice(), "버리기")!.click());
    expect(asked).toHaveLength(1);
    expect(hasUnkept()).toBe(true);
    answer = true;
    await act(async () => button(notice(), "버리기")!.click());
    expect(hasUnkept()).toBe(false);
    expect(notice()).toBeNull();
  });
});
