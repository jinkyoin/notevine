// @vitest-environment jsdom
// 파일 트리에서 누른 폴더의 노트를 그래프에서 강조한다 (FR-UI-05).
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../api";
import { useApp } from "../store";
import { FolderGraph } from "./FolderGraph";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never;

it("makes the picked folder's notes stand out until it is cleared", async () => {
  const paths = ["일/a.md", "일/하위/b.md", "일지/c.md", "밖.md", "먼.md"];
  vi.spyOn(api, "linkGraph").mockResolvedValue({
    nodes: paths.map((path) => ({ path, title: path })),
    edges: [[0, 1], [0, 3], [2, 4]],
  } as never);
  const toast = vi.fn();
  useApp.setState({ tableView: "", folderMode: "table", toast });
  const { focusGraph } = useApp.getState();
  focusGraph("일");
  expect(useApp.getState().graphFocus, "no graph on screen").toBeNull();

  useApp.setState({ folderMode: "graph" });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<FolderGraph folder="" />));
  await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
  const lit = () => [...host.querySelectorAll(".graph-node.lit title")].map((t) => t.textContent);
  const dim = () => [...host.querySelectorAll(".graph-node.dim title")].map((t) => t.textContent);
  expect([lit(), dim()]).toEqual([[], []]);

  await act(async () => focusGraph("일"));
  expect(lit()).toEqual(["일/a.md", "일/하위/b.md"]);
  expect(dim()).toEqual(["일지/c.md", "밖.md", "먼.md"]);
  // The link going out of the folder stays; only the one that doesn't touch it fades.
  expect([...host.querySelectorAll(".graph-edges line")].map((l) => l.getAttribute("class"))).toEqual(["", "", "dim"]);
  const chip = () => host.querySelector<HTMLElement>(".graph-focus");
  expect(chip()!.textContent).toContain("노트 2개");
  await act(async () => chip()!.click());
  expect([lit(), dim(), chip()]).toEqual([[], [], null]);

  // A folder with nothing in the picture: said so, and nothing fades.
  await act(async () => focusGraph("일"));
  await act(async () => focusGraph("빈"));
  expect(toast).toHaveBeenCalledTimes(1);
  expect([lit(), dim(), useApp.getState().graphFocus]).toEqual([[], [], null]);

  // Another folder's graph starts without it.
  await act(async () => focusGraph("일"));
  await act(async () => root.render(<FolderGraph folder="일" />));
  expect(useApp.getState().graphFocus).toBeNull();
  await act(async () => root.unmount());
});
