// FR-EXP-01 노트를 PDF로 내보내기, FR-EXP-02 노트 인쇄 (SCR-04 읽기 모드 모습 그대로).
// 노트를 읽기 모드와 같은 순서(정화된 HTML → 링크·첨부 그림·임베드 → 수식·Mermaid)로 화면 밖 인쇄용 상자에
// 다시 그리고, 인쇄할 때는 그 상자만 보이게 한다. 앱 화면(편집/읽기 모드, 스크롤, 분할 창)은 건드리지 않는다.
// PDF는 WebView2의 PrintToPdf(Rust `print_to_pdf`), 인쇄는 WebView2의 인쇄 창(window.print)을 쓴다.
// 노트 파일은 읽기만 한다.
import "./printNote.css";
import { save } from "@tauri-apps/plugin-dialog";
import { api, errorMessage } from "../api";
import { useApp } from "../store";
import { fillEmbeds, fillImages, markLinks } from "../components/NoteView";
import { safeHtml } from "./safeHtml";
import { shownNoteText } from "./shownNotes";
import { holdVault, vaultClosing } from "./vaultHold";
import { drawRichBlocks } from "./richBlocks";
import { drawQueryTables } from "../components/queryPrint";
import { noteTitle } from "./tree";
import { tx } from "../i18n";

/**
 * The longest the drawing of the box (pictures, embedded notes, formulas, diagrams, fonts) may take. Past it,
 * what is drawn is printed, nothing arriving later is put in, and the user is told.
 */
export const SETTLE_MS = 15_000;
/** The longest a read of the note or of the backup state may take before the job is given up. */
const READ_MS = 15_000;
/** Vaults whose "the PDF is not encrypted" notice was already shown (FR-EXP-03). */
const CRYPT_NOTICE_KEY = "nv.pdfCryptNotice";

/** A file name for the note's PDF: the note's name without characters Windows refuses. */
export function pdfFileName(path: string): string {
  const name = noteTitle(path)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/, "")
    .trim();
  return `${name || "노트"}.pdf`;
}

/** The job was called off: the note folder changed under it, or it was stopped. Not shown as a failure. */
export class PrintCancelled extends Error {
  constructor() {
    super(tx("노트 폴더가 바뀌어 PDF 내보내기·인쇄를 멈췄습니다"));
  }
}

/** Rejection of withLimit when the time ran out. */
class TooLate extends Error {}

/** `p`, or a rejection (TooLate, with `message`) once `ms` passed. The timer never outlives it. */
function withLimit<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer = 0;
  const late = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => reject(new TooLate(message)), ms);
  });
  return Promise.race([p, late]).finally(() => window.clearTimeout(timer));
}

/**
 * One print or export, from the click to the end: the note folder and note it started in, fixed. While it runs the
 * folder can't be switched or closed (lib/vaultHold); `live()` also checks the folder after every read, so an answer
 * that arrives after a change is never put on paper.
 */
export interface PrintJob {
  readonly root: string;
  readonly path: string;
  /** False once the job ended or its note folder is no longer the one on screen. */
  live(): boolean;
  /** Throws PrintCancelled unless live. */
  check(): void;
}

/**
 * The note's text as shown, fixed now: an editor's on screen (either pane; unsaved edits, a failed save and a sheet
 * cell not yet left too, lib/shownNotes), else the file's. Never writes to disk.
 */
export async function noteTextFor(job: PrintJob): Promise<string> {
  job.check();
  const shown = shownNoteText(job.root, job.path);
  if (shown !== null) return shown;
  // No editor shows it: the file is what the screen shows.
  const text = await withLimit(api.readNote(job.path), READ_MS, tx("노트를 읽는 데 너무 오래 걸립니다"));
  job.check();
  return text;
}

/** YouTube players become their address: a printed page can't play them, and printing loads nothing from the network. */
function quietVideos(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>(".nv-video[data-youtube], .nv-video-yt").forEach((el) => {
    const id = el.dataset.youtube ?? /\/embed\/([\w-]+)/.exec(el.querySelector("iframe")?.src ?? "")?.[1] ?? "";
    const p = Object.assign(document.createElement("span"), {
      className: "nv-print-video",
      textContent: id ? `YouTube: https://youtu.be/${id}` : tx("YouTube 영상"),
    });
    el.replaceWith(p);
  });
}

/** True once pictures have loaded (or failed) and formulas, diagrams and embedded notes are drawn. */
export function printReady(root: HTMLElement): boolean {
  for (const img of root.querySelectorAll<HTMLImageElement>("img")) {
    if (img.dataset.embed !== undefined && !img.getAttribute("src")) return false; // path not looked up yet
    if (img.getAttribute("src") && !img.complete) return false;
  }
  for (const d of root.querySelectorAll<HTMLElement>("[data-mermaid]")) {
    if (!d.classList.contains("drawn") && !d.querySelector(".mermaid-error")) return false;
  }
  for (const m of root.querySelectorAll<HTMLElement>("[data-tex]")) {
    if (!m.querySelector(".katex")) return false;
  }
  return true;
}

