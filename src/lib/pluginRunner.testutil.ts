// 앱에 넣어 배포하는 플러그인(plugins/*, FR-EXT-02)을 가짜 notevine으로 돌리는 테스트 도우미.

import { calloutsForPlugin, calloutTypesForPlugin } from "../plugins";

type Values = Record<string, string | boolean>;

export function runPlugin(code: string, files: Record<string, string>, opts: { active?: string | null; aliases?: Record<string, string[]>; selection?: string; others?: string[] } = {}) {
  const commands: Record<string, () => Promise<unknown>> = {};
  const events: Record<string, (p: string | null) => Promise<unknown>> = {};
  const menu: Record<string, (f: string) => Promise<unknown>> = {};
  const toasts: string[] = [];
  const state = {
    active: opts.active ?? null,
    selection: opts.selection ?? "",
    inserted: null as string | null,
    /** Paths that can't be read, and names that can't be made. */
    broken: new Set<string>(),
    onRead: () => {},
  };
  let html = "";
  let act: (a: string, arg: string | undefined, v: Values) => Promise<unknown> = async () => {};
  const notevine = {
    notes: {
      list: async () => Object.keys(files).map((path) => ({ path, title: path.split("/").pop()!.replace(/\.md$/, ""), aliases: opts.aliases?.[path] ?? [] })),
      read: async (p: string) => {
        state.onRead();
        if (state.broken.has(p) || !(p in files)) throw new Error(`읽기 실패: ${p}`);
        return files[p];
      },
      active: async () => state.active,
      // As the app answers them (src/plugins.ts).
      callouts: async (p: string) => calloutsForPlugin(await notevine.notes.read(p)),
      calloutTypes: async () => calloutTypesForPlugin(),
      write: async (p: string, t: string) => void (files[p] = t),
      create: async (f: string, n: string, t: string) => {
        const path = `${f ? f + "/" : ""}${n}.md`;
        if (state.broken.has(n) || path in files) throw new Error(`만들기 실패: ${n}`);
        files[path] = t;
        return path;
      },
    },
    files: { list: async () => (opts.others ?? []).map((path) => ({ path })) },
    editor: { selection: async () => state.selection, insert: async (t: string) => void (state.inserted = t) },
    panel: { show: async () => {}, set: async (h: string) => void (html = h), onAction: (f: typeof act) => void (act = f) },
    ui: { toast: async (t: string) => void toasts.push(t) },
    on: (e: string, f: (p: string | null) => Promise<unknown>) => void (events[e] = f),
    folderMenu: { add: (c: { id: string; run: (f: string) => Promise<unknown> }) => void (menu[c.id] = c.run) },
    commands: { add: (c: { id: string; run: () => Promise<unknown> }) => void (commands[c.id] = c.run) },
  };
  new Function("notevine", code)(notevine);
  const doc = () => new DOMParser().parseFromString(html, "text/html");
  /** The panel's fields as the app hands them over (PluginPanels.tsx). */
  const values = (): Values =>
    Object.fromEntries(
      [...doc().querySelectorAll<HTMLInputElement>("input[name], textarea[name], select[name]")].map((f) => [f.name, f.type === "checkbox" ? f.checked : f.value]),
    );
  return {
    commands,
    events,
    menu,
    toasts,
    state,
    doc,
    values,
    html: () => html,
    last: () => toasts[toasts.length - 1],
    act: (action: string, changed: Values = {}, arg?: string) => act(action, arg, { ...values(), ...changed }),
  };
}

/** Lets what a plugin does when it starts finish. */
export const settle = () => new Promise((r) => setTimeout(r, 0));
