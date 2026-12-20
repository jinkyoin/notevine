// @vitest-environment jsdom
// SCR-07 "링크 안 된 언급"(FR-LNK-08): 목록을 보여 주고, 줄마다·모두 링크로 바꾼다.
// 닫힌 노트는 목록을 만든 노트 폴더를 붙여 백엔드에 맡기고, 열린 노트는 편집기에 넣는다(UnlinkedMentions.editor.test).
// 그사이 노트 폴더가 바뀌거나 패널이 닫히면 아무것도 쓰지 않는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { api, type Mention, type Mentions, type VaultInfo } from "../api";
import { useApp } from "../store";
import { registerLiveEditor } from "../lib/liveEditors";
import { UnlinkedMentions } from "./UnlinkedMentions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const m = (path: string, line: number, text: string, link: string): Mention => ({
  path,
  title: path.replace(/\.md$/, ""),
  line,
  at: 0,
  text,
  link,
  before: "",
  after: "와 회의",
});
const found: Mentions = {
  items: [m("회의.md", 3, "KYWA", "[[한국청소년활동진흥원|KYWA]]"), m("회의.md", 5, "kywa", "[[한국청소년활동진흥원|kywa]]"), m("메모.md", 1, "KYWA", "[[KYWA]]")],
  total: 3,
  took_ms: 1,
};

const info = (root: string): VaultInfo => ({ root, name: root, drive: null, store_dir: "", store_on_this_pc: false, store_warning: null });
const initial = useApp.getState();

let host: HTMLDivElement;
let root: Root;
const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const buttons = (label: string) => [...host.querySelectorAll("button")].filter((b) => b.textContent === label);

beforeEach(() => {
  localStorage.clear();
  useApp.setState({ vault: info("E:/A"), switchLocked: false });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  useApp.setState(initial, true);
});

describe("UnlinkedMentions", () => {
  it("lists mentions grouped by note and links one line", async () => {
    const list = vi.spyOn(api, "unlinkedMentions").mockResolvedValue(found);
    const link = vi.spyOn(api, "linkMentions").mockResolvedValue({ linked: 1, skipped: 0, notes: ["회의.md"], texts: [""], failed: [] });
    const seq = useApp.getState().externalSeq;
    act(() => root.render(<UnlinkedMentions path="기관/한국청소년활동진흥원.md" />));
    await flush();
    expect(list).toHaveBeenCalledWith("기관/한국청소년활동진흥원.md", false);
    expect(host.querySelector(".mentions-toggle")?.textContent).toContain("3");
    expect([...host.querySelectorAll(".bl-title")].map((e) => e.textContent)).toEqual(["회의", "메모"]);
    expect(host.querySelector(".mention-line mark")?.textContent).toBe("KYWA");

    await act(async () => buttons("링크로 바꾸기")[1].click());
    await flush();
    // With the note folder the list was made in: the backend refuses another one.
    expect(link).toHaveBeenCalledWith("E:/A", "기관/한국청소년활동진흥원.md", [{ path: "회의.md", line: 5, at: 0, text: "kywa" }], false);
    // The rewritten note is told to reload if open.
    expect(useApp.getState().externalSeq).toBe(seq + 1);
    expect(useApp.getState().externalPaths).toEqual(["회의.md"]);
  });

  it("links all closed notes in one request", async () => {
    vi.spyOn(api, "unlinkedMentions").mockResolvedValue(found);
    const link = vi.spyOn(api, "linkMentions").mockResolvedValue({ linked: 3, skipped: 0, notes: ["메모.md", "회의.md"], texts: ["", ""], failed: [] });
    act(() => root.render(<UnlinkedMentions path="a.md" />));
    await flush();
    await act(async () => buttons("모두 바꾸기")[0].click());
    await flush();
    expect(link).toHaveBeenCalledOnce();
    expect(link.mock.calls[0][2]).toHaveLength(3);
  });

  // Review fix (P1): a request started in folder A must not run in folder B.
  it("writes nothing when the note folder changes while an open note saves first", async () => {
    vi.spyOn(api, "unlinkedMentions").mockResolvedValue(found);
    const link = vi.spyOn(api, "linkMentions");
    const plan = vi.spyOn(api, "linkMentionsText");
    const toast = vi.fn();
    useApp.setState({ toast });
    let saved!: (ok: boolean) => void;
    const off = registerLiveEditor({
      root: "E:/A",
      path: "회의.md",
      side: false,
      text: () => "KYWA와 회의",
      replace: () => true,
      save: () => new Promise<boolean>((r) => (saved = r)),
    });
    act(() => root.render(<UnlinkedMentions path="a.md" />));
    await flush();
    await act(async () => buttons("모두 바꾸기")[0].click());
    act(() => useApp.setState({ vault: info("E:/B") }));
    await act(async () => saved(true));
    await flush();
    expect(plan).not.toHaveBeenCalled();
    expect(link).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith("노트 폴더가 바뀌어 링크로 바꾸지 않았습니다", "error");
    off();
  });

  it("writes nothing once the panel is gone, and not while a folder switch runs", async () => {
    vi.spyOn(api, "unlinkedMentions").mockResolvedValue(found);
    const link = vi.spyOn(api, "linkMentions");
    let saved!: (ok: boolean) => void;
    const off = registerLiveEditor({
      root: "E:/A",
      path: "회의.md",
      side: false,
      text: () => "KYWA와 회의",
      replace: () => true,
      save: () => new Promise<boolean>((r) => (saved = r)),
    });
    act(() => root.render(<UnlinkedMentions path="a.md" />));
    await flush();
    await act(async () => buttons("모두 바꾸기")[0].click());
    act(() => root.render(<div />)); // a folder switch takes the panel away
    await act(async () => saved(true));
    await flush();
    expect(link).not.toHaveBeenCalled();
    off();

    act(() => root.render(<UnlinkedMentions path="a.md" />));
    await flush();
    useApp.setState({ switchLocked: true });
    await act(async () => buttons("모두 바꾸기")[0].click());
    await flush();
    expect(link).not.toHaveBeenCalled();
  });

  it("waits for a pause after saves, and does not look while folded", async () => {
    const list = vi.spyOn(api, "unlinkedMentions").mockResolvedValue(found);
    act(() => root.render(<UnlinkedMentions path="a.md" />));
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
    act(() => useApp.setState({ savedSeq: useApp.getState().savedSeq + 1 }));
    await flush();
    expect(list).toHaveBeenCalledTimes(1); // typing: not on every save
    await act(() => new Promise<void>((r) => setTimeout(r, 1600)));
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => host.querySelector<HTMLButtonElement>(".mentions-toggle")!.click());
    act(() => useApp.setState({ savedSeq: useApp.getState().savedSeq + 1 }));
    await act(() => new Promise<void>((r) => setTimeout(r, 1600)));
    expect(list).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".mention-row")).toBeNull();
    expect(localStorage.getItem("notevine.mentions.open")).toBe("0");
  });

  it("asks for short names when the box is ticked, and remembers it", async () => {
    const list = vi.spyOn(api, "unlinkedMentions").mockResolvedValue({ items: [], total: 0, took_ms: 0 });
    act(() => root.render(<UnlinkedMentions path="AI.md" />));
    await flush();
    expect(host.textContent).toContain("링크 없이 적힌 곳이 없습니다");
    const box = host.querySelector<HTMLInputElement>(".mentions-short input")!;
    await act(async () => box.click());
    await flush();
    expect(list).toHaveBeenLastCalledWith("AI.md", true);
    expect(localStorage.getItem("notevine.mentions.short")).toBe("1");
  });
});
