// @vitest-environment jsdom
// 플러그인이 강조 상자를 받는 함수(notes.callouts·notes.calloutTypes, FR-EXT-02)는 notes.read와 같은 권한과 비공개 규칙을 따른다.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { api, type NoteRef, type PluginPermission } from "./api";
import { cleanPanelHtml, folderSelected, usePluginHost } from "./plugins";
import { useApp } from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.restoreAllMocks());

async function start(granted: PluginPermission[]) {
  vi.spyOn(api, "listPlugins").mockResolvedValue([{ id: "p", name: "p", permissions: granted, granted }] as never);
  vi.spyOn(api, "pluginSource").mockResolvedValue("");
  vi.spyOn(api, "listNotes").mockResolvedValue([]);
  vi.spyOn(api, "aiPrivateNotes").mockImplementation(async (paths) => paths.filter((p) => p === "비밀.md"));
  vi.spyOn(api, "readNote").mockResolvedValue("> [!팁] 제목\n> 글\n\n```\n> [!팁] 코드\n```");
  const { config } = useApp.getState();
  useApp.setState({ vault: { root: "v" } as never, openPath: null, notes: [{ path: "a.md", title: "a" }, { path: "비밀.md", title: "비밀" }] as NoteRef[], config: { ...config, callout_types: [{ name: "일정", icon: "📅", color: "#2f9e44" }] } });
  const Host = () => (usePluginHost(), null);
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Host />));
  const win = document.querySelector<HTMLIFrameElement>("iframe.plugin-frame")!.contentWindow!;
  const post = vi.spyOn(win, "postMessage").mockImplementation(() => {});
  let id = 0;
  const call = async (method: string, ...args: string[]) => {
    window.dispatchEvent(new MessageEvent("message", { source: win, data: { nv: 1, id: ++id, method, args } }));
    await vi.waitFor(() => expect(post.mock.calls.some(([m]) => m.reply === id)).toBe(true));
    return post.mock.calls.map(([m]) => m).find((m) => m.reply === id);
  };
  return { call, stop: () => act(async () => root.unmount()) };
}

it("gives the callouts of a note and all types, the user's own too, to a plugin that may read", async () => {
  const { call, stop } = await start(["read"]);
  expect(await call("notes.callouts", "a.md")).toMatchObject({ ok: true, value: [{ type: "팁", icon: "✓", title: "제목", text: "글", line: 1 }] });
  const types = await call("notes.calloutTypes");
  expect(types.value).toHaveLength(8);
  expect(types.value[7]).toEqual({ type: "일정", kind: "c-2f9e44", icon: "📅" });
  expect(await call("notes.callouts", ".git/config")).toMatchObject({ ok: false });
  await stop();
});

it("picks the folder pressed in the file tree in the panel's data-folder box, and only there", async () => {
  const { call, stop } = await start(["read"]);
  const section = document.createElement("section");
  section.className = "plugin-panel";
  section.dataset.plugin = "p";
  section.innerHTML = cleanPanelHtml('<select name="folder" data-folder="1"><option value="일">일</option></select><select name="other"><option value="x">x</option></select><input name="t">');
  document.body.append(section);
  const [box, other] = section.querySelectorAll("select");
  const typed = section.querySelector("input")!;
  typed.value = "적던 글";
  folderSelected("가");
  await new Promise((r) => setTimeout(r));
  expect(box.value).toBe("일"); // a plugin that did not ask for folder-select is told nothing
  await call("on", "folder-select");
  folderSelected("가/빈 폴더");
  await vi.waitFor(() => expect(box.value).toBe("가/빈 폴더"));
  folderSelected("일");
  await vi.waitFor(() => expect(box.value).toBe("일"));
  expect([other.value, typed.value]).toEqual(["x", "적던 글"]);
  section.remove();
  await stop();
});

it("refuses without the read permission, and #비공개 notes to a plugin with network", async () => {
  const none = await start(["write"]);
  expect(await none.call("notes.callouts", "a.md")).toMatchObject({ ok: false });
  expect(await none.call("notes.calloutTypes")).toMatchObject({ ok: false });
  await none.stop();
  vi.restoreAllMocks();
  const net = await start(["read", "network"]);
  expect(await net.call("notes.callouts", "비밀.md")).toMatchObject({ ok: false });
  expect(await net.call("notes.callouts", "a.md")).toMatchObject({ ok: true });
  await net.stop();
});
