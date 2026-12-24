// AI에 보낼 파일의 글자 (FR-AI-03)와 PDF 본문 검색에 쓸 쪽별 글자 (FR-SRC-08).
// PDF는 화면의 PDF 엔진(pdfjs)으로, 나머지는 앱(filetext.rs)이 뽑는다.
import { convertFileSrc } from "@tauri-apps/api/core";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { api } from "../api";
import { tx } from "../i18n";

/** Stop reading a PDF's pages once this much text is in hand: more is cut before sending anyway. */
const PDF_TEXT_MAX = 60_000;

/**
 * The PDF engine is a third of the start-up script, and is needed only when a PDF is sent to AI
 * or searched: it is loaded then (PdfView loads the same files, so the PDF screen shares them).
 */
async function loadPdfjs() {
  const [pdfjs, worker] = await Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

/** Starts opening a PDF by its absolute path. */
async function openPdf(abs: string) {
  const pdfjs = await loadPdfjs();
  return pdfjs.getDocument({
    url: convertFileSrc(abs),
    cMapUrl: "/pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/pdfjs/standard_fonts/",
    isEvalSupported: false,
  });
}

/** The text of one page (1-based), with its line breaks. */
async function pageText(doc: PDFDocumentProxy, n: number): Promise<string> {
  const page = await doc.getPage(n);
  const content = await page.getTextContent();
  page.cleanup();
  let text = "";
  for (const item of content.items) {
    if (!("str" in item)) continue;
    text += item.str + (item.hasEOL ? "\n" : "");
  }
  return text.replace(/[ \t]+\n/g, "\n").trim();
}

async function pdfText(path: string): Promise<string> {
  const doc = await (await openPdf(await api.attachmentPath(path))).promise;
  try {
    const pages: string[] = [];
    let size = 0;
    for (let i = 1; i <= doc.numPages && size < PDF_TEXT_MAX; i++) {
      const text = await pageText(doc, i);
      if (text) {
        pages.push(`[p.${i}]\n${text}`);
        size += text.length;
      }
    }
    return pages.join("\n\n");
  } finally {
    void doc.destroy();
  }
}

/** Fails when `work` takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(tx("PDF를 읽는 데 너무 오래 걸립니다"))), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * The text of every page of a PDF ("" for a page without any), by its absolute path. A step that
 * gives no answer for `ms` fails the file, so a damaged one can't hold up the others.
 */
export async function pdfPages(abs: string, ms = 30_000): Promise<string[]> {
  const task = await openPdf(abs);
  try {
    const doc = await within(task.promise, ms);
    const pages: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) pages.push(await within(pageText(doc, i), ms));
    return pages;
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    if (name === "PasswordException") throw new Error(tx("암호가 걸린 PDF입니다"));
    if (name === "InvalidPDFException") throw new Error(tx("PDF 파일이 비었거나 깨졌습니다"));
    throw e;
  } finally {
    // Not waited for: the engine of a stuck file may never answer.
    void task.destroy().catch(() => {});
  }
}

/** The text of a vault file to send to AI ("" when it has none, like a scanned PDF). */
export function fileText(path: string): Promise<string> {
  return /\.pdf$/i.test(path) ? pdfText(path) : api.aiFileText(path);
}
