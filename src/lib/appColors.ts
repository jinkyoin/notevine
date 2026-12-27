// 앱 화면 색 (FR-EXT-02): theme 권한이 있는 플러그인이 밝은·어두운 화면마다 네 가지 색을 주면 나머지 색을 맞춰 넣는다.
// 받는 것은 #rrggbb 값뿐이라 플러그인이 다른 CSS를 넣지 못하고, 글자를 읽을 수 없는 조합은 거절한다.
// 고른 색은 이 PC에 노트 폴더별로 기억한다 (노트 폴더에 적지 않는다).
import { tx } from "../i18n";

export const COLOR_KEYS = ["accent", "bg", "sidebar", "text"] as const;
export type ModeColors = Record<(typeof COLOR_KEYS)[number], string>;
export interface AppColors {
  light: ModeColors;
  dark: ModeColors;
}

/** The app's own colors, as in App.css. */
export const DEFAULT_COLORS: AppColors = {
  light: { accent: "#5a3a94", bg: "#ffffff", sidebar: "#f8f8f9", text: "#1c1c1f" },
  dark: { accent: "#b8a1e8", bg: "#18181b", sidebar: "#1e1e21", text: "#ececef" },
};

const MODES = ["light", "dark"] as const;
type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as Rgb;
const hex = (c: Rgb) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
/** `share` (0–1) of `a` over `b`. */
const mix = (a: string, b: string, share: number) => {
  const [x, y] = [rgb(a), rgb(b)];
  return hex(x.map((v, i) => v * share + y[i] * (1 - share)) as Rgb);
};
const alpha = (color: string, a: number) => `rgba(${rgb(color).join(", ")}, ${a})`;

function luminance(color: string): number {
  const [r, g, b] = rgb(color).map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast of two colors, 1–21. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

/** Text less clear than this can't be used at all: the way back must stay readable. */
const MIN_TEXT = 3;
const MIN_ACCENT = 1.5;

const modeName = (mode: "light" | "dark") => (mode === "light" ? tx("밝은 화면") : tx("어두운 화면"));
const worst = (color: string, c: ModeColors) => Math.min(contrast(color, c.bg), contrast(color, c.sidebar));

/** Colors from a plugin or from what was saved; what is left out is the app's own. Throws when they can't be used. */
export function parseColors(input: unknown): AppColors {
  const all = (input ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const out = { light: { ...DEFAULT_COLORS.light }, dark: { ...DEFAULT_COLORS.dark } };
  for (const mode of MODES) {
    for (const key of COLOR_KEYS) {
      const v = all[mode]?.[key];
      if (v === undefined || v === null) continue;
      if (typeof v !== "string" || !/^#[0-9a-f]{6}$/i.test(v)) throw new Error(tx("색은 #rrggbb로 적어야 합니다: {0}", String(v)));
      out[mode][key] = v.toLowerCase();
    }
    if (worst(out[mode].text, out[mode]) < MIN_TEXT) throw new Error(tx("{0}의 글자 색이 바탕과 비슷해 읽을 수 없습니다", modeName(mode)));
    if (worst(out[mode].accent, out[mode]) < MIN_ACCENT) throw new Error(tx("{0}의 강조색이 바탕과 비슷해 보이지 않습니다", modeName(mode)));
  }
  return out;
}

/** What is hard to read in colors that can still be used. */
export function colorWarnings(colors: AppColors): string[] {
  const out: string[] = [];
  for (const mode of MODES) {
    const c = colors[mode];
    if (worst(c.text, c) < 4.5) out.push(tx("{0}: 글자가 흐려 읽기 어려울 수 있습니다", modeName(mode)));
    if (worst(c.accent, c) < 3) out.push(tx("{0}: 강조색이 흐려 링크가 잘 안 보일 수 있습니다", modeName(mode)));
    if (luminance(c.bg) > luminance(c.text) !== (mode === "light")) {
      out.push(mode === "light" ? tx("밝은 화면에 어두운 바탕을 골랐습니다. 설정의 다크 테마가 더 알맞습니다") : tx("어두운 화면에 밝은 바탕을 골랐습니다. 설정의 라이트 테마가 더 알맞습니다"));
    }
  }
  return out;
}

/** `text` thinned over the background, but still readable on it. */
function mutedOf(c: ModeColors): string {
  for (let share = 0.6; share < 1; share += 0.05) {
    const m = mix(c.text, c.bg, share);
    if (worst(m, c) >= 4.5) return m;
  }
  return c.text;
}

/** The CSS variables to change; colors left as the app's own keep the app's exact shades. */
function vars(c: ModeColors, own: ModeColors, dark: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  const base = c.bg !== own.bg || c.sidebar !== own.sidebar || c.text !== own.text;
  if (base) {
    out["--bg"] = c.bg;
    out["--bg-sidebar"] = c.sidebar;
    out["--text"] = c.text;
    out["--muted"] = mutedOf(c);
    out["--bg-hover"] = mix(c.text, c.bg, dark ? 0.09 : 0.06);
    out["--border"] = mix(c.text, c.bg, 0.1);
    out["--scroll"] = alpha(c.text, dark ? 0.22 : 0.2);
  }
  if (base || c.accent !== own.accent) {
    out["--accent"] = c.accent;
    out["--accent-text"] = contrast("#ffffff", c.accent) >= contrast("#111114", c.accent) ? "#ffffff" : "#111114";
    out["--selection"] = alpha(c.accent, dark ? 0.28 : 0.18);
    out["--bg-active"] = mix(c.accent, c.bg, dark ? 0.18 : 0.12);
    out["--bg-rail"] = dark ? mix(c.bg, "#000000", 0.84) : mix(c.accent, c.sidebar, 0.06);
  }
  return out;
}

/** The style sheet for `colors`, with the selectors of App.css. "" when nothing differs from the app's own. */
export function colorsCss(colors: AppColors): string {
  const block = (v: Record<string, string>) => Object.entries(v).map(([k, x]) => `${k}: ${x};`).join(" ");
  const light = block(vars(colors.light, DEFAULT_COLORS.light, false));
  const dark = block(vars(colors.dark, DEFAULT_COLORS.dark, true));
  return [
    light && `:root { ${light} }`,
    dark && `@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${dark} } }`,
    dark && `:root[data-theme="dark"] { ${dark} }`,
  ]
    .filter(Boolean)
    .join("\n");
}

const STYLE_ID = "app-colors";

/** Shows `colors` in the app; null: the app's own. The user's CSS stays after it and wins. */
export function applyColors(colors: AppColors | null) {
  const css = colors ? colorsCss(colors) : "";
  let el = document.getElementById(STYLE_ID);
  if (!css) return void el?.remove();
  if (!el) {
    el = document.createElement("style");
    el.id = STYLE_ID;
    const user = document.getElementById("user-css");
    if (user) user.before(el);
    else document.head.appendChild(el);
  }
  el.textContent = css;
}

const keyOf = (root: string) => `notevine.colors:${root}`;

/** The colors kept for a note folder and the plugin that set them. */
export function savedColors(root: string): { plugin: string; colors: AppColors } | null {
  try {
    const v = JSON.parse(localStorage.getItem(keyOf(root)) ?? "null");
    return v && typeof v.plugin === "string" ? { plugin: v.plugin, colors: parseColors(v.colors) } : null;
  } catch {
    return null;
  }
}

export function saveColors(root: string, plugin: string, colors: AppColors | null) {
  if (colors) localStorage.setItem(keyOf(root), JSON.stringify({ plugin, colors }));
  else localStorage.removeItem(keyOf(root));
}
