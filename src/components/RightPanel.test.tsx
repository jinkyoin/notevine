// @vitest-environment jsdom
// SCR-02 오른쪽 패널 (FR-UI-01): 탭·접기를 기억하고, 숨은 것을 찾는 동작(Ctrl+J, Ctrl+Shift+O, 플러그인 명령)은 펴서 보여 준다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { api, type VersionMeta } from "../api";
import { useAi } from "../aiStore";
import { registerCommands, runCommand } from "../commands";
import { useOutlinePrefs } from "../lib/outlinePrefs";
import { useRightPanel } from "../lib/rightPanel";
import { outlineCommands } from "../outlineCommands";
import { usePluginHost, usePlugins } from "../plugins";
import { useApp } from "../store";
import { RightPanel } from "./RightPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView ??= () => {};
(globalThis as { CSS?: unknown }).CSS ??= { escape: (s: string) => s };

let host: HTMLDivElement;
let root: Root;
const tabs = () => [...host.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
const tab = (id: string) => host.querySelector<HTMLButtonElement>(`#right-tab-${id}`)!;
const shown = () => [...host.querySelectorAll<HTMLElement>('[role="tabpanel"]')].filter((p) => !p.hidden).map((p) => p.id);
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const panel = (title: string) => ({ title, html: '<p><input name="q"></p>' });

beforeEach(async () => {
  vi.spyOn(api, "backlinks").mockResolvedValue([{ path: "나.md", title: "나", line: 1, context: "[[가]]" }] as never);
  vi.spyOn(api, "listVersions").mockResolvedValue([1, 2].map((id) => ({ id, saved_at: Date.now(), size: id, origin: "app" })) as unknown as VersionMeta[]);
  vi.spyOn(api, "unlinkedMentions").mockResolvedValue({ items: [], total: 0, took_ms: 0 });
  vi.spyOn(api, "propertyKeys").mockResolvedValue([]);
  vi.spyOn(api, "propertyValues").mockResolvedValue([]);
  useApp.setState({ vault: { root: "v" } as never, openPath: "가.md", docText: "---\n담당: 나\n---\n# 제목\n", rightOpen: true });
  useAi.setState({ enabled: true, providers: [{ id: "claude", name: "Claude", available: true, logged_in: true }] as never });
  usePlugins.setState({ panels: {} });
  useRightPanel.setState({ tab: "info", folded: [] });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<RightPanel />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("shows one tab at a time, with counts, and remembers it", async () => {
  expect(tabs()).toEqual(["정보", "링크1", "기록2"]);
  expect(shown()).toEqual(["right-info"]);
  await click(tab("links"));
  expect(shown()).toEqual(["right-links"]);
  expect(JSON.parse(localStorage.getItem("nv.rightPanel")!)).toEqual({ tab: "links", folded: [] });
  // The arrow keys go round the tabs.
  await act(async () => void tab("links").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(shown()).toEqual(["right-history"]);
  expect(document.activeElement).toBe(tab("history"));
});

it("has the plugins tab only with a plugin's section, and keeps what was typed there behind another tab or folded", async () => {
  await act(async () => usePlugins.setState({ panels: { a: panel("가 칸"), b: panel("나 칸") } }));
  expect(tabs()).toEqual(["정보", "링크1", "기록2", "플러그인"]);
  await click(tab("plugins"));
  const box = host.querySelector<HTMLInputElement>('[data-plugin="a"] input')!;
  box.value = "적던 값";
  await click(host.querySelector('[data-plugin="a"] .fold-title button')!);
  expect(box.closest<HTMLElement>(".fold-body")!.hidden).toBe(true);
  expect(host.querySelector<HTMLElement>('[data-plugin="b"] .fold-body')!.hidden).toBe(false);
  await click(tab("info"));
  await click(tab("plugins"));
  await click(host.querySelector('[data-plugin="a"] .fold-title button')!);
  expect(host.querySelector<HTMLInputElement>('[data-plugin="a"] input')!.value).toBe("적던 값");
  // All turned off: the first tab, and the choice is back with them.
  await act(async () => usePlugins.setState({ panels: {} }));
  expect(shown()).toEqual(["right-info"]);
  await act(async () => usePlugins.setState({ panels: { a: panel("가 칸") } }));
  expect(shown()).toEqual(["right-plugins"]);
});

it("folds the AI assistant to its title, keeps the question, and opens it for Ctrl+J", async () => {
  const area = host.querySelector<HTMLTextAreaElement>(".ai-input textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "쓰던 질문");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(host.querySelector(".ai-title-row .fold-title button")!);
  expect(host.querySelector(".ai-dock.folded")).not.toBeNull();
  expect(host.querySelector<HTMLElement>(".ai-body")!.hidden).toBe(true);
  await act(async () => {
    useApp.getState().focusAi();
    await new Promise((r) => setTimeout(r, 5));
  });
  expect(host.querySelector(".ai-dock.folded")).toBeNull();
  expect(document.activeElement).toBe(host.querySelector(".ai-input textarea"));
  expect(host.querySelector<HTMLTextAreaElement>(".ai-input textarea")!.value).toBe("쓰던 질문");
});

it("Ctrl+Shift+O shows an outline that is out of sight before it turns it off", async () => {
  const off = registerCommands(outlineCommands());
  useOutlinePrefs.getState().setOpen(true);
  useRightPanel.setState({ tab: "history", folded: ["outline", "props"] });
  await act(async () => void runCommand("view.outline"));
  expect(useRightPanel.getState()).toMatchObject({ tab: "info", folded: ["props"] });
  expect(useOutlinePrefs.getState().open).toBe(true);
  await act(async () => void runCommand("view.outline"));
  expect(useOutlinePrefs.getState().open).toBe(false);
  useOutlinePrefs.getState().setOpen(true);
  off();
});

it("brings up a plugin's section for its command, not for what it changes by itself", async () => {
  vi.spyOn(api, "listPlugins").mockResolvedValue([{ id: "p", name: "p", permissions: [], granted: [] }] as never);
  vi.spyOn(api, "pluginSource").mockResolvedValue("");
  const Host = () => (usePluginHost(), null);
  const other = createRoot(document.createElement("div"));
  await act(async () => other.render(<Host />));
  const win = document.querySelector<HTMLIFrameElement>("iframe.plugin-frame")!.contentWindow!;
  vi.spyOn(win, "postMessage").mockImplementation(() => {});
  const send = (method: string, ...args: string[]) =>
    act(async () => void window.dispatchEvent(new MessageEvent("message", { source: win, data: { nv: 1, id: 0, method, args } })));
  await send("commands.add", "go", "실행");
  await send("panel.show", "칸");
  await send("panel.set", "<p>1</p>");
  expect(shown()).toEqual(["right-info"]);
  useRightPanel.getState().setFolded("plugin:p", true);
  await act(async () => void runCommand("plugin.p.go"));
  expect(shown()).toEqual(["right-info"]);
  await send("panel.set", "<p>2</p>");
  expect(shown()).toEqual(["right-plugins"]);
  expect(useRightPanel.getState().folded).toEqual([]);
  await send("command-done");
  await click(tab("info"));
  await send("panel.set", "<p>3</p>");
  expect(shown()).toEqual(["right-info"]);
  await act(async () => other.unmount());
});