export interface PrintBox {
  box: HTMLElement;
  /** False: the time ran out and the box is printed as far as it got. */
  whole: boolean;
  /** Takes the box away and gives the screen back. Safe to call twice. */
  done(): void;
}

/**
 * Draws the note into a box of its own outside the screen, the way the read view does, and waits until it is
 * whole, for `ms` at most. While the box is there, printing shows it and nothing else (src/lib/printNote.css).
 * Everything that draws checks `live` before it touches the box: once the time is up, the job ends or the
 * note folder changes, nothing more is put in. Throws PrintCancelled (and takes the box away) if the folder changed.
 */
export async function buildPrintBox(job: PrintJob, text: string, ms = SETTLE_MS): Promise<PrintBox> {
  const { path } = job;
  const box = document.createElement("div");
  box.className = "nv-print";
  box.setAttribute("aria-hidden", "true");
  box.inert = true; // nothing in it can be clicked, focused or ticked
  const title = Object.assign(document.createElement("h1"), { className: "note-title", textContent: noteTitle(path) });
  const body = Object.assign(document.createElement("div"), { className: "note-view" });
  body.innerHTML = safeHtml(text);
  quietVideos(body);
  box.append(title, body);
  document.body.append(box);
  document.documentElement.classList.add("nv-printing");

  /** Drawing goes on until the time is up or the box is done with. */
  let drawing = true;
  const isLive = () => drawing && job.live();
  const done = () => {
    drawing = false;
    box.remove();
    if (!document.querySelector(".nv-print")) document.documentElement.classList.remove("nv-printing");
  };
  const draw = async () => {
    const notes = useApp.getState().notes;
    markLinks(body, notes);
    await Promise.all([
      fillImages(body, path, isLive),
      fillEmbeds(body, path, [`${path}#`], { openPath: path, openText: text, notes, live: isLive, sheets: new Map() }),
      drawRichBlocks(body, isLive),
      // Condition tables as their result now, read in this job's note folder (FR-PRP-07).
      drawQueryTables(body, isLive),
    ]);
    if (!isLive()) return;
    quietVideos(body); // those of embedded notes
    // Pictures loading, and formulas or diagrams of embedded notes still on their way.
    while (isLive() && !printReady(body)) await new Promise((r) => setTimeout(r, 50));
    await document.fonts?.ready;
  };
  const work = draw();
  work.catch(() => {}); // a failure after the time ran out has no one left to tell
  let whole = true;
  try {
    await withLimit(work, ms, "").catch((e: unknown) => {
      if (!(e instanceof TooLate)) throw e;
      whole = false;
    });
    drawing = false; // from here on the box is what is printed: nothing late goes in
    job.check();
    // A task box is a picture of the note here, not something to tick: drawn like the note's own, not greyed.
    body.querySelectorAll<HTMLInputElement>("input").forEach((i) => (i.disabled = false));
    quietVideos(body);
  } catch (e) {
    done();
    throw e;
  }
  return { box, whole, done };
}

/** One print or export at a time: WebView2 prints one page at a time too, and the note folder is held meanwhile. */
let busy = false;

/**
 * Starts a job on `path` in the note folder on screen, or says why not and returns null (another job running,
 * no folder, or a folder switch under way). `end()` must be called, in all cases (finally).
 */
function startJob(path: string, holdReason: string): (PrintJob & { end(): void }) | null {
  const s = useApp.getState();
  if (busy) {
    s.toast(tx("이미 PDF 내보내기나 인쇄를 하고 있습니다. 끝난 뒤에 다시 하세요"), "error");
    return null;
  }
  const root = s.vault?.root;
  if (!root) return null;
  // A close waiting on its save question counts too: the close and the job never run together.
  if (s.switching || s.switchLocked || vaultClosing()) {
    s.toast(tx("노트 폴더를 바꾸거나 닫는 중입니다. 끝난 뒤에 다시 하세요"), "error");
    return null;
  }
  busy = true;
  const release = holdVault(holdReason);
  let ended = false;
  const live = () => !ended && useApp.getState().vault?.root === root;
  return {
    root,
    path,
    live,
    check() {
      if (!live()) throw new PrintCancelled();
    },
    end() {
      if (ended) return;
      ended = true;
      release();
      busy = false;
    },
  };
}

