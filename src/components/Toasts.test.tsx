// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useApp } from "../store";
import { Toasts } from "./Toasts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let box: HTMLElement;
/** The innermost element showing just `text`. */
const find = (text: string) => [...box.querySelectorAll<HTMLElement>("span, button")].find((e) => e.textContent === text) ?? null;
const over = (el: Element | null) => act(() => void el!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
/** React works out "mouse leave" from the pointer going out to somewhere else. */
const leave = () => act(() => void box.querySelector(".toasts")!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
const click = (el: HTMLElement | null) => act(() => el!.click());
const wait = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const show = (message: string, run?: () => void) => act(() => useApp.getState().toast(message, "info", run && { label: "열기", run }));

beforeEach(() => {
  vi.useFakeTimers();
  useApp.setState({ toasts: [] });
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
  act(() => root.render(<Toasts />));
});
afterEach(() => {
  act(() => vi.runAllTimers());
  act(() => useApp.getState().holdToasts(false));
  act(() => root.unmount());
  box.remove();
  vi.useRealTimers();
});

it("a notice goes away after 4 seconds, one with a button after 10", () => {
  show("알림");
  show("저장함", () => {});
  wait(4000);
  expect(find("알림")).toBeNull();
  expect(find("저장함")).not.toBeNull();
  wait(6000);
  expect(find("저장함")).toBeNull();
});

it("a notice under the pointer stays until the pointer leaves, and its button still works", () => {
  const run = vi.fn();
  show("저장함", run);
  over(find("열기"));
  wait(60_000);
  click(find("열기"));
  expect(run).toHaveBeenCalledOnce();
  expect(find("저장함")).toBeNull();

  show("다른 알림");
  over(find("다른 알림"));
  wait(5000);
  expect(find("다른 알림")).not.toBeNull();
  leave();
  expect(find("다른 알림")).toBeNull();
});

it("pressing a button doesn't keep later notices on screen", () => {
  show("저장함", () => {});
  over(find("열기"));
  click(find("열기"));
  show("다음 알림");
  wait(4000);
  expect(find("다음 알림")).toBeNull();
});
