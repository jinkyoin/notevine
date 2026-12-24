// @vitest-environment jsdom
// SCR-05 검색의 [PDF] (FR-SRC-08): 결과를 누르면 그 쪽이 열리고 [복사]는 출처까지 복사한다. 노트 검색은 그대로다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { api, type PdfHit, type VaultInfo } from "../api";
import { usePdfSearch } from "../lib/pdfSearch";
import { useApp } from "../store";
import { SearchPanel } from "./SearchPanel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const HITS: PdfHit[] = [
  { path: "자료/계획서.pdf", page: 2, parts: [{ text: "사업 ", hit: false }, { text: "예산", hit: true }] },
  { path: "자료/계획서.pdf", page: 5, parts: [{ text: "예산", hit: true }] },
  { path: "b.pdf", page: 1, parts: [{ text: "예산", hit: true }] },
];
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;
const click = (el: Element) => act(async () => (el as HTMLElement).click());
const wait = () => act(() => new Promise<void>((r) => setTimeout(r, 260)));
async function type(text: string) {
  const input = host.querySelector<HTMLInputElement>(".search-input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await wait();
}

beforeEach(async () => {
  usePdfSearch.setState({ on: false, root: null });
  useApp.setState({ vault: { root: "C:\\v", name: "v", drive: null } as VaultInfo, searchSeed: null });
  vi.spyOn(api, "search").mockResolvedValue({ hits: [{ path: "가.md", title: "가", mtime: 0, parts: [], line: null }], total: 1, took_ms: 1 });
  vi.spyOn(api, "pdfScan").mockResolvedValue({ total: 3, pending: [], empty: ["스캔.pdf"], online_only: [] });
  vi.spyOn(api, "pdfSearch").mockResolvedValue({ hits: HITS, total: 3, shown: 3, took_ms: 2 });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(<SearchPanel />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

it("searches notes until [PDF] is chosen, and doesn't touch the PDFs before", async () => {
  await type("예산 status:검토");
  expect(api.search).toHaveBeenLastCalledWith(expect.objectContaining({ text: ["예산"], props: [expect.objectContaining({ key: "status" })] }));
  expect(host.querySelector(".results")!.textContent).toContain("가");
  expect(api.pdfScan).not.toHaveBeenCalled();
  expect(api.pdfSearch).not.toHaveBeenCalled();
});

it("shows PDF pages by file, opens the page and copies the source", async () => {
  await type("예산");
  await click(button("PDF"));
  await wait();
  expect(api.pdfSearch).toHaveBeenLastCalledWith("C:\\v", ["예산"]);
  expect([...host.querySelectorAll(".pdf-hit-file .r-title")].map((e) => e.textContent)).toEqual(["계획서.pdf", "b.pdf"]);
  expect([...host.querySelectorAll(".pdf-hit-page")].map((e) => e.textContent)).toEqual(["p.2", "p.5", "p.1"]);
  expect(host.querySelector(".pdf-hit mark")!.textContent).toBe("예산");
  expect(host.querySelector(".pdf-skipped")!.textContent).toContain("스캔.pdf");
  expect(host.querySelector(".filters")).toBeNull();

  const openPdf = vi.fn();
  useApp.setState({ openPdf });
  await click(host.querySelectorAll(".pdf-hit-open")[1]);
  expect(openPdf).toHaveBeenCalledWith("자료/계획서.pdf", 5);

  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  await click(host.querySelector(".pdf-hit-copy")!);
  expect(writeText).toHaveBeenCalledWith("> 사업 예산\n>\n> [[자료/계획서.pdf#page=2|계획서.pdf p.2]]\n");
  expect(openPdf).toHaveBeenCalledTimes(1);

  await click(button("노트"));
  await wait();
  expect(host.querySelector(".results")!.textContent).toContain("가");
  expect(host.querySelector(".filters")).not.toBeNull();
});

it("goes back to notes for a clicked tag", async () => {
  await click(button("PDF"));
  await act(async () => useApp.getState().searchTag("업무"));
  await wait();
  expect(usePdfSearch.getState().on).toBe(false);
  expect(api.search).toHaveBeenLastCalledWith(expect.objectContaining({ tags: ["업무"] }));
});
