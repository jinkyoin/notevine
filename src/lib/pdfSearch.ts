// PDF 본문 검색 (FR-SRC-08): 노트 폴더의 PDF에서 글자를 뽑아 이 PC의 색인(pdf_text.rs)에 두고 찾는다.
// 글자는 PDF 검색을 처음 쓸 때 뽑고, 다음부터는 새로 생기거나 바뀐 PDF만 읽는다. PDF 파일은 읽기만 한다.
import { create } from "zustand";
import { api, errorMessage, type PdfFile, type PdfHit } from "../api";
import { useApp } from "../store";
import { pdfPages } from "./fileText";

export interface FailedPdf {
  path: string;
  error: string;
}

interface PdfSearchState {
  /** The search tab looks in PDFs instead of notes. */
  on: boolean;
  /** The note folder the rest is about. */
  root: string | null;
  /** PDFs in the folder; null before they were counted. */
  total: number | null;
  /** Reading: how many of `todo` are done. Null when not reading. */
  reading: { done: number; todo: number } | null;
  /** Google Drive can't say which files are on this PC, so reading waits for the user's yes. */
  askFirst: number | null;
  empty: string[];
  onlineOnly: string[];
  failed: FailedPdf[];
  /** The folder's PDFs could not be listed or their text not kept. */
  error: string | null;
  /** Goes up when there is new text to search. */
  seq: number;
  setOn(on: boolean): void;
}

const NONE = { total: null, reading: null, askFirst: null, empty: [], onlineOnly: [], failed: [], error: null };

export const usePdfSearch = create<PdfSearchState>((set) => ({
  on: false,
  root: null,
  ...NONE,
  seq: 0,
  setOn: (on) => set({ on }),
}));

/** PDFs that could not be read, by folder, path and version: not tried again until they change or the user asks. */
const failures = new Map<string, string>();
const failKey = (root: string, f: PdfFile) => `${root}\n${f.path}\n${f.mtime}\n${f.size}`;
/** Google Drive folders the user agreed to read this session. */
const agreed = new Set<string>();

let running = false;
let again = false;

/** Brings the text of the open folder's PDFs up to date, one file after another. */
export async function updatePdfTexts(): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await readPending();
    } while (again);
  } finally {
    running = false;
  }
}

async function readPending(): Promise<void> {
  const vault = useApp.getState().vault;
  if (!vault) return;
  const root = vault.root;
  const here = () => useApp.getState().vault?.root === root;
  const set = (s: Partial<PdfSearchState>) => here() && usePdfSearch.setState(s);
  if (usePdfSearch.getState().root !== root) usePdfSearch.setState({ ...NONE, root });
  try {
    const scan = await api.pdfScan(root);
    const failed = scan.pending.flatMap((f) => {
      const error = failures.get(failKey(root, f));
      return error === undefined ? [] : [{ path: f.path, error }];
    });
    const todo = scan.pending.filter((f) => !failures.has(failKey(root, f)));
    const ask = todo.length > 0 && vault.drive === "google" && !agreed.has(root);
    const empty = [...scan.empty];
    set({
      total: scan.total,
      empty,
      onlineOnly: scan.online_only,
      failed,
      error: null,
      askFirst: ask ? todo.length : null,
      reading: todo.length && !ask ? { done: 0, todo: todo.length } : null,
      seq: usePdfSearch.getState().seq + 1,
    });
    if (ask) return;
    for (const [i, f] of todo.entries()) {
      if (!here()) return;
      let pages: string[] | null = null;
      try {
        // Another folder may open while the path is looked up: then it isn't this folder's file.
        const abs = await api.attachmentPath(f.path);
        if (!here()) return;
        pages = await pdfPages(abs);
      } catch (e) {
        if (!here()) return;
        const error = errorMessage(e);
        failures.set(failKey(root, f), error);
        failed.push({ path: f.path, error });
      }
      // Failing here (disk full...) isn't the PDF's fault: it stops the reading instead.
      if (pages && (await api.pdfPutText(root, f, pages)) && pages.every((p) => !p.trim())) empty.push(f.path);
      set({
        reading: i + 1 < todo.length ? { done: i + 1, todo: todo.length } : null,
        empty: [...empty],
        failed: [...failed],
        seq: usePdfSearch.getState().seq + 1,
      });
    }
  } catch (e) {
    set({ error: errorMessage(e), reading: null });
  }
}

/** Reads the PDFs of a Google Drive folder after the user agreed. */
export function agreeToRead() {
  const root = useApp.getState().vault?.root;
  if (root) agreed.add(root);
  void updatePdfTexts();
}

/** Tries the PDFs that failed once more. */
export function retryFailed() {
  failures.clear();
  void updatePdfTexts();
}

/** Search words: separated by spaces, `"in quotes"` as one. Everything else (`#`, `:`) is plain text here. */
export function pdfTerms(input: string): string[] {
  return (input.match(/"[^"]*"?|[^\s"]+/g) ?? []).map((t) => t.replace(/"/g, "").trim()).filter(Boolean);
}

/** The found sentence as plain text ("…" where it was cut). */
export function hitText(hit: PdfHit): string {
  return hit.parts.map((p) => p.text).join("");
}

/** Keeps a PDF's words from turning into tags, links or formatting in a note. */
function plain(s: string): string {
  const t = s.replace(/[\\`*_[\]<#$]|==/g, "\\$&");
  // One "~" (1~3월) is only text; two strike out what is between them.
  return (t.match(/~/g) ?? []).length > 1 ? t.replace(/~/g, "\\~") : t;
}

/** A link to a page of a PDF, `[[문서.pdf#page=3|문서.pdf p.3]]`. */
export function pdfPageLink(path: string, page: number): string {
  const label = `${path.split("/").pop()} p.${page}`;
  if (!/[[\]|#]/.test(path)) return `[[${path}#page=${page}|${label}]]`;
  // `[공고] 문서.pdf` can't be written in [[ ]]: a markdown link from the top of the note folder.
  const dest = path.split("/").map((s) => encodeURIComponent(s).replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29")));
  return `[${plain(label)}](/${dest.join("/")}#page=${page})`;
}

/** The sentence as a quote, with the file and page it is from. */
export function hitMarkdown(hit: PdfHit): string {
  return `> ${plain(hitText(hit))}\n>\n> ${pdfPageLink(hit.path, hit.page)}\n`;
}
