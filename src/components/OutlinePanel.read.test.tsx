// @vitest-environment jsdom
// SCR-31 목차 패널 (FR-EDT-13), 읽기 모드: 목차를 누르면 그 줄에 쓴 `#` 제목으로 간다.
// 같은 글자·같은 수준의 밑줄 제목(`제목\n---`)이 앞에 있어도 그쪽으로 가지 않는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { api, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { forgetHeadingFolds } from "../editor/headingFold";
import { outlineHost } from "../lib/outlineHost";
import { useOutlinePrefs } from "../lib/outlinePrefs";
import { Editor } from "./Editor";
import { OutlinePanel } from "./OutlinePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const DUP = ["Same title", "---", "", "앞 본문", "", "## Same title", "", "진짜 절", "", "## 다음", "끝"].join("\n");
/** The second review: an HTML heading in the note must not bring back the jump to the underlined one. */
const HTML = DUP + "\n\n<h3>Unrelated HTML heading</h3>\n";
/** The third review: an underlined heading with marks, and HTML in a paragraph (drawn as a heading of its own). */
const MARKED = ["*Same title*", "---", "", "앞 본문", "", "## Same title", "", "진짜 절", "", "## 다음", "끝", "", "text <h3>HTML</h3>"].join("\n");
let note = DUP;

let host: HTMLDivElement;
let root: Root;
let writes = 0;
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const heads = () => [...host.querySelectorAll<HTMLElement>(".note-view > h1, .note-view > h2, .note-view > h3")];
const SCENARIOS: [string, string, string[]][] = [
  ["plain", DUP, ["H2 Same title", "H2 Same title", "H2 다음"]],
  ["with an HTML heading", HTML, ["H2 Same title", "H2 Same title", "H2 다음", "H3 Unrelated HTML heading"]],
  ["underlined with marks, HTML in a paragraph", MARKED, ["H2 Same title", "H2 Same title", "H2 다음", "H3 HTML"]],
];
/** The fourth review: HTML of the same text in a paragraph before the underlined heading. */
const INLINE_FIRST = ["text <h2>Same title</h2>", "", "*Same title*", "---", "", "## Same title", "본문", "", "## 다음", "끝"].join("\n");

describe("outline panel in read mode", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    writes = 0;
    vi.spyOn(api, "readNote").mockImplementation(async () => note);
    vi.spyOn(api, "writeNote").mockImplementation(async () => {
      writes++;
      return { warning: null, conflict: null, moved: null };
    });
    vi.spyOn(api, "listTree").mockResolvedValue([{ name: "dup.md", path: "dup.md", kind: "note" as const, mtime: 0 }]);
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    useApp.setState({ vault, config: { ...DEFAULT_CONFIG, autosave_ms: 30 }, readMode: true, openPath: "dup.md", tabs: [{ path: "dup.md", back: [], forward: [] }] });
    useOutlinePrefs.getState().setOpen(true);
    // Each drawn heading sits 1,000px below the one before it; the scroller's top is 0.
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const k = heads().indexOf(this as HTMLElement);
      return new DOMRect(0, k < 0 ? 0 : 1000 * k, 100, 20);
    });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
  });
  /** Shows `text` as dup.md in read mode, with the outline panel. */
  const show = async (text: string) => {
    note = text;
    await act(async () =>
      root.render(
        <>
          <Editor path="dup.md" />
          <OutlinePanel />
        </>,
      ),
    );
    for (let i = 0; i < 100 && !(heads().length && host.querySelector(".outline-item")); i++) await wait(10);
  };
  afterEach(async () => {
    note = DUP;
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
    forgetHeadingFolds();
  });

  it.each(SCENARIOS)("goes to the # heading, not the underlined one of the same text before it (%s)", async (_, text, drawn) => {
    await show(text);
    expect(heads().map((h) => `${h.tagName} ${h.textContent}`)).toEqual(drawn);
    const items = [...host.querySelectorAll<HTMLButtonElement>(".outline-item")];
    expect(items.map((b) => b.textContent)).toEqual(["Same title", "다음"]);
    const scroller = outlineHost()!.scroller;
    let top = 0;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (v: number) => void (top = v) });

    await act(() => items[0].click());
    expect(top).toBe(1000 - 8); // the second h2 (the # one), 8px below the top
    top = 0;
    await act(() => items[1].click());
    expect(top).toBe(2000 - 8);
    expect(writes).toBe(0);
  });

  // The fourth review: the HTML heading in a paragraph is drawn first, so the # heading is the third.
  it("goes to the # heading when HTML of the same text in a paragraph comes before the underlined one", async () => {
    await show(INLINE_FIRST);
    expect(heads().map((h) => `${h.tagName} ${h.textContent}`)).toEqual(["H2 Same title", "H2 Same title", "H2 Same title", "H2 다음"]);
    const items = [...host.querySelectorAll<HTMLButtonElement>(".outline-item")];
    expect(items.map((b) => b.textContent)).toEqual(["Same title", "다음"]);
    const scroller = outlineHost()!.scroller;
    let top = 0;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (v: number) => void (top = v) });
    await act(() => items[0].click());
    expect(top).toBe(2000 - 8); // the third h2 (the # one)
    top = 0;
    await act(() => items[1].click());
    expect(top).toBe(3000 - 8);
    expect(writes).toBe(0);
  });

  // The third review: a heading with a wiki link shows "노트 › 제목"; with HTML in a paragraph it still goes there.
  it("goes to a heading with a wiki link when HTML in a paragraph adds a heading", async () => {
    await show("앞 본문\n\n## [[Note#Section]]\n본문\n\ntext <h3>HTML</h3>\n");
    expect(heads().map((h) => `${h.tagName} ${h.textContent}`)).toEqual(["H2 Note › Section", "H3 HTML"]);
    const items = [...host.querySelectorAll<HTMLButtonElement>(".outline-item")];
    expect(items.map((b) => b.textContent)).toEqual(["Note"]);
    const scroller = outlineHost()!.scroller;
    let top = 500;
    Object.defineProperty(scroller, "scrollTop", { configurable: true, get: () => top, set: (v: number) => void (top = v) });
    await act(() => items[0].click());
    expect(top).toBe(500 + 0 - 8); // moved: the heading (top 0) is brought 8px below the top
    expect(writes).toBe(0);
  });
});
