// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import type { FolderTable as Table } from "../api";
import { BOARD_STEP, FolderBoard } from "./FolderBoard";
import { FolderTable, TABLE_STEP } from "./FolderTable";

const table = (n: number): Table => ({
  columns: ["status"],
  rows: Array.from({ length: n }, (_, i) => {
    const title = String(i).padStart(4, "0");
    return { path: `${title}.md`, title, mtime: i, props: { status: i < 5 ? "대기" : "진행" } };
  }),
});
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
});
afterEach(() => act(async () => root.unmount()));
const count = (sel: string) => document.querySelectorAll(sel).length;
const more = () => document.querySelector<HTMLButtonElement>(".show-more");

describe("folder views with many notes", () => {
  it("draws the table in steps, sorted over all notes", async () => {
    await act(async () => root.render(<FolderTable folder="" table={table(TABLE_STEP + 10)} />));
    expect(count("tbody tr")).toBe(TABLE_STEP);
    expect(more()!.textContent).toContain("10");
    // Last header is the changed date, newest first: a note not drawn before comes to the top.
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("th button")].pop()!.click());
    expect(document.querySelector("tbody tr")!.textContent).toContain(String(TABLE_STEP + 9));
    await act(async () => more()!.click());
    expect(count("tbody tr")).toBe(TABLE_STEP + 10);
    expect(more()).toBeNull();
  });

  it("draws each board column in steps and counts all its cards", async () => {
    await act(async () => root.render(<FolderBoard table={table(BOARD_STEP + 25)} />));
    expect(count(".card")).toBe(BOARD_STEP + 5);
    expect([...document.querySelectorAll(".count")].map((c) => c.textContent)).toContain(String(BOARD_STEP + 20));
    await act(async () => more()!.click());
    expect(count(".card")).toBe(BOARD_STEP + 25);
    expect(more()).toBeNull();
  });
});
