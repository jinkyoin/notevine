// PDF의 쪽별 글자 (FR-SRC-08): 열지 못하거나 답이 없는 파일은 이유를 알리고 끝나, 다른 PDF를 막지 않는다.
import { beforeEach, expect, it, vi } from "vitest";

const pdf = vi.hoisted(() => ({ getDocument: vi.fn(), destroy: vi.fn(async () => {}) }));
vi.mock("pdfjs-dist", () => ({ GlobalWorkerOptions: {}, getDocument: pdf.getDocument }));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "worker" }));
vi.mock("@tauri-apps/api/core", () => ({ convertFileSrc: (p: string) => p, invoke: vi.fn(async () => "C:\\v\\a.pdf"), Channel: class {} }));

import { fileText, pdfPages } from "./fileText";

type Item = { str: string; hasEOL: boolean };
const page = (items: Item[]) => ({ getTextContent: async () => ({ items }), cleanup: () => {} });
const opens = (pages: unknown[]) => ({
  promise: Promise.resolve({ numPages: pages.length, getPage: async (n: number) => pages[n - 1], destroy: pdf.destroy }),
  destroy: pdf.destroy,
});
const fails = (name: string) => {
  const promise = Promise.reject(Object.assign(new Error("engine words"), { name }));
  promise.catch(() => {});
  return { promise, destroy: pdf.destroy };
};
const two = [page([{ str: "사업관", hasEOL: true }, { str: "리", hasEOL: false }]), page([])];

beforeEach(() => void vi.clearAllMocks());

it("gives the text of each page, empty ones too", async () => {
  pdf.getDocument.mockReturnValue(opens(two));
  expect(await pdfPages("a.pdf")).toEqual(["사업관\n리", ""]);
  expect(pdf.destroy).toHaveBeenCalledTimes(1);
});

it("still marks pages for AI, without the empty ones", async () => {
  pdf.getDocument.mockReturnValue(opens(two));
  expect(await fileText("a.pdf")).toBe("[p.1]\n사업관\n리");
});

it("says why a file can't be read", async () => {
  pdf.getDocument.mockReturnValue(fails("PasswordException"));
  await expect(pdfPages("a.pdf")).rejects.toThrow("암호가 걸린 PDF입니다");
  pdf.getDocument.mockReturnValue(fails("InvalidPDFException"));
  await expect(pdfPages("a.pdf")).rejects.toThrow("PDF 파일이 비었거나 깨졌습니다");
});

it("gives up on a page that never answers", async () => {
  pdf.getDocument.mockReturnValue(opens([{ getTextContent: () => new Promise(() => {}), cleanup: () => {} }]));
  await expect(pdfPages("a.pdf", 20)).rejects.toThrow("너무 오래");
  expect(pdf.destroy).toHaveBeenCalledTimes(1);
});
