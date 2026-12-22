// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchAll = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("../webImageFetch", () => ({ fetchAllWebImages: fetchAll }));

import { registerAppCommands } from "../appCommands";
import { runCommand } from "../commands";
import { useApp } from "../store";
import { WebMenu } from "./WebMenu";

const clean = useApp.getState();
let root: Root;
let unregister: () => void;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = "<div id='root'></div><p id='outside'></p>";
  fetchAll.mockClear();
  unregister = registerAppCommands();
  useApp.setState({
    vault: { root: "C:/노트", name: "노트", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null },
    openPath: "메모.md",
    editorApi: {} as never,
  });
  root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<WebMenu />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  unregister();
  useApp.setState(clean, true);
});

const opener = () => document.querySelector<HTMLButtonElement>(".web-menu > button")!;
const items = () => [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
const open = () => act(async () => opener().click());

describe("web menu", () => {
  it("opens the web clip dialog", async () => {
    await open();
    await act(async () => items()[0].click());
    expect(useApp.getState().modal).toBe("clip");
    expect(items()).toEqual([]);
  });

  it("fetches the note's web pictures only when chosen", async () => {
    await open();
    expect(fetchAll).not.toHaveBeenCalled();
    await act(async () => items()[1].click());
    expect(fetchAll).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no note", { openPath: null }],
    ["a folder view", { tableView: "" }],
    ["a PDF", { pdfView: { path: "a.pdf", page: 1, seq: 1 } }],
  ])("leaves the note behind %s alone", async (_, state) => {
    await act(async () => useApp.setState(state));
    await open();
    expect(items()[1].disabled).toBe(true);
    expect(items()[1].textContent).toContain("노트를 열면 쓸 수 있습니다");
    expect(runCommand("note.fetchWebImages")).toBe(false);
    expect(fetchAll).not.toHaveBeenCalled();
  });

  it("closes on Esc without passing it on, and on a click outside", async () => {
    const behind = vi.fn();
    window.addEventListener("keydown", behind);
    await open();
    await act(async () => opener().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    window.removeEventListener("keydown", behind);
    expect(items()).toEqual([]);
    expect(behind).not.toHaveBeenCalled();
    await open();
    await act(async () => document.getElementById("outside")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
    expect(items()).toEqual([]);
  });
});
