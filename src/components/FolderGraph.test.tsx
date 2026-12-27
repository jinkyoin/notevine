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
  const lit = () => [...host.querySelectorAll(".graph-node.lit title")].map((t) => t.textContent).sort();
  const dim = () => [...host.querySelectorAll(".graph-node.dim title")].map((t) => t.textContent).sort();
  expect([lit(), dim()]).toEqual([[], []]);

  await act(async () => focusGraph("일"));
  expect(lit()).toEqual(["일/a.md", "일/하위/b.md"]);
  expect(dim()).toEqual(["먼.md", "밖.md", "일지/c.md"]);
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

it("turns in 3D, stays flat in 2D, and remembers which", async () => {
  localStorage.clear();
  vi.spyOn(api, "linkGraph").mockResolvedValue({
    nodes: ["일/a.md", "일/b.md", "글/c.md", "밖.md"].map((path) => ({ path, title: path })),
    edges: [[0, 1], [0, 2]],
  } as never);
  const openNote = vi.fn();
  useApp.setState({ tableView: "", folderMode: "graph", graphFocus: null, openNote });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 2500))));
  await act(async () => root.render(<FolderGraph folder="" />));
  await settle();
  const svg = () => host.querySelector(".graph-canvas")!;
  const camera = () => svg().querySelector("g")!.getAttribute("transform");
  const spots = () => Object.fromEntries([...host.querySelectorAll(".graph-node")].map((g) => [g.querySelector("title")!.textContent, g.getAttribute("transform")]));
  const drag = (el: Element, button: number, dx: number) =>
    act(async () => {
      const at = (type: string, x: number) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, button, clientX: x, clientY: 50 }));
      at("pointerdown", 100);
      if (dx) at("pointermove", 100 + dx);
      at("pointerup", 100 + dx);
    });
  expect([...host.querySelectorAll(".graph-legend li")].map((l) => l.textContent)).toEqual(["글", "일", "그 밖"]);

  // Dragging turns it; the right button moves it.
  let [spotsBefore, cameraBefore] = [spots(), camera()];
  await drag(svg(), 0, 80);
  expect(spots()).not.toEqual(spotsBefore);
  expect(camera()).toBe(cameraBefore);
  spotsBefore = spots();
  await drag(svg(), 2, 80);
  expect(spots()).toEqual(spotsBefore);
  expect(camera()).not.toBe(cameraBefore);

  // A dragged dot isn't opened, a clicked one is.
  const dot = () => [...host.querySelectorAll(".graph-node circle")].find((c) => c.textContent === "글/c.md")!;
  await drag(dot(), 0, 40);
  expect(openNote).not.toHaveBeenCalled();
  expect(spots()["글/c.md"]).not.toBe(spotsBefore["글/c.md"]);
  await drag(dot(), 0, 0);
  expect(openNote.mock.calls[0][0]).toBe("글/c.md");

  const button = (label: string) => [...host.querySelectorAll<HTMLElement>(".fb-mode button")].find((b) => b.textContent === label)!;
  await act(async () => button("2D").click());
  await settle();
  [spotsBefore, cameraBefore] = [spots(), camera()];
  await drag(svg(), 0, 80);
  expect(spots()).toEqual(spotsBefore);
  expect(camera()).not.toBe(cameraBefore);
  await act(async () => root.unmount());

  const again = createRoot(host);
  await act(async () => again.render(<FolderGraph folder="" />));
  expect(button("2D").getAttribute("aria-pressed")).toBe("true");
  await act(async () => again.unmount());
  localStorage.clear();
}, 15000);