/** Tells how a job ended badly: a cancel as such, anything else through `failed`. */
function tellFailure(e: unknown, failed: (message: string) => string) {
  useApp.getState().toast(e instanceof PrintCancelled ? e.message : failed(errorMessage(e)), "error");
}

function cryptNoticeShown(root: string): boolean {
  try {
    return (JSON.parse(localStorage.getItem(CRYPT_NOTICE_KEY) ?? "[]") as string[]).includes(root);
  } catch {
    return false;
  }
}

function rememberCryptNotice(root: string) {
  try {
    const seen = JSON.parse(localStorage.getItem(CRYPT_NOTICE_KEY) ?? "[]") as string[];
    if (!seen.includes(root)) localStorage.setItem(CRYPT_NOTICE_KEY, JSON.stringify([...seen, root]));
  } catch {
    localStorage.setItem(CRYPT_NOTICE_KEY, JSON.stringify([root]));
  }
}

/**
 * In a vault whose backup is encrypted, says once that the PDF is not (FR-EXP-03).
 * False: the user stopped there.
 */
async function cryptNotice(): Promise<boolean> {
  const s = useApp.getState();
  const root = s.vault?.root;
  if (!root || cryptNoticeShown(root)) return true;
  // Not known in time: told, to be safe.
  const encrypted = await withLimit(api.backupStatus(), READ_MS, "").then(
    (b) => b.encrypted,
    (e: unknown) => e instanceof TooLate,
  );
  if (!encrypted) return true;
  const go = await s.ask(
    tx("PDF는 암호화되지 않습니다"),
    tx("이 노트 폴더는 백업을 암호화하지만, 내보낸 PDF 파일은 암호화되지 않습니다. PDF를 보관하거나 보낼 때 주의하세요. 이 안내는 이 노트 폴더에서 한 번만 나옵니다."),
    tx("계속"),
  );
  if (go) rememberCryptNotice(root);
  return go;
}

/** FR-EXP-01: saves the note as a PDF where the user picks, as the read view shows it on A4. */
export async function exportNotePdf(path: string): Promise<void> {
  const job = startJob(path, tx("PDF를 만드는 중입니다. 끝난 뒤에 노트 폴더를 바꾸세요"));
  if (!job) return;
  let pb: PrintBox | null = null;
  try {
    // The note as it is now: what is typed while the dialogs are open is not in it.
    const text = await noteTextFor(job);
    if (!(await cryptNotice())) return;
    job.check();
    const dest = await save({
      title: tx("PDF로 내보내기"),
      defaultPath: pdfFileName(path),
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    }).catch(() => null);
    if (!dest) return;
    job.check();
    // The dialog adds ".pdf" to a bare name and asks before replacing that file. A name it let through with
    // another extension is refused: adding ".pdf" here would write a file the user was never asked about.
    if (!/\.pdf$/i.test(dest)) {
      useApp.getState().toast(tx("PDF 파일(.pdf)로만 저장할 수 있습니다: {0}", dest), "error");
      return;
    }
    const file = dest;
    pb = await buildPrintBox(job, text);
    await api.printToPdf(file);
    const { toast } = useApp.getState();
    toast(tx("PDF로 저장했습니다: {0}", file));
    if (!pb.whole) toast(tx("그림·다이어그램 일부를 {0}초 안에 그리지 못해 그 자리가 빈 채로 저장했습니다", SETTLE_MS / 1000), "error");
  } catch (e) {
    tellFailure(e, (m) => tx("PDF로 내보내지 못했습니다: {0}", m));
  } finally {
    pb?.done();
    job.end();
  }
}

/** Longest the box waits for the print window to close (it is needed while the preview is shown). */
const PRINT_WINDOW_MS = 30 * 60_000;

/** Opens the print window; resolves when it is closed (printed or not). */
function printWindowClosed(): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      window.removeEventListener("afterprint", finish);
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, PRINT_WINDOW_MS);
    window.addEventListener("afterprint", finish);
    window.print();
  });
}

/** FR-EXP-02: opens the print window for the note, as the read view shows it. */
export async function printNote(path: string): Promise<void> {
  const job = startJob(path, tx("인쇄를 준비하는 중입니다. 끝난 뒤에 노트 폴더를 바꾸세요"));
  if (!job) return;
  let pb: PrintBox | null = null;
  try {
    pb = await buildPrintBox(job, await noteTextFor(job));
    if (!pb.whole) useApp.getState().toast(tx("그림·다이어그램 일부를 {0}초 안에 그리지 못해 그 자리가 빈 채로 인쇄합니다", SETTLE_MS / 1000), "error");
    await printWindowClosed();
  } catch (e) {
    tellFailure(e, (m) => tx("인쇄하지 못했습니다: {0}", m));
  } finally {
    pb?.done();
    job.end();
  }
}
