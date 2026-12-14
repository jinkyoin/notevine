// @vitest-environment jsdom
// 화면 영역별 오류 경계 (P6, NFR-REL-01). 렌더 예외 하나로 앱 전체가 흰 화면이 되지 않고, 그 영역만
// 오류 안내로 바뀐다. 예외가 나면 열린 편집기의 저장 안 된 글을 바로 보관본(lib/drafts)에 남긴다.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s }));

import { api, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { draftToOffer } from "../lib/drafts";
import { AreaBoundary } from "./ErrorBoundary";
import { Editor } from "./Editor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const PATH = "노트.md";

let host: HTMLDivElement;
let root: Root;
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const view = () => EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
const type = (s: string) => act(() => view().dispatch({ changes: { from: view().state.doc.length, insert: s }, userEvent: "input.type" }));

/** A part of the screen that fails to render once `boom` is on. */
let explode: () => void = () => {};
function Bomb() {
  const [boom, setBoom] = useState(false);
  explode = () => setBoom(true);
  if (boom) throw new Error("그리다 실패");
  return <p>멀쩡함</p>;
}

describe("area error boundaries", () => {
  const initial = useApp.getState();
  beforeEach(() => {
    vi.spyOn(api, "readNote").mockResolvedValue("첫 줄\n");
    // A write that never comes back (a drive that hangs): only the rescue keeps the text.
    vi.spyOn(api, "writeNote").mockImplementation(() => new Promise(() => {}));
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    useApp.setState({ vault, config: { ...DEFAULT_CONFIG, autosave_ms: 60_000 }, readMode: false });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
  });

  it("shows an error in the failed area only; the editor beside it keeps working", async () => {
    await act(async () =>
      root.render(
        <>
          <AreaBoundary>
            <Bomb />
          </AreaBoundary>
          <AreaBoundary>
            <Editor path={PATH} />
          </AreaBoundary>
        </>,
      ),
    );
    await wait(0);
    await type("입력 중");
    await act(async () => explode());

    expect(host.textContent).toContain("이 부분을 표시하지 못했습니다");
    expect(host.textContent).toContain("그리다 실패");
    expect(host.querySelector(".cm-editor")).not.toBeNull();
    // The editor still has its text; nothing is kept aside for it.
    expect(host.textContent).not.toContain("편집 중이던 글은 따로 보관했습니다");
    expect(draftToOffer(vault.root, PATH, "첫 줄\n")).toBeNull();
    await type("계속 입력");
    expect(view().state.doc.toString()).toBe("첫 줄\n입력 중계속 입력");
  });

  it("keeps the open editor's unsaved text when its own area fails, and tries again on request", async () => {
    await act(async () =>
      root.render(
        <AreaBoundary>
          <Bomb />
          <Editor path={PATH} />
        </AreaBoundary>,
      ),
    );
    await wait(0);
    await type("저장 안 된 글");
    await act(async () => explode());

    expect(host.querySelector(".cm-editor")).toBeNull();
    expect(host.textContent).toContain("편집 중이던 글은 따로 보관했습니다");
    // Offered when the note opens again (Editor → draftToOffer).
    expect(draftToOffer(vault.root, PATH, "첫 줄\n")?.text).toBe("첫 줄\n저장 안 된 글");

    const retry = [...host.querySelectorAll("button")].find((b) => b.textContent === "다시 시도")!;
    await act(async () => retry.click());
    await wait(0);
    expect(host.textContent).toContain("멀쩡함");
  });

  it("does not keep anything when the open note has no unsaved edits", async () => {
    await act(async () =>
      root.render(
        <AreaBoundary>
          <Bomb />
          <Editor path={PATH} />
        </AreaBoundary>,
      ),
    );
    await wait(0);
    await act(async () => explode());
    expect(host.textContent).not.toContain("편집 중이던 글은 따로 보관했습니다");
    expect(draftToOffer(vault.root, PATH, "첫 줄\n")).toBeNull();
  });
});
