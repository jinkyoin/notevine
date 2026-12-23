// @vitest-environment jsdom
// 파일 트리에서 고른 폴더를 플러그인에 알린다 (FR-EXT-02, folder-select).
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const { folderSelected, runFolderItem, folderItems } = vi.hoisted(() => ({
  folderSelected: vi.fn(),
  runFolderItem: vi.fn(),
  folderItems: [{ plugin: "folder-toc", pluginName: "폴더 목차", id: "make", name: "목차 만들기·고치기" }],
}));
vi.mock("../plugins", () => ({ folderSelected, runFolderItem, usePlugins: { getState: () => ({ folderItems }) } }));

import { Explorer } from "./Explorer";
import { useApp } from "../store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("tells plugins the folder clicked, and puts their entries in its menu", async () => {
  useApp.setState({
    tree: [
      { kind: "folder", name: "일", path: "일", children: [] },
      { kind: "note", name: "밖.md", path: "밖.md" },
    ] as never,
    openNote: vi.fn() as never,
  });
  const focusGraph = vi.fn();
  useApp.setState({ focusGraph });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<Explorer />));
  const row = (kind: string) => host.querySelector<HTMLElement>(`.tree-row.${kind}`)!;
  await act(async () => row("folder").click());
  await act(async () => row("folder").click());
  await act(async () => row("note").click());
  expect(folderSelected.mock.calls).toEqual([["일"], ["일"]]);
  expect(focusGraph.mock.calls).toEqual([["일"], ["일"]]);

  // A plugin's entry is in a folder's menu only, and runs for that folder.
  const menu = async (kind: string) => {
    await act(async () => void row(kind).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    return [...document.querySelectorAll<HTMLElement>("li")].find((li) => li.textContent === "목차 만들기·고치기");
  };
  expect(await menu("note")).toBeUndefined();
  const item = (await menu("folder"))!;
  await act(async () => item.click());
  expect(runFolderItem.mock.calls).toEqual([[folderItems[0], "일"]]);
  await act(async () => root.unmount());
});
