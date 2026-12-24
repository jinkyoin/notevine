// PDF 본문 검색 (FR-SRC-08): 새 PDF만 읽고, 못 읽는 파일이 나머지를 막지 않는다. 복사한 글은 출처 링크가 달린 인용이다.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
const pages = vi.hoisted(() => ({ read: vi.fn<(abs: string) => Promise<string[]>>() }));
vi.mock("./fileText", () => ({ pdfPages: pages.read, fileText: vi.fn() }));

import { api, type PdfFile, type PdfHit, type PdfScan, type VaultInfo } from "../api";
import { useApp } from "../store";
import { agreeToRead, hitMarkdown, pdfPageLink, pdfTerms, retryFailed, updatePdfTexts, usePdfSearch } from "./pdfSearch";
import { parseAnnotations } from "./pdfNotes";
import { noteToHtml } from "./renderNote";

const file = (path: string, mtime = 1): PdfFile => ({ path, mtime, size: 10 });
const scan = (p: Partial<PdfScan>): PdfScan => ({ total: 0, pending: [], empty: [], online_only: [], ...p });
const open = (root: string, drive: VaultInfo["drive"] = null) => useApp.setState({ vault: { root, name: "v", drive } as VaultInfo });
const state = () => usePdfSearch.getState();

let n = 0;
let root: string;
beforeEach(() => {
  root = `C:\\v${++n}`; // failures are remembered per folder
  open(root);
  pages.read.mockReset().mockResolvedValue(["글"]);
  vi.spyOn(api, "attachmentPath").mockImplementation(async (p) => `${root}\\${p}`);
  vi.spyOn(api, "pdfPutText").mockResolvedValue(true);
});
afterEach(() => vi.restoreAllMocks());

describe("reading the PDFs", () => {
  it("keeps the text of new ones and goes on after one that can't be read", async () => {
    vi.spyOn(api, "pdfScan").mockResolvedValue(scan({ total: 4, pending: [file("a.pdf"), file("깨짐.pdf"), file("스캔.pdf")], empty: ["옛 스캔.pdf"] }));
    pages.read.mockImplementation(async (abs) => {
      if (abs.includes("깨짐")) throw new Error("Invalid PDF structure.");
      return abs.includes("스캔") ? ["", ""] : ["첫 쪽", "둘째 쪽"];
    });
    await updatePdfTexts();
    expect(vi.mocked(api.pdfPutText).mock.calls).toEqual([
      [root, file("a.pdf"), ["첫 쪽", "둘째 쪽"]],
      [root, file("스캔.pdf"), ["", ""]],
    ]);
    expect(state()).toMatchObject({ total: 4, reading: null, error: null, empty: ["옛 스캔.pdf", "스캔.pdf"] });
    expect(state().failed).toEqual([{ path: "깨짐.pdf", error: "Invalid PDF structure." }]);
  });

  it("doesn't try a failed one again until it changes or the user asks", async () => {
    const list = vi.spyOn(api, "pdfScan").mockResolvedValue(scan({ pending: [file("a.pdf")] }));
    pages.read.mockRejectedValue(new Error("x"));
    await updatePdfTexts();
    await updatePdfTexts();
    expect(pages.read).toHaveBeenCalledTimes(1);
    expect(state().failed).toHaveLength(1);
    list.mockResolvedValue(scan({ pending: [file("a.pdf", 2)] }));
    await updatePdfTexts();
    expect(pages.read).toHaveBeenCalledTimes(2);
    retryFailed();
    await vi.waitFor(() => expect(pages.read).toHaveBeenCalledTimes(3));
  });

  it("stops when another folder opens, and reads that one", async () => {
    const first = root;
    const list = vi.spyOn(api, "pdfScan").mockImplementation(async (r) => scan(r === first ? { pending: [file("a.pdf"), file("b.pdf")] } : { total: 7 }));
    pages.read.mockImplementation(async () => {
      open("D:\\other");
      void updatePdfTexts(); // as the panel does
      return ["글"];
    });
    await updatePdfTexts();
    expect(pages.read).toHaveBeenCalledTimes(1);
    expect(list.mock.calls.map((c) => c[0])).toEqual([first, "D:\\other"]);
    expect(state()).toMatchObject({ root: "D:\\other", total: 7, reading: null });
  });

  it("asks before reading a Google Drive folder", async () => {
    open(root, "google");
    vi.spyOn(api, "pdfScan").mockResolvedValue(scan({ total: 2, pending: [file("a.pdf")] }));
    await updatePdfTexts();
    expect(state().askFirst).toBe(1);
    expect(pages.read).not.toHaveBeenCalled();
    agreeToRead();
    await vi.waitFor(() => expect(api.pdfPutText).toHaveBeenCalledTimes(1));
    expect(state().askFirst).toBeNull();
  });

  it("reports text that can't be kept instead of blaming the PDF", async () => {
    vi.spyOn(api, "pdfScan").mockResolvedValue(scan({ pending: [file("a.pdf"), file("b.pdf")] }));
    vi.mocked(api.pdfPutText).mockRejectedValue(new Error("disk full"));
    await updatePdfTexts();
    expect(state()).toMatchObject({ error: "disk full", failed: [], reading: null });
  });
});

describe("the search box", () => {
  it("takes words, phrases and signs as plain text", () => {
    expect(pdfTerms('사업 "예산 집행" 제3조: #1')).toEqual(["사업", "예산 집행", "제3조:", "#1"]);
    expect(pdfTerms('  "열린 구')).toEqual(["열린 구"]);
    expect(pdfTerms('""')).toEqual([]);
  });
});

describe("the copied source", () => {
  const hit = (path: string, ...parts: string[]): PdfHit => ({ path, page: 3, parts: parts.map((text, i) => ({ text, hit: i % 2 === 1 })) });

  it("is a quote with the page link annotations use", () => {
    const md = hitMarkdown(hit("자료/계획서.pdf", "본 사업의 ", "예산", "은 1억이다."));
    expect(md).toBe("> 본 사업의 예산은 1억이다.\n>\n> [[자료/계획서.pdf#page=3|계획서.pdf p.3]]\n");
    const html = noteToHtml(md);
    expect(html).toContain('data-target="자료/계획서.pdf" data-heading="page=3"');
    expect(parseAnnotations(md)).toEqual([]);
  });

  it("doesn't turn the PDF's words into tags, links or formatting", () => {
    const html = noteToHtml(hitMarkdown(hit("a.pdf", "#1 [[노트]] *별* ==강조== 1~3월, 4~6월 <b> $x$ a_b")));
    expect(html).toContain("#1 [[노트]] *별* ==강조== 1~3월, 4~6월 &lt;b&gt; $x$ a_b");
    expect(html).not.toMatch(/data-tag|<em>|<mark>|<del>|<b>|katex/);
  });

  it("falls back to a markdown link when [[ ]] can't hold the name", () => {
    const link = pdfPageLink("자료/[공고] 요청서(안).pdf", 3);
    expect(link).toBe(`[\\[공고\\] 요청서(안).pdf p.3](/${encodeURIComponent("자료")}/%5B${encodeURIComponent("공고")}%5D%20${encodeURIComponent("요청서")}%28${encodeURIComponent("안")}%29.pdf#page=3)`);
    expect(noteToHtml(link)).toContain("[공고] 요청서(안).pdf p.3</a>");
  });
});
