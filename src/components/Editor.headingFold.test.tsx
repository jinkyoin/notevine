// @vitest-environment jsdom
// SCR-04 제목 접기·SCR-31 목차 패널 (FR-EDT-13·14): 노트 편집기와 함께. 접기는 글을 바꾸지 않고,
// 검색·링크·목차 이동으로 접힌 곳에 가면 펴지고, 시트·칸 합치기와 함께 동작한다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { undo } from "@codemirror/commands";
import { ensureSyntaxTree, foldedRanges } from "@codemirror/language";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/safeHtml", () => ({ safeHtml: (s: string) => s, safeInlineHtmlMany: (list: string[]) => list }));

import { api, type VaultInfo } from "../api";
import { DEFAULT_CONFIG, useApp } from "../store";
import { forgetHeadingFolds, foldAllHeadings, headingFoldRange, toggleHeadingLine, unfoldAllHeadings } from "../editor/headingFold";
import { useOutlinePrefs } from "../lib/outlinePrefs";
import { outlineCommands } from "../outlineCommands";
import { availableCommands, registerCommands, runCommand } from "../commands";
import { CommandPalette } from "./CommandPalette";
import { Editor } from "./Editor";
import { OutlinePanel } from "./OutlinePanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const NOTE = [
  "---", // 1
  "type: 제안서",
  "---",
  "# 제안서", // 4
  "요약",
  "",
  "## 1. 사업 개요", // 7
  "개요 본문",
  "",
  "```sheet", // 10
  "가 | 나",
  "영업 | 1",
  "총무 | ",
  "```",
  "", // 15
  "## 2. 추진 전략", // 16
  "전략 본문",
  "```",
  "## 코드 안",
  "```", // 20
  "### 2.1 세부",
  "세부 본문",
  "",
  "## 3. 일정", // 24
  "일정 본문",
  "",
].join("\n");

let files: Record<string, string>;
let writes: { path: string; text: string }[];
let host: HTMLDivElement;
let root: Root;
let unregister = () => {};

function Screen() {
  const path = useApp((s) => s.openPath);
  return (
    <>
      {path && <Editor key={path} path={path} />}
      <OutlinePanel />
      <CommandPalette />
    </>
  );
}
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const view = () => EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
const text = () => view().state.doc.toString();
const ready = async () => {
  for (let i = 0; i < 100 && !host.querySelector(".cm-editor"); i++) await wait(5);
  ensureSyntaxTree(view().state, view().state.doc.length, 5000);
  await act(() => view().dispatch({ selection: { anchor: 0 } }));
};
/** Folded ranges as [heading line, last hidden line]. */
const folds = () => {
  const out: [number, number][] = [];
  const { doc } = view().state;
  foldedRanges(view().state).between(0, doc.length, (from, to) => {
    out.push([doc.lineAt(from).number, doc.lineAt(to).number]);
  });
  return out.sort((a, b) => a[0] - b[0]);
};
const fold = (line: number) => act(() => void toggleHeadingLine(view(), line));
const shown = () => host.querySelector(".cm-content")!.textContent ?? "";
// Not the gutter's hidden spacer, which only sets its width.
const marks = () => [...host.querySelectorAll<HTMLElement>(".cm-hf-mark")].filter((m) => m.parentElement!.style.visibility !== "hidden").map((m) => m.className.replace("cm-hf-mark ", ""));
const open = async (path: string, line?: number) => {
  await act(async () => useApp.getState().openNote(path, line));
  for (let i = 0; i < 100 && view()?.state.doc.toString() !== files[path]; i++) await wait(5);
  await wait(10);
};

