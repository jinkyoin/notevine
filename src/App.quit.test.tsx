// @vitest-environment jsdom
// 앱을 끝내는 세 경로(트레이의 [종료], 트레이를 끈 창 닫기, 업데이트 설치·재시작)에서, 저장을 기다리는
// 동안 입력한 글이 사라지지 않는다 (NFR-REL-01). 노트 저장은 백엔드의 작업 스레드에서 돌아 파일 잠금을
// 몇 초 기다릴 수 있고 그동안에도 입력할 수 있으므로, 흉내 백엔드의 저장은 시험이 놓아줄 때까지 기다린다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";

const tauri = vi.hoisted(() => ({
  destroy: vi.fn(async () => {}),
  hide: vi.fn(async () => {}),
  relaunch: vi.fn(async () => {}),
  check: vi.fn(),
  closeRequested: (_e: { preventDefault(): void }): unknown => undefined,
  events: new Map<string, (e: unknown) => void>(),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    destroy: tauri.destroy,
    hide: tauri.hide,
    unminimize: async () => {},
    show: async () => {},
    setFocus: async () => {},
    onCloseRequested: async (f: typeof tauri.closeRequested) => {
      tauri.closeRequested = f;
      return () => {};
    },
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, f: (e: unknown) => void) => {
    tauri.events.set(name, f);
    return () => {};
  }),
}));
vi.mock("@tauri-apps/plugin-updater", () => ({ check: tauri.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: tauri.relaunch }));
vi.mock("./lib/safeHtml", () => ({ safeHtml: (s: string) => s }));
vi.mock("./lock/LockGate", () => ({ default: ({ children }: { children: React.ReactNode }) => children }));
// The panes only, as MainLayout shows them: another note (or a board) is another component.
vi.mock("./components/MainLayout", async () => {
  const { Editor } = await import("./components/Editor");
  const { CanvasView } = await import("./components/CanvasView");
  const { useApp } = await import("./store");
  return {
    MainLayout: () => {
      const path = useApp((s) => s.openPath);
      const split = useApp((s) => s.splitPath);
      const canvas = useApp((s) => s.canvasView);
      return (
        <>
          <main>{canvas ? <CanvasView key={canvas} path={canvas} /> : path && <Editor key={path} path={path} />}</main>
          <aside>{split && <Editor key={`side:${split}`} path={split} side />}</aside>
        </>
      );
    },
  };
});

import { api, type VaultInfo } from "./api";
import App from "./App";
import { DEFAULT_CONFIG, useApp } from "./store";
import { useLock } from "./lock/lockStore";
import { checkForUpdate } from "./updates";
import { resetExitsForTest } from "./exit";
import { forgetUnkept, unkeptList } from "./lib/emergency";
import { dropKeptBoard, keptBoardsOf } from "./lib/keptBoards";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom has no layout: CodeMirror's measuring asks ranges for rectangles.
const noRects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
Range.prototype.getClientRects ??= noRects;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const vault: VaultInfo = { root: "C:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const SHEET = "머리\n\n```sheet\n품목 | 수량\n가 | 2\n```\n";
const LOCKED = { code: "io", message: "다른 프로그램이 파일을 쓰고 있습니다" };

let files: Record<string, string>;
/** Saves wait here until the test lets them go (true) or fails them (false), while `slow`. */
let waiting: { path: string; text: string; end(ok: boolean): void }[];
let slow: boolean;
/** What the disk held when the app ended; null while it runs. */
let atExit: Record<string, string> | null;
let host: HTMLDivElement;
let root: Root;

const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 60)));
async function write(path: string, text: string) {
  if (slow) {
    const ok = await new Promise<boolean>((end) => waiting.push({ path, text, end }));
    if (!ok) throw LOCKED;
  }
  files[path] = text;
}
/** Ends the oldest waiting save. */
async function end(ok = true) {
  await act(async () => waiting.shift()!.end(ok));
  await settle();
}
const view = (pane = "main") => EditorView.findFromDOM(host.querySelector(`${pane} .cm-editor`) as HTMLElement)!;
const text = (pane?: string) => view(pane).state.doc.toString();
const type = (s: string, pane?: string) =>
  act(() => view(pane).dispatch({ changes: { from: view(pane).state.doc.length, insert: s }, userEvent: "input.type" }));
