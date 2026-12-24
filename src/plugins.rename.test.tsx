// @vitest-environment jsdom
// 이름을 바꾼 직후의 노트도 플러그인이 읽고 고칠 수 있다 (FR-EXT-02). 열린 노트의 경로가 먼저 바뀌고
// (note-open) 노트 목록은 그 뒤에 갱신되므로, 옛 목록만 보면 "없는 노트입니다"가 된다.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api, type NoteRef } from "./api";
import { usePluginHost } from "./plugins";
import { useApp } from "./store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("reads and writes a note just renamed, before the list of notes is refreshed; still nothing that is no note", async () => {
  const note = (path: string) => ({ path, title: path }) as NoteRef;
  vi.spyOn(api, "listPlugins").mockResolvedValue([{ id: "p", name: "p", permissions: ["read", "write"], granted: ["read", "write"] }] as never);
  vi.spyOn(api, "pluginSource").mockResolvedValue("");
  const listNotes = vi.spyOn(api, "listNotes").mockResolvedValue([note("하루/2026.12.24.md")]);
  const readNote = vi.spyOn(api, "readNote").mockResolvedValue("글");
  const editNote = vi.fn(async () => true);
  useApp.setState({ vault: { root: "v" } as never, openPath: "하루/2026.12.24.md", notes: [note("하루/새 노트.md")], flushEditor: vi.fn() as never, editNote });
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

  expect(await call("notes.read", "하루/2026.12.24.md")).toMatchObject({ ok: true, value: "글" });
  expect(await call("notes.write", "하루/2026.12.24.md", "새 글")).toMatchObject({ ok: true });
  expect(editNote).toHaveBeenCalledTimes(1);

  // Not a note, now or in the list read again.
  readNote.mockClear();
  expect(await call("notes.read", ".git/config")).toMatchObject({ ok: false });
  expect(await call("notes.write", "없음.md", "x")).toMatchObject({ ok: false });
  expect(readNote).not.toHaveBeenCalled();
  expect(editNote).toHaveBeenCalledTimes(1);

  // A known note doesn't read the list again.
  listNotes.mockClear();
  await call("notes.read", "하루/새 노트.md");
  expect(listNotes).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
