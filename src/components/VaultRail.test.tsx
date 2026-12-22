// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));

import { useApp } from "../store";
import { VaultRail } from "./VaultRail";

const clean = useApp.getState();
let root: Root;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = "<div id='root'></div>";
  useApp.setState({
    vault: { root: "C:/회사 노트", name: "회사 노트", drive: null, store_dir: "", store_on_this_pc: false, store_warning: null },
    rail: [
      { path: "C:/회사 노트", name: "회사 노트" },
      { path: "C:/개인 공부", name: "개인 공부" },
    ],
  });
  root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<VaultRail />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  useApp.setState(clean, true);
});

const view = (label: string) => [...document.querySelectorAll<HTMLButtonElement>(".rail-view")].find((b) => b.textContent === label)!;
const press = (label: string) => act(async () => view(label).click());
const pressed = () => [...document.querySelectorAll(".rail-view[aria-pressed=true]")].map((b) => b.textContent);

describe("note folder rail", () => {
  it("shows two letters and keeps the full name for hover and screen readers", () => {
    const b = [...document.querySelectorAll<HTMLElement>(".rail-btn:not(.add)")];
    expect(b.map((x) => x.textContent)).toEqual(["회사", "개인"]);
    expect(b[1].getAttribute("aria-label")).toBe("개인 공부");
    expect(b[1].title).toContain("개인 공부");
  });

  it("opens the whole folder and changes that one tab's view", async () => {
    expect(pressed()).toEqual([]);
    await press("표");
    expect(useApp.getState().viewTabs).toEqual([{ folder: "", mode: "table" }]);
    expect(pressed()).toEqual(["표"]);
    await press("보드");
    await press("보드");
    expect(useApp.getState().viewTabs).toEqual([{ folder: "", mode: "board" }]);
    expect(pressed()).toEqual(["보드"]);
  });

  it("leaves a subfolder's view tab alone", async () => {
    await act(async () => useApp.setState({ tableView: "업무", folderMode: "table", viewTabs: [{ folder: "업무", mode: "table" }] }));
    expect(pressed()).toEqual([]);
    await press("캘린더");
    expect(useApp.getState().viewTabs).toEqual([
      { folder: "업무", mode: "table" },
      { folder: "", mode: "calendar" },
    ]);
  });

  it("can't be pressed while another note folder is opening", async () => {
    await act(async () => useApp.setState({ switching: "C:/개인 공부" }));
    expect(view("표").disabled).toBe(true);
  });
});