describe("heading folding in the note editor", () => {
  const initial = useApp.getState();
  beforeEach(async () => {
    files = { "a.md": NOTE, "b.md": "# 둘째\n본문\n" };
    writes = [];
    vi.spyOn(api, "readNote").mockImplementation(async (p) => files[p]);
    vi.spyOn(api, "writeNote").mockImplementation(async (path, t) => {
      writes.push({ path, text: t });
      files[path] = t;
      return { warning: null, conflict: null, moved: null };
    });
    vi.spyOn(api, "listTree").mockImplementation(async () => Object.keys(files).map((path) => ({ name: path, path, kind: "note" as const, mtime: 0 })));
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    useApp.setState({ vault, config: { ...DEFAULT_CONFIG, autosave_ms: 30 }, readMode: false, openPath: "a.md", tabs: [{ path: "a.md", back: [], forward: [] }] });
    useOutlinePrefs.getState().setOpen(true);
    unregister = registerCommands(outlineCommands());
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root.render(<Screen />));
    await ready();
  });
  afterEach(async () => {
    unregister();
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    localStorage.clear();
    forgetHeadingFolds();
  });

  it("marks headings with something under them, not # lines in code or properties", () => {
    expect(marks()).toEqual(["cm-hf-h1", "cm-hf-h2", "cm-hf-h2", "cm-hf-h3", "cm-hf-h2"]);
    expect(headingFoldRange(view().state, 19)).toBeNull(); // ## in a code block
    expect(headingFoldRange(view().state, 2)).toBeNull();
  });

  it("folds up to the next heading of the same or a higher level, without touching the text", async () => {
    await fold(16);
    expect(folds()).toEqual([[16, 23]]);
    expect(shown()).not.toContain("전략 본문");
    expect(shown()).not.toContain("세부 본문");
    expect(shown()).toContain("일정 본문");
    expect(marks()).toContain("cm-hf-h2 folded");
    await fold(16);
    expect(folds()).toEqual([]);
    expect(shown()).toContain("세부 본문");
    // Folding is not an edit: nothing is written.
    await wait(120);
    expect(text()).toBe(NOTE);
    expect(writes).toEqual([]);
    expect(useApp.getState().docText).toBe(NOTE);
  });

  it("folds and unfolds everything by command, keeping the cursor in sight", async () => {
    await act(() => view().dispatch({ selection: { anchor: view().state.doc.line(22).from + 2 } }));
    await act(() => void runCommand("editor.foldAll"));
    expect(folds()).toEqual([
      [4, 26],
      [7, 15],
      [16, 23],
      [21, 23],
      [24, 26],
    ]);
    // The cursor was in "### 2.1": it moves to the end of the outermost heading hiding it.
    expect(view().state.selection.main.head).toBe(view().state.doc.line(4).to);
    expect(shown()).not.toContain("요약");
    await act(() => void runCommand("editor.unfoldAll"));
    expect(folds()).toEqual([]);
    expect(text()).toBe(NOTE);
    await wait(120);
    expect(writes).toEqual([]);
  });

  it("has no fold commands in read mode", async () => {
    await act(async () => useApp.getState().setReadMode(true));
    expect(runCommand("editor.foldAll")).toBe(false);
    await act(async () => useApp.getState().setReadMode(false));
    expect(runCommand("editor.foldAll")).toBe(true);
  });

  it("unfolds when a jump (search hit, [[#제목]] link) lands in a folded part", async () => {
    await act(() => void foldAllHeadings(view()));
    // A search hit on "세부 본문" (line 22).
    await open("a.md", 22);
    expect(view().state.selection.main.head).toBe(view().state.doc.line(22).from);
    expect(folds()).toEqual([[7, 15], [24, 26]]);
    expect(shown()).toContain("세부 본문");

    // [[#3. 일정]]: only the fold around the heading opens ("# 제안서"); its own fold and the
    // other sections stay folded.
    await act(() => void foldAllHeadings(view()));
    await act(async () => useApp.getState().followLink("", "3. 일정"));
    expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(24);
    expect(folds()).toEqual([
      [7, 15],
      [16, 23],
      [21, 23],
      [24, 26],
    ]);
    expect(text()).toBe(NOTE);
  });

  it("hides a sheet in a folded part and brings it back working", async () => {
    await fold(7);
    expect(host.querySelector(".cm-sheet")).toBeNull();
    await fold(7);
    expect(host.querySelector(".cm-sheet")).not.toBeNull();
    // Cells still edit the note.
    const cell = host.querySelector<HTMLTextAreaElement>('textarea[data-r="1"][data-c="1"]')!;
    await act(() => {
      cell.focus();
      cell.value = "5";
      cell.dispatchEvent(new Event("input", { bubbles: true }));
      cell.blur();
    });
    expect(text()).toContain("영업 | 5");
  });

  it("hides a condition table in a folded part and brings it back, without touching the note", async () => {
    vi.spyOn(api, "queryTable").mockRejectedValue("no index");
    files["q.md"] = "# 모음\n\n```query\nfolder: 회의\n```\n\n# 다음\n본문";
    await open("q.md");
    ensureSyntaxTree(view().state, view().state.doc.length, 5000);
    await act(() => view().dispatch({ selection: { anchor: 0 } }));
    expect(host.querySelector(".query-block")).not.toBeNull();
    await fold(1);
    expect(folds()).toEqual([[1, 6]]);
    expect(host.querySelector(".query-block")).toBeNull();
    await fold(1);
    expect(host.querySelector(".query-block")).not.toBeNull();
    expect(text()).toBe(files["q.md"]);
    expect(writes).toEqual([]);
  });

  describe.each(["sheet", "table"])("text typed into a %s cell not yet left", (kind) => {
    const table = kind === "table";
    /** As browsers do (jsdom doesn't): an element going off the page with the focus in it loses the focus first. */
    const blurOnRemoval = () => {
      let busy = false;
      const leave = (n: unknown) => {
        const a = document.activeElement;
        if (busy || !a || a === document.body || !(n instanceof Node) || !n.contains(a)) return;
        busy = true;
        a.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
        busy = false;
      };
      const { remove } = Element.prototype;
      const { removeChild, replaceChild } = Node.prototype;
      vi.spyOn(Element.prototype, "remove").mockImplementation(function (this: Element) {
        leave(this);
        remove.call(this);
      });
      vi.spyOn(Node.prototype, "removeChild").mockImplementation(function (this: Node, n) {
        leave(n);
        return removeChild.call(this, n) as never;
      });
      vi.spyOn(Node.prototype, "replaceChild").mockImplementation(function (this: Node, n, old) {
        leave(old);
        return replaceChild.call(this, n, old) as never;
      });
    };
    let errors: unknown[];
    const onError = (e: ErrorEvent) => {
      errors.push(e.error);
      e.preventDefault();
    };
    beforeEach(() => {
      errors = [];
      window.addEventListener("error", onError);
    });
    afterEach(() => window.removeEventListener("error", onError));

    const type = async () => {
      blurOnRemoval();
      const cell = host.querySelector<HTMLTextAreaElement>('textarea[data-r="1"][data-c="1"]')!;
      await act(() => {
        cell.focus();
        cell.value = "77";
        cell.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(text()).toContain(table ? "| 영업 | 1 |" : "영업 | 1\n"); // not written while typing
    };
    const kept = async (path: string) => {
      await wait(100);
      expect(host.querySelector(".cm-sheet")).toBeNull();
      expect(text()).toBe(NOTE_OF[path].replace("영업 | 1", "영업 | 77").replace("\n총무 | \n", "\n총무\n"));
      expect(files[path]).toBe(text());
      expect(errors).toEqual([]);
    };
    const LONG = "# 시트\n\n```sheet\n가 | 나\n영업 | 1\n```\n" + "\n줄".repeat(2000);
    const asTable = (note: string) => note.replace(/```sheet\n(.*)\n([^]*?)\n```/, (_, head, body) => [head, "--- | ---", ...body.split("\n")].map((l: string) => `| ${l} |`).join("\n"));
    const NOTE_OF: Record<string, string> = table ? { "t.md": asTable(NOTE), "long.md": asTable(LONG) } : { "a.md": NOTE, "long.md": LONG };
    const SHORT = table ? "t.md" : "a.md";

    it.each([
      ["its section", 7],
      ["the section around it", 4],
    ])("is kept when the mark of %s is pressed", async (_, line) => {
      if (table) {
        files[SHORT] = NOTE_OF[SHORT];
        await open(SHORT);
      }
      await type();
      await fold(line);
      await kept(SHORT);
      expect(folds().map((f) => f[0])).toEqual([line]);
      await fold(line);
      expect(host.querySelector<HTMLTextAreaElement>('textarea[data-r="1"][data-c="1"]')!.value).toBe("77");
      // One step back in history, like any cell edit.
      await act(() => void undo(view()));
      expect(text()).toBe(NOTE_OF[SHORT]);
    });

    it("is kept when the sheet is scrolled off the page", async () => {
      files["long.md"] = NOTE_OF["long.md"];
      await open("long.md");
      await type();
      await act(() => view().dispatch({ effects: EditorView.scrollIntoView(view().state.doc.length) }));
      await kept("long.md");
    });
  });

  it("keeps folds below in place while a sheet above merges cells", async () => {
    await fold(16);
    await fold(24);
    const cell = (r: number, c: number) => host.querySelector<HTMLTextAreaElement>(`textarea[data-r="${r}"][data-c="${c}"]`)!;
    await act(async () => {
      cell(1, 1).focus();
      cell(1, 1).dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", shiftKey: true, bubbles: true, cancelable: true }));
      host.querySelector<HTMLButtonElement>("button[data-act=merge]")!.click();
    });
    expect(text()).toContain("총무 | {^}");
    // The folds still start at their headings and hide the same text.
    const { doc } = view().state;
    const hidden: string[] = [];
    foldedRanges(view().state).between(0, doc.length, (from, to) => {
      hidden.push(doc.lineAt(from).text + "|" + doc.sliceString(from, to).split("\n").length);
    });
    expect(hidden).toEqual(["## 2. 추진 전략|8", "## 3. 일정|3"]);
  });

  it("lets a heading go unfolded when its # is deleted", async () => {
    await fold(24);
    const at = view().state.doc.line(24).from;
    await act(() => view().dispatch({ changes: { from: at, to: at + 3 }, userEvent: "delete" }));
    await act(async () => {});
    expect(folds()).toEqual([]);
    expect(shown()).toContain("일정 본문");
  });

  it("remembers folds while other notes are shown (not in the file)", async () => {
    await fold(16);
    await open("b.md");
    expect(text()).toBe("# 둘째\n본문\n");
    expect(folds()).toEqual([]);
    await open("a.md");
    await act(async () => {});
    expect(folds()).toEqual([[16, 23]]);
    expect(files["a.md"]).toBe(NOTE);
    expect(writes).toEqual([]);
  });

  it("lists the headings in the outline panel and goes to one, opening a fold around it", async () => {
    await wait(300); // the editor hands its text over after 250 ms
    const items = () => [...host.querySelectorAll<HTMLButtonElement>(".outline-item")];
    expect(items().map((b) => b.textContent)).toEqual(["제안서", "1. 사업 개요", "2. 추진 전략", "2.1 세부", "3. 일정"]);
    expect(host.querySelector(".outline-panel .count")!.textContent).toBe("5");

    await fold(16);
    await act(() => items()[3].click());
    expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(21);
    expect(folds()).toEqual([]);
    expect(text()).toBe(NOTE);

    // Typing a heading shows up in the outline.
    await act(() => view().dispatch({ changes: { from: view().state.doc.length, insert: "## 4. 예산\n" }, userEvent: "input.type" }));
    await wait(300);
    expect(items().map((b) => b.textContent)).toContain("4. 예산");

    // Hidden by command: the panel goes, the editor stays.
    await act(() => void runCommand("view.outline"));
    expect(host.querySelector(".outline-panel")).toBeNull();
    expect(useOutlinePrefs.getState().open).toBe(false);
    await act(() => void runCommand("view.outline"));
    expect(host.querySelector(".outline-panel")).not.toBeNull();
  });

  it("still opens the properties summary for editing (its spacing is now a wrapper's padding)", async () => {
    await act(() => view().dispatch({ selection: { anchor: view().state.doc.line(5).from } }));
    const summary = host.querySelector<HTMLElement>(".cm-fm-box > .cm-fm-summary")!;
    expect(summary.textContent).toContain("type: 제안서");
    await act(() => void summary.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })));
    expect(view().state.selection.main.head).toBe(4);
    expect(host.querySelector(".cm-fm-summary")).toBeNull(); // the YAML lines are shown instead
  });

  it("unfold all with nothing folded does nothing", () => {
    expect(unfoldAllHeadings(view())).toBe(false);
  });

  // Review fix 1: the palette lists the fold commands and runs them once it has closed.
  it("lists the fold commands in the open command palette and runs one from it", async () => {
    const TITLES = ["제목 모두 접기", "제목 모두 펴기", "현재 제목 접기/펴기"];
    await act(() => useApp.getState().setModal("palette"));
    const rows = () => [...host.querySelectorAll<HTMLElement>(".palette-list li")];
    expect(rows().map((li) => li.querySelector("span")!.textContent)).toEqual(expect.arrayContaining(TITLES));
    await act(() => rows().find((li) => li.textContent!.startsWith("제목 모두 접기"))!.click());
    expect(host.querySelector(".palette")).toBeNull();
    await wait(20); // the palette runs the command after it is gone
    expect(folds()).toEqual([[4, 26], [7, 15], [16, 23], [21, 23], [24, 26]]);
    expect(writes).toEqual([]);
    // Any other dialog still turns them off.
    await act(() => useApp.getState().setModal("settings"));
    expect(availableCommands().map((c) => c.id)).not.toContain("editor.foldAll");
    expect(runCommand("editor.unfoldAll")).toBe(false);
    expect(folds()).not.toEqual([]);
  });

  // Review fix 2: a shorter fence inside a longer one does not end the code.
  it("keeps # lines inside a longer fence out of the outline and the folds", async () => {
    files["long.md"] = ["# Outer", "body", "````md", "```", "# fake in code", "code body", "````", "# Real", "real body"].join("\n");
    await open("long.md");
    ensureSyntaxTree(view().state, view().state.doc.length, 5000);
    await wait(300);
    expect([...host.querySelectorAll(".outline-item")].map((el) => el.textContent)).toEqual(["Outer", "Real"]);
    expect(marks()).toEqual(["cm-hf-h1", "cm-hf-h1"]); // Outer and Real, none in the code
    await act(() => void runCommand("editor.foldAll"));
    expect(folds()).toEqual([[1, 7], [8, 9]]);
    await act(() => void unfoldAllHeadings(view()));
    expect(headingFoldRange(view().state, 1)).toEqual({ from: view().state.doc.line(1).to, to: view().state.doc.line(7).to });
    expect(headingFoldRange(view().state, 5)).toBeNull();
    expect(text()).toBe(files["long.md"]);
    expect(writes).toEqual([]);
  });

  // Second review fix 1: a fence in a list item ends with the item, so the next heading is a heading.
  it("ends a fence in a list item with the item: the next section is listed, folded and linked on its own", async () => {
    files["list.md"] = "# Outer\n- item\n  ````md\n  ```\n\n# Real\nbody ^ok";
    await open("list.md");
    ensureSyntaxTree(view().state, view().state.doc.length, 5000);
    await wait(300);
    expect([...host.querySelectorAll(".outline-item")].map((el) => el.textContent)).toEqual(["Outer", "Real"]);
    await act(() => void runCommand("editor.foldAll"));
    expect(folds()).toEqual([[1, 5], [6, 7]]);
    await act(() => void unfoldAllHeadings(view()));
    expect(headingFoldRange(view().state, 1)).toEqual({ from: view().state.doc.line(1).to, to: view().state.doc.line(5).to });
    // [[#Real]] and [[#^ok]] land on their lines.
    await act(async () => void (await useApp.getState().followLink("", "Real")));
    expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(6);
    await act(async () => void (await useApp.getState().followLink("", "^ok")));
    expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(7);
    expect(text()).toBe(files["list.md"]);
    expect(writes).toEqual([]);
  });

  // Third review fix 1: a `>` line in a list item's code is code, not a quote ending the list item.
  it("keeps a > line in a list item's code as code: folds, outline and links stay right", async () => {
    files["quote.md"] = "# Outer\n- item\n  ```md\n  > quoted code\n  # fake\n  fake ^bad\n  ```\n\n# Real\nreal ^ok";
    await open("quote.md");
    ensureSyntaxTree(view().state, view().state.doc.length, 5000);
    await wait(300);
    expect([...host.querySelectorAll(".outline-item")].map((el) => el.textContent)).toEqual(["Outer", "Real"]);
    await act(() => void runCommand("editor.foldAll"));
    expect(folds()).toEqual([[1, 8], [9, 10]]);
    await act(() => void unfoldAllHeadings(view()));
    await act(async () => void (await useApp.getState().followLink("", "Real")));
    expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(9);
    await act(async () => void (await useApp.getState().followLink("", "^ok")));
    expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(10);
    expect(text()).toBe(files["quote.md"]);
    expect(writes).toEqual([]);
  });

  // Fourth review fix 1: after a quote in a list item, a long fence is still in the item and ends with it.
  it("ends a long fence after a quote in a list item with the item: folds, outline and links stay right", async () => {
    files["lq.md"] = "# Outer\n- item\n  > quote\n\n  ````md\n  ```\n\n# Real\nreal ^ok";
    await open("lq.md");
    ensureSyntaxTree(view().state, view().state.doc.length, 5000);
    await wait(300);
    expect([...host.querySelectorAll(".outline-item")].map((el) => el.textContent)).toEqual(["Outer", "Real"]);
    await act(() => void runCommand("editor.foldAll"));
    expect(folds()).toEqual([[1, 7], [8, 9]]);
    await act(() => void unfoldAllHeadings(view()));
    await act(async () => void (await useApp.getState().followLink("", "Real")));
    expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(8);
    await act(async () => void (await useApp.getState().followLink("", "^ok")));
    expect(view().state.doc.lineAt(view().state.selection.main.head).number).toBe(9);
    expect(text()).toBe(files["lq.md"]);
    expect(writes).toEqual([]);
  });

  // Review fix 3: with a byte order mark before the properties, a YAML # comment is still no heading.
  it("does not fold a YAML comment in properties after a byte order mark, and edits them whole", async () => {
    files["bom.md"] = "\ufeff---\ntitle: sample\n# yaml comment\n---\n# Real\nbody";
    await open("bom.md");
    ensureSyntaxTree(view().state, view().state.doc.length, 5000);
    await act(() => view().dispatch({ selection: { anchor: view().state.doc.line(5).from } }));
    await act(() => void runCommand("editor.foldAll"));
    expect(folds()).toEqual([[5, 6]]);
    expect(headingFoldRange(view().state, 3)).toBeNull();
    const summary = host.querySelector<HTMLElement>(".cm-fm-summary")!;
    await act(() => void summary.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })));
    expect(host.querySelector(".cm-fm-summary")).toBeNull();
    expect(shown().match(/---/g)?.length).toBe(2);
    expect(shown()).toContain("# yaml comment");
    expect(text()).toBe(files["bom.md"]);
    expect(writes).toEqual([]);
  });
});
