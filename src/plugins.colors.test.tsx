// @vitest-environment jsdom
// 디자인 색상 플러그인(plugins/app-colors)과 화면 색 함수(theme.*, FR-EXT-02).
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api, type PluginPermission } from "./api";
import { colorWarnings, contrast, DEFAULT_COLORS, parseColors, savedColors, type AppColors } from "./lib/appColors";
import { cleanPanelHtml, usePluginHost } from "./plugins";
import { useApp } from "./store";
import code from "../plugins/app-colors/main.js?raw";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

const style = () => document.getElementById("app-colors")?.textContent ?? "";

async function start(granted: PluginPermission[] | null, id = "p") {
  vi.spyOn(api, "listPlugins").mockResolvedValue([{ id, name: id, permissions: granted ?? [], granted }] as never);
  vi.spyOn(api, "pluginSource").mockResolvedValue("");
  useApp.setState({ vault: { root: "v" } as never, openPath: null });
  const Host = () => (usePluginHost(), null);
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Host />));
  const win = document.querySelector<HTMLIFrameElement>("iframe.plugin-frame")?.contentWindow;
  const post = win && vi.spyOn(win, "postMessage").mockImplementation(() => {});
  let seq = 0;
  const call = async (method: string, ...args: unknown[]) => {
    window.dispatchEvent(new MessageEvent("message", { source: win, data: { nv: 1, id: ++seq, method, args } }));
    await vi.waitFor(() => expect(post!.mock.calls.some(([m]) => m.reply === seq)).toBe(true));
    return post!.mock.calls.map(([m]) => m).find((m) => m.reply === seq);
  };
  return { call, stop: () => act(async () => root.unmount()) };
}

it("needs the theme permission", async () => {
  const { call, stop } = await start(["read", "write", "network"]);
  for (const m of ["theme.get", "theme.set", "theme.reset"]) expect(await call(m, { light: { accent: "#1d5fbf" } })).toMatchObject({ ok: false });
  expect(style()).toBe("");
  await stop();
});

it("shows and keeps the colors while the plugin is on, and only then", async () => {
  let p = await start(["theme"]);
  expect(await p.call("theme.set", { light: { accent: "#1d5fbf" } })).toMatchObject({ ok: true, value: [] });
  expect(style()).toContain("#1d5fbf");
  // Refused: what was there stays.
  expect(await p.call("theme.set", { light: { text: "#ffffff" } })).toMatchObject({ ok: false });
  expect(style()).toContain("#1d5fbf");
  await p.stop();
  expect(style()).toBe("");

  p = await start(["theme"]);
  expect(style()).toContain("#1d5fbf");
  expect((await p.call("theme.get")).value.colors.light.accent).toBe("#1d5fbf");
  await p.stop();

  const off = await start(null); // turned off
  expect(style()).toBe("");
  await off.stop();
  expect(savedColors("v")).not.toBeNull(); // on again: as it was

  const other = await start(["theme"], "other");
  expect(style()).toBe("");
  expect((await other.call("theme.get")).value.colors).toEqual(DEFAULT_COLORS);
  await other.call("theme.reset");
  expect(savedColors("v")).not.toBeNull();
  await other.stop();

  p = await start(["theme"]);
  await p.call("theme.reset");
  expect([style(), savedColors("v")]).toEqual(["", null]);
  await p.stop();
});

/** Runs the plugin itself with the app's rules for colors. */
async function plugin() {
  let now = DEFAULT_COLORS;
  let html = "";
  let act: (a: string, arg?: string, v?: Record<string, string>) => Promise<void> = async () => {};
  const toasts: string[] = [];
  const commands: Record<string, () => Promise<void>> = {};
  const notevine = {
    theme: {
      get: async () => ({ colors: now, defaults: DEFAULT_COLORS }),
      set: async (c: unknown) => colorWarnings((now = parseColors(c))),
      reset: async () => void (now = DEFAULT_COLORS),
    },
    panel: { show: async () => {}, set: async (h: string) => void (html = cleanPanelHtml(h)), onAction: (f: typeof act) => void (act = f) },
    ui: { toast: async (t: string) => void toasts.push(t) },
    commands: { add: (c: { id: string; run: () => Promise<void> }) => void (commands[c.id] = c.run) },
  };
  new Function("notevine", code)(notevine);
  await new Promise((r) => setTimeout(r));
  const doc = () => new DOMParser().parseFromString(html, "text/html");
  const values = () => Object.fromEntries([...doc().querySelectorAll<HTMLInputElement>("input[name]")].map((f) => [f.name, f.value]));
  return { act: (a: string, arg?: string, v = {}) => act(a, arg, { ...values(), ...v }), doc, values, toasts, commands, now: (): AppColors => now, html: () => html };
}

it("offers color sets that are easy to read, in both modes", async () => {
  const p = await plugin();
  const presets = p.doc().querySelectorAll('[data-action="preset"]').length;
  expect(presets).toBe(7);
  expect(p.doc().querySelector("b")!.textContent).toBe("색 묶음");
  for (let i = 0; i < presets; i++) {
    await p.act("preset", String(i));
    for (const c of [p.now().light, p.now().dark])
      for (const back of [c.bg, c.sidebar]) {
        expect(contrast(c.text, back)).toBeGreaterThan(7);
        expect(contrast(c.accent, back)).toBeGreaterThan(4.5);
      }
    // The one picked is marked, no other.
    expect([...p.doc().querySelectorAll('[data-action="preset"] b')].length).toBe(1);
    expect(p.doc().querySelector(`[data-arg="${i}"] b`)).not.toBeNull();
    expect(p.html()).not.toContain("⚠");
  }
  await p.commands.reset();
  expect(p.now()).toEqual(DEFAULT_COLORS);
});

it("applies what was picked by hand, warns, and says why it can't", async () => {
  const p = await plugin();
  expect(Object.keys(p.values())).toHaveLength(8);
  await p.act("apply", "", { "light-accent": "#ffb000" });
  expect(p.now().light.accent).toBe("#ffb000");
  expect(p.html()).toContain("⚠");
  const before = p.html();
  await p.act("apply", "", { "light-text": "#ffffff" });
  expect(p.toasts[0]).toContain("글자 색");
  expect([p.now().light.text, p.html()]).toEqual([DEFAULT_COLORS.light.text, before]);
  // Drawn anew even when the colors are the same, or boxes changed by hand would stay.
  await p.act("reset");
  const first = p.html();
  await p.act("reset");
  expect(p.html()).not.toBe(first);
});
