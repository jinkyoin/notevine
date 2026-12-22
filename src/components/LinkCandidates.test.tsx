// @vitest-environment jsdom
// SCR-32 연결 후보 모아 보기(FR-LNK-10): 찾아서 보여 주고, 고른 곳만 바꾼다. 이름이 겹치면 고르기 전에는 바꾸지 않는다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { api, type Mention, type VaultInfo } from "../api";
import { useApp } from "../store";
import { LinkCandidates } from "./LinkCandidates";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const info: VaultInfo = { root: "E:/A", name: "A", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null };
const m = (path: string, line: number, at: number, text: string, link: string): Mention => ({ path, title: path.replace(/\.md$/, ""), line, at, text, link, before: "", after: "와 협의" });
const initial = useApp.getState();
let host: HTMLDivElement;
let root: Root;
const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const applyButton = () => host.querySelector<HTMLButtonElement>(".btn.primary")!;

beforeEach(() => {
  useApp.setState({
    vault: info,
    modal: "linkCandidates",
    tableView: null,
    notes: ["KYWA.md", "가/회의록.md", "나/회의록.md", "메모.md"].map((path) => ({ path, title: path.split("/").pop()!.replace(/\.md$/, "") })),
    flushEditor: async () => true,
  });
  vi.spyOn(api, "unlinkedMentions").mockImplementation(async (path) => {
    const items =
      path === "KYWA.md" ? [m("메모.md", 1, 30, "KYWA", "[[KYWA]]"), m("메모.md", 2, 0, "KYWA", "[[KYWA]]")]
      : path.endsWith("회의록.md") ? [m("메모.md", 1, 0, "회의록", `[[${path.replace(/\.md$/, "")}|회의록]]`)]
      : [];
    return { items, total: items.length, took_ms: 0 };
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  useApp.setState(initial, true);
});

it("links only what is picked; a shared name waits for a choice", async () => {
  const link = vi.spyOn(api, "linkMentions").mockImplementation(async (_r, _p, items) => ({ linked: items.length, skipped: 0, notes: [], texts: [], failed: [] }));
  act(() => root.render(<LinkCandidates />));
  await flush();
  await flush();
  expect(applyButton().textContent).toBe("고른 2곳 링크로 바꾸기");
  expect(link).not.toHaveBeenCalled();

  const select = host.querySelector("select")!;
  act(() => {
    select.value = "나/회의록.md";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const shared = select.closest("section")!.querySelector<HTMLInputElement>(".lc-head input")!;
  expect(shared.disabled).toBe(false);
  act(() => shared.click());
  expect(applyButton().textContent).toBe("고른 3곳 링크로 바꾸기");

  await act(async () => applyButton().click());
  await flush();
  expect(link.mock.calls.map((c) => [c[0], c[1], c[2].map((i) => i.line)])).toEqual([
    ["E:/A", "KYWA.md", [1, 2]],
    ["E:/A", "나/회의록.md", [1]],
  ]);
});

it("Esc closes it, wherever the focus is, without reaching the folder view behind", async () => {
  const behind = vi.fn();
  window.addEventListener("keydown", behind);
  act(() => root.render(<LinkCandidates />));
  await flush();
  act(() => void document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  window.removeEventListener("keydown", behind);
  expect(useApp.getState().modal).toBeNull();
  expect(behind).not.toHaveBeenCalled();
});
