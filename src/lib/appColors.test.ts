// @vitest-environment jsdom
// @ts-expect-error -- no Node types in this project
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { applyColors, colorsCss, colorWarnings, contrast, DEFAULT_COLORS, parseColors, savedColors, saveColors } from "./appColors";

const css: string = readFileSync("src/App.css", "utf8");
const VAR = { accent: "--accent", bg: "--bg", sidebar: "--bg-sidebar", text: "--text" } as const;

afterEach(() => {
  applyColors(null);
  localStorage.clear();
  document.head.innerHTML = "";
});

describe("appColors", () => {
  it("knows the app's own colors as App.css has them", () => {
    const blocks = { light: css.slice(css.indexOf(":root {")), dark: css.slice(css.indexOf(':root[data-theme="dark"]')) };
    for (const mode of ["light", "dark"] as const)
      for (const [key, name] of Object.entries(VAR)) expect(blocks[mode].match(new RegExp(`\\s${name}: (#\\w+);`))![1]).toBe(DEFAULT_COLORS[mode][key as keyof typeof VAR]);
  });

  it("changes nothing for the app's own colors, and only what goes with the accent for another accent", () => {
    expect(colorsCss(parseColors({}))).toBe("");
    const out = colorsCss(parseColors({ light: { accent: "#1D5FBF" } }));
    expect(out).toContain("--accent: #1d5fbf;");
    expect(out).toContain("--accent-text: #ffffff;");
    expect(out).not.toMatch(/--bg:|--text:|--border:|dark/);
  });

  it("takes colors only: no other CSS gets in", () => {
    for (const bad of ["red", "#fff", "#ffffff; } * { display: none", "url(https://evil)", 5, {}]) expect(() => parseColors({ light: { bg: bad } })).toThrow("#rrggbb");
    expect(colorsCss(parseColors({ light: { evil: "x" }, "} *": { bg: "#000000" } }))).toBe("");
  });

  it("refuses what can't be read and warns of what is hard to read", () => {
    expect(() => parseColors({ light: { text: "#ffffff" } })).toThrow("글자 색");
    expect(() => parseColors({ dark: { sidebar: "#ececef" } })).toThrow("글자 색");
    expect(() => parseColors({ light: { accent: "#fefefe" } })).toThrow("강조색");
    expect(colorWarnings(DEFAULT_COLORS)).toEqual([]);
    expect(colorWarnings(parseColors({ light: { text: "#808080" } }))).toHaveLength(1);
    expect(colorWarnings(parseColors({ light: { accent: "#ffb000" } }))).toHaveLength(1);
    expect(colorWarnings(parseColors({ light: DEFAULT_COLORS.dark }))).toEqual([expect.stringContaining("다크 테마")]);
  });

  it("keeps faint text readable on both backgrounds", () => {
    const c = { accent: "#8a4b1f", bg: "#f8f1e3", sidebar: "#f0e6d2", text: "#3b2f24" };
    const muted = colorsCss(parseColors({ light: c })).match(/--muted: (#\w+)/)![1];
    expect(Math.min(contrast(muted, c.bg), contrast(muted, c.sidebar))).toBeGreaterThanOrEqual(4.5);
  });

  it("goes before the user's CSS, which wins", () => {
    document.head.innerHTML = '<style id="user-css"></style>';
    applyColors(parseColors({ light: { accent: "#1d5fbf" } }));
    expect([...document.head.children].map((e) => e.id)).toEqual(["app-colors", "user-css"]);
    applyColors(null);
    expect(document.getElementById("app-colors")).toBeNull();
  });

  it("keeps the colors per note folder, and reads nothing broken", () => {
    const colors = parseColors({ light: { accent: "#1d5fbf" } });
    saveColors("a", "p", colors);
    expect(savedColors("a")).toEqual({ plugin: "p", colors });
    expect(savedColors("b")).toBeNull();
    localStorage.setItem("notevine.colors:a", '{"plugin":"p","colors":{"light":{"bg":"x"}}}');
    expect(savedColors("a")).toBeNull();
  });
});