const question = () => useApp.getState().confirm;
async function answer(yes: boolean) {
  const c = question()!;
  await act(async () => {
    useApp.setState({ confirm: null });
    c.resolve(yes);
  });
  await settle();
}
const drafts = () =>
  Object.keys(localStorage)
    .filter((k) => k.startsWith("notevine.draft:"))
    .map((k) => JSON.parse(localStorage.getItem(k)!).text);
const exit = async () => void (atExit ??= { ...files });

/** Lets the update's download finish. */
let downloaded: () => void;
/** `start`: up to where the user goes on typing; `go`: the app is told to end. */
const routes = [
  { name: "[종료] in the tray", start: async () => {}, go: () => act(async () => tauri.events.get("app-quit")!({})), asks: true },
  {
    name: "closing the window with the tray off",
    start: async () => {},
    go: () => act(async () => void tauri.closeRequested({ preventDefault() {} })),
    asks: true,
  },
  {
    name: "installing an update",
    start: async () => {
      await act(async () => void checkForUpdate(false));
      await settle();
      await answer(true);
    },
    go: () => act(async () => downloaded()),
    asks: false,
  },
];
const tray = routes[0].go;

describe("ending the app while a note is being saved", () => {
  const initial = useApp.getState();
  let install: ReturnType<typeof vi.fn<() => Promise<void>>>;
  beforeEach(async () => {
    files = { "a.md": "가\n", "b.md": "나\n", "s.md": SHEET, "보드.canvas": '{"nodes":[],"edges":[]}' };
    waiting = [];
    slow = false;
    atExit = null;
    resetExitsForTest();
    tauri.destroy.mockReset().mockImplementation(exit);
    tauri.hide.mockClear();
    tauri.relaunch.mockReset().mockImplementation(exit);
    // On Windows the installer ends the app from inside install(): it does not come back.
    install = vi.fn(() => exit().then(() => new Promise<void>(() => {})));
    const download = () => new Promise<void>((r) => (downloaded = r));
    tauri.check.mockReset().mockResolvedValue({
      version: "9.9.9",
      body: "",
      download,
      install,
      close: async () => {},
      downloadAndInstall: async () => (await download(), install()),
    });
    vi.spyOn(api, "appSettings").mockResolvedValue({ tray: false } as never);
    vi.spyOn(api, "takeOpenedFile").mockResolvedValue(null as never);
    vi.spyOn(api, "readNote").mockImplementation(async (p) => files[p]);
    vi.spyOn(api, "writeNote").mockImplementation(async (p, t) => {
      await write(p, t);
      return { warning: null, conflict: null, moved: null };
    });
    vi.spyOn(api, "saveCanvas").mockImplementation(async (path, t) => {
      await write(path, t);
      return { conflict: false, path };
    });
    vi.spyOn(api, "listTree").mockImplementation(async () =>
      Object.keys(files).map((path) => ({ name: path, path, kind: path.endsWith(".md") ? ("note" as const) : ("file" as const), mtime: 0 })),
    );
    vi.spyOn(api, "listNotes").mockResolvedValue([]);
    vi.spyOn(api, "allTags").mockResolvedValue([]);
    vi.spyOn(api, "setWorkspace").mockResolvedValue(undefined);
    useLock.setState({ status: null, quitHeld: false });
    useApp.setState({
      vault,
      tree: await api.listTree(),
      config: { ...DEFAULT_CONFIG, autosave_ms: 100_000 },
      readMode: false,
      openPath: "a.md",
      tabs: [{ path: "a.md", back: [], forward: [] }],
    });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => root.render(<App />));
    await settle();
  });
  afterEach(async () => {
    vi.useRealTimers();
    slow = false;
    for (const w of waiting.splice(0)) w.end(true);
    if (question()) await answer(false);
    await act(async () => root.unmount());
    await settle();
    host.remove();
    vi.restoreAllMocks();
    useApp.setState(initial, true);
    unkeptList().forEach(forgetUnkept);
    keptBoardsOf("C:/A").forEach((k) => dropKeptBoard(k.id));
    localStorage.clear();
  });

  for (const { name, start, go, asks } of routes) {
    describe(name, () => {
      // The review's order (P1): A is being saved, B is typed, A is saved.
      it("saves what was typed while the save before it waited", async () => {
        await start();
        await type("A");
        slow = true;
        await go();
        await settle();
        expect(waiting.map((w) => w.text)).toEqual(["가\nA"]);
        await type("B");
        await end();
        expect(atExit).toBeNull();
        expect(waiting.map((w) => w.text)).toEqual(["가\nAB"]);
        await end();
        expect(atExit?.["a.md"]).toBe("가\nAB");
        expect(question()).toBeNull();
      });

      it("stays open when the save fails, and the note can be edited on", async () => {
        await start();
        await type("A");
        slow = true;
        await go();
        await settle();
        await end(false);
        expect(atExit).toBeNull();
        if (asks) await answer(false);
        else expect(useApp.getState().toasts.some((t) => t.message.includes("업데이트를 설치하지 않았습니다"))).toBe(true);
        expect(question()).toBeNull();
        expect(atExit).toBeNull();
        // Typing and saving go on as before.
        slow = false;
        await type("B");
        await act(async () => void (await useApp.getState().flushEditor()));
        expect(files["a.md"]).toBe("가\nAB");
      });

      // Neither a write that never answers nor a user who never stops typing holds the app for ever.
      for (const typing of [false, true])
        it(`stops waiting after a while when ${typing ? "the user keeps typing" : "the file stays locked"}`, async () => {
          await start();
          await type("A");
          slow = true;
          vi.useFakeTimers();
          await go();
          for (let s = 0; s < 12; s += 3) {
            if (typing) {
              await type("b");
              await act(async () => waiting.shift()?.end(true));
            }
            await act(() => vi.advanceTimersByTimeAsync(3000));
          }
          expect(atExit).toBeNull();
          if (asks) expect(question()?.message ?? "").toContain("저장하지 못한 편집이 있습니다");
          else expect(useApp.getState().toasts.map((t) => t.message).join()).toContain("업데이트를 설치하지 않았습니다");
        });

      it("takes no more typing once it ends, and takes it again if ending fails", async () => {
        let fail!: () => void;
        const ending = () => new Promise<void>((_, reject) => (fail = () => reject(new Error("no"))));
        tauri.destroy.mockImplementation(ending);
        install.mockImplementation(ending);
        await start();
        await go();
        await settle();
        expect(fail).toBeTypeOf("function");
        await type("늦은 글");
        expect(text()).toBe("가\n");
        await act(async () => fail());
        await settle();
        await type("다시");
        expect(text()).toBe("가\n다시");
      });
    });
  }

  it("ends without saving once the user says so", async () => {
    await type("A");
    slow = true;
    await tray();
    await settle();
    await end(false);
    await answer(true);
    expect(tauri.destroy).toHaveBeenCalledOnce();
  });

  it("checks again before the restart when the installer comes back", async () => {
    install.mockImplementation(async () => {
      vi.mocked(api.writeNote).mockRejectedValue(LOCKED); // the note can't be saved from here on
    });
    await routes[2].start();
    await routes[2].go();
    await settle();
    expect(install).toHaveBeenCalledOnce();
    expect(tauri.relaunch).not.toHaveBeenCalled();
    expect(useApp.getState().toasts.some((t) => t.message.includes("다시 시작하지 않았습니다"))).toBe(true);
    await type("B");
    expect(text()).toBe("가\nB");
  });

  it("restarts after the update when everything is saved", async () => {
    install.mockImplementation(async () => {});
    await routes[2].start();
    await type("A");
    await routes[2].go();
    await settle();
    expect(tauri.relaunch).toHaveBeenCalledOnce();
    expect(atExit?.["a.md"]).toBe("가\nA");
  });

  describe("with a note closed while its last save waits", () => {
    /** "A" is being saved as b.md opens; "B" typed meanwhile is the closed editor's last save. */
    beforeEach(async () => {
      await type("A");
      slow = true;
      await act(async () => useApp.getState().openNote("b.md"));
      await type("B");
      await end();
      expect(text()).toBe("나\n");
      expect(waiting.map((w) => w.text)).toEqual(["가\nAB"]);
      slow = false;
    });

    it("waits for that save", async () => {
      await tray();
      await settle();
      expect(atExit).toBeNull();
      await end();
      expect(atExit?.["a.md"]).toBe("가\nAB");
    });

    it("ends without asking when the save failed and the text was kept aside", async () => {
      await tray();
      await settle();
      await end(false);
      expect(drafts()).toEqual(["가\nAB"]);
      expect(question()).toBeNull();
      expect(atExit).not.toBeNull();
    });

    it("asks when the text could not be kept aside either", async () => {
      await tray();
      await settle();
      const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new Error("full");
      });
      await end(false);
      full.mockRestore();
      expect(atExit).toBeNull();
      expect(question()).not.toBeNull();
      expect(unkeptList().map((u) => u.text)).toEqual(["가\nAB"]); // still there to copy (UnkeptNotice)
    });

    it("asks when the save never answers", async () => {
      vi.useFakeTimers();
      await tray();
      await act(() => vi.advanceTimersByTimeAsync(11_000));
      expect(atExit).toBeNull();
      expect(question()).not.toBeNull();
    });
  });

  it("saves both panes of a split view", async () => {
    await act(async () => useApp.setState({ splitPath: "b.md" }));
    await settle();
    await type("A");
    slow = true;
    await tray();
    await settle();
    await type("B", "aside"); // the other pane, saved already
    slow = false;
    while (waiting.length) await end();
    expect(atExit).toMatchObject({ "a.md": "가\nA", "b.md": "나\nB" });
  });

  describe("with a sheet cell still being composed", () => {
    const cell = () => host.querySelectorAll<HTMLTextAreaElement>("textarea.cm-sheet-cell")[2];
    const put = (value: string) => {
      cell().value = value;
      cell().dispatchEvent(new Event("input", { bubbles: true }));
    };
    beforeEach(async () => {
      await act(async () => useApp.getState().openNote("s.md"));
      await settle();
      await act(() => {
        cell().focus();
        cell().dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        put("한");
      });
    });

    it("saves the cell's text so far", async () => {
      await tray();
      await settle();
      expect(atExit?.["s.md"]).toBe(SHEET.replace("가 |", "한 |"));
    });

    it("goes on composing when the user stays", async () => {
      slow = true;
      await tray();
      await settle();
      while (waiting.length && !question()) await end(waiting[0].text === SHEET);
      await answer(false);
      expect(atExit).toBeNull();
      slow = false;
      await act(() => {
        cell().focus(); // the question had the focus
        put("한글");
        cell().dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
        cell().blur();
      });
      await act(async () => void (await useApp.getState().flushEditor()));
      expect(files["s.md"]).toBe(SHEET.replace("가 |", "한글 |"));
    });
  });

  describe("with a canvas", () => {
    const cards = (t: string | undefined) => (JSON.parse(t ?? "{}") as { nodes: { text?: string }[] }).nodes;
    const add = async () => {
      const b = [...host.querySelectorAll("button")].find((x) => x.title === "빈 곳을 두 번 눌러도 됩니다")!;
      await act(async () => b.click());
    };
    const card = () => host.querySelector<HTMLTextAreaElement>(".cv-textarea")!;
    beforeEach(async () => {
      await act(async () => useApp.setState({ canvasView: "보드.canvas" }));
      await settle();
      await add();
    });

    it("saves a change made while the board was being saved", async () => {
      slow = true;
      await tray();
      await settle();
      expect(waiting).toHaveLength(1);
      await add();
      slow = false;
      await end();
      expect(cards(atExit?.["보드.canvas"])).toHaveLength(2);
    });

    it("saves the text of the card being written", async () => {
      await act(() => void (card().value = "쓰던 글"));
      await tray();
      await settle();
      expect(cards(atExit?.["보드.canvas"]).map((n) => n.text)).toEqual(["쓰던 글"]);
    });

    it("asks once when the board can't be saved, and the board can be changed on", async () => {
      await act(() => void (card().value = "쓰던 글"));
      vi.mocked(api.saveCanvas).mockRejectedValue(LOCKED);
      await tray();
      await settle();
      expect(atExit).toBeNull();
      expect(vi.mocked(api.saveCanvas)).toHaveBeenCalledOnce();
      await answer(false);
      vi.mocked(api.saveCanvas).mockImplementation(async (path, t) => (await write(path, t), { conflict: false, path }));
      await add();
      await tray();
      await settle();
      expect(cards(atExit?.["보드.canvas"]).map((n) => n.text)).toEqual(["쓰던 글", ""]);
    });

    it("keeps the changes of a board closed meanwhile when its last save fails", async () => {
      slow = true;
      await act(async () => useApp.setState({ canvasView: null }));
      expect(waiting).toHaveLength(1);
      slow = false;
      await tray();
      await settle();
      expect(atExit).toBeNull();
      await end(false);
      expect(atExit).not.toBeNull();
      expect(keptBoardsOf("C:/A").map((k) => cards(k.text).length)).toEqual([1]);
    });
  });

  // The app ends one way at a time: two that overlap must not undo each other's lock on typing.
  describe("when two ways of ending overlap", () => {
    const [, closing, updating] = routes.map((r) => r.go);
    const toasts = () => useApp.getState().toasts.map((t) => t.message).join("\n");
    /** Calls wait here until the test ends them: null for done, else the error. */
    const held = () => {
      const calls: ((error: Error | null) => void)[] = [];
      return { calls, start: () => new Promise<void>((resolve, reject) => calls.push((e) => (e ? reject(e) : resolve()))) };
    };
    const finish = async (calls: ((error: Error | null) => void)[], error: Error | null = null) => {
      await act(async () => calls.shift()!(error));
      await settle();
    };
    const no = new Error("no");
    let destroys: ReturnType<typeof held>;
    let installs: ReturnType<typeof held>;
    beforeEach(() => {
      destroys = held();
      installs = held();
      tauri.destroy.mockImplementation(() => destroys.start().then(exit));
      install.mockImplementation(installs.start);
    });
    /** The update is downloaded and its installer runs. */
    const installing = async () => {
      await routes[2].start();
      await updating();
      await settle();
      expect(install).toHaveBeenCalledOnce();
    };

    // The review's order (P1).
    it("loses nothing typed when the install fails after [종료]", async () => {
      await installing();
      await tray();
      await settle();
      await finish(installs.calls, no);
      await type("늦은 글"); // only taken if it can still be saved
      await finish(destroys.calls);
      expect(atExit?.["a.md"]).toBe(text());
      expect(tauri.destroy).toHaveBeenCalledOnce();
    });

    it("quits once the install fails, saving again first, however often it was asked", async () => {
      await installing();
      await tray();
      await closing();
      await tray();
      await settle();
      expect(tauri.destroy).not.toHaveBeenCalled();
      vi.mocked(api.writeNote).mockClear();
      await finish(installs.calls, no);
      expect(api.writeNote).toHaveBeenCalled();
      expect(tauri.destroy).toHaveBeenCalledOnce();
      await finish(destroys.calls);
      expect(tauri.destroy).toHaveBeenCalledOnce();
    });

    it("asks once when the install fails and the note can't be saved; staying, the note can be edited on", async () => {
      await installing();
      await tray();
      await tray();
      vi.mocked(api.writeNote).mockRejectedValue(LOCKED);
      await finish(installs.calls, no);
      expect(question()).not.toBeNull();
      await answer(false);
      expect(question()).toBeNull();
      expect(tauri.destroy).not.toHaveBeenCalled();
      await type("B");
      expect(text()).toBe("가\nB");
    });

    it("quits instead of restarting when asked before the restart", async () => {
      await installing();
      await tray();
      await finish(installs.calls);
      expect(tauri.relaunch).not.toHaveBeenCalled();
      expect(toasts()).toContain("다음에 앱을 켤 때");
      expect(tauri.destroy).toHaveBeenCalledOnce();
    });

    it("quits when asked while the update's last save waits and fails", async () => {
      await routes[2].start();
      await type("A");
      slow = true;
      await updating();
      await settle();
      await tray();
      await end(false);
      expect(toasts()).toContain("업데이트를 설치하지 않았습니다");
      slow = false;
      while (waiting.length) await end();
      expect(install).not.toHaveBeenCalled();
      await finish(destroys.calls);
      expect(atExit?.["a.md"]).toBe("가\nA");
    });

    it("does not install while [종료] is ending the app, only after that failed", async () => {
      await routes[2].start();
      await type("A");
      await tray();
      await settle();
      expect(tauri.destroy).toHaveBeenCalledOnce();
      await updating();
      await settle();
      expect(install).not.toHaveBeenCalled();
      await type("늦은 글");
      expect(text()).toBe("가\nA");
      await finish(destroys.calls, no);
      expect(install).toHaveBeenCalledOnce();
      // The installer fails too: nothing is left to end the app, and typing goes on.
      await finish(installs.calls, no);
      await type("B");
      expect(text()).toBe("가\nAB");
    });

    it("quits during the download, and never installs", async () => {
      await routes[2].start();
      await type("A");
      await tray();
      await settle();
      await finish(destroys.calls);
      expect(atExit?.["a.md"]).toBe("가\nA");
      await updating();
      await settle();
      expect(install).not.toHaveBeenCalled();
    });

    it("does not install when the user, asked during the download, stays", async () => {
      await routes[2].start();
      await type("A");
      vi.mocked(api.writeNote).mockRejectedValueOnce(LOCKED);
      await tray();
      await settle();
      expect(question()).not.toBeNull();
      await updating();
      await settle();
      await answer(false);
      expect(install).not.toHaveBeenCalled();
      expect(toasts()).toContain("업데이트를 설치하지 않았습니다");
      await type("B");
      expect(text()).toBe("가\nAB");
    });

    it("ends once when the window is closed and [종료] chosen together, and tries again if that failed", async () => {
      await closing();
      await settle();
      await tray();
      await closing();
      await settle();
      expect(tauri.destroy).toHaveBeenCalledOnce();
      await finish(destroys.calls, no);
      expect(tauri.destroy).toHaveBeenCalledTimes(2);
      await finish(destroys.calls, no);
      expect(tauri.destroy).toHaveBeenCalledTimes(2);
      await type("B");
      expect(text()).toBe("가\nB");
    });

    it("does not ask again at once when the user stays, though asked to quit meanwhile", async () => {
      vi.mocked(api.writeNote).mockRejectedValue(LOCKED);
      await closing();
      await settle();
      expect(question()).not.toBeNull();
      await tray();
      await closing();
      await settle();
      await answer(false);
      expect(question()).toBeNull();
      await tray(); // a new one asks
      await settle();
      expect(question()).not.toBeNull();
    });
  });
});
