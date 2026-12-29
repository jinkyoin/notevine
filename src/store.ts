import { create } from "zustand";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { openPath as openWithOs, revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  api,
  errorMessage,
  type AppError,
  type LinkChange,
  type NoteRef,
  type RailEntry,
  type RailFile,
  type TreeNode,
  type VaultChanged,
  type VaultConfig,
  type VaultInfo,
  type DeviceTrust,
} from "./api";
import { ancestors, findNode, noteTitle, remapPath } from "./lib/tree";
import { isAlias, looksLikeFile } from "./lib/aliases";
import { unseenConflicts } from "./lib/driveConflicts";
import { setProperty, type Prop } from "./lib/frontmatter";
import { buildReview, period, reviewFolder, reviewName, type ReviewKind } from "./lib/review";
import { day } from "./lib/folderTable";
import { BACKUP_CHANGED_EVENT } from "./lib/backupBadge";
import { opensWithoutAsking } from "./lib/openSafety";
import { annotationEntry, annotationNote, annotationPath } from "./lib/pdfNotes";
import type { ParaFolder } from "./lib/para";
import { insertTemplate } from "./editor/template";
import { setCustomCallouts } from "./lib/callout";
import { findBlockLine, findHeadingLine } from "./lib/headings";
import {
  closeOtherTabs,
  closeTab,
  dropTabs,
  goHistory,
  openTab,
  remapTabs,
  reopenTab,
  stepTab,
  type ClosedTab,
  type Tab,
  type Tabs,
} from "./lib/tabs";

import { nextAfterClose, samePath } from "./lib/rail";
import { dropSnapshot, keepSnapshot, takeSnapshot, type VaultSnapshot } from "./lib/vaultMemory";
import { moveDrafts } from "./lib/drafts";
import { closingSaves, closingSavesSettled } from "./lib/noteSaver";
import { liveEditors, openingEditors, type LiveEditor } from "./lib/liveEditors";
import { boardsFailed, canvasSaveFailures, canvasSavesSettled, queueCanvasSave } from "./lib/canvasSaves";
import { saveKeptBoards } from "./lib/keptBoards";
import { useAi } from "./aiStore";
import { useRightPanel } from "./lib/rightPanel";
import { markVaultClosing, vaultHoldReason } from "./lib/vaultHold";

import { dateLocale, tx } from "./i18n";
export type ToastKind = "info" | "error";

export interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
  action?: { label: string; run: () => void };
}

/** A rename/move waiting for the user to confirm link updates (SCR-15). */
export interface PendingRelocate {
  kind: "rename" | "move";
  path: string;
  /** New name (rename) or new parent folder (move). */
  arg: string;
  changes: LinkChange[];
}

/** What the editor exposes to AI writing (SCR-20). */
export interface EditorApi {
  /** Selected text, or the paragraph around the cursor when nothing is selected (`whole`). */
  selection(): { from: number; to: number; text: string; whole: boolean };
  /** Replaces [from, to) if it still holds `expect`; an undoable edit. */
  replace(from: number, to: number, text: string, expect: string): boolean;
  /** Replaces the whole text via `fn(text, cursor)` and moves the cursor; an undoable edit. */
  rewrite(fn: (text: string, cursor: number) => { text: string; cursor: number }): void;
  /** Puts the keyboard in the note's body (edit mode). */
  focus(): void;
}

export type Modal = "palette" | "quickMemo" | "template" | "settings" | "deleted" | "mdHelp" | "manual" | "clip" | "insertTemplate" | "linkCandidates" | null;
export type SidebarTab = "files" | "search" | "tasks" | "ideas";
/** How a folder is shown in place of the editor: properties table, status board, calendar or link graph. */
export type FolderMode = "table" | "board" | "calendar" | "graph";
export interface ViewTab {
  folder: string;
  mode: FolderMode;
}
export const sameView = (a: ViewTab, b: ViewTab) => a.folder === b.folder && a.mode === b.mode;

/** Defaults used until the vault's config is loaded (mirrors the backend defaults). */
export const DEFAULT_CONFIG: VaultConfig = {
  preset_enabled: false,
  inbox_folder: "00.Inbox",
  project_folder: "10.프로젝트",
  area_folder: "20.영역",
  resource_folder: "30.자료",
  archive_folder: "40.보관",
  journal_folder: "20.영역/업무일지",
  idea_folder: "30.자료/아이디어",
  research_folder: "30.자료/조사자료",
  template_folder: "90.템플릿",
  attachment_folder: "첨부",
  journal_path: "20.영역/업무일지/{{YYYY}}/{{YYYY-MM-DD}}.md",
  idea_statuses: ["아이디어", "검토", "진행", "완료", "보류"],
  link_click: "ctrl",
  update_links_on_rename: true,
  autosave_ms: 1000,
  theme: "system",
  language: "ko",
  folder_colors: {},
  saved_searches: [],
  history_thin_days: 0,
  history_delete_days: 0,
  keybindings: {},
  ai_instructions: "",
  callout_types: [],
};

const NO_TRUST: DeviceTrust = { git: false, backup_minutes: 0, custom_css: false };

/**
 * The note a web clip goes into: the one open in the editor (not a PDF, canvas, folder view
 * or old version shown in its place). null: the clip becomes a note of its own.
 */
export function clipTarget(s: Pick<AppStore, "openPath" | "editorApi" | "pdfView" | "canvasView" | "tableView" | "versionView">): string | null {
  const open = s.openPath;
  if (!open || !/\.md$/i.test(open) || !s.editorApi) return null;
  return s.pdfView || s.canvasView || s.tableView !== null || s.versionView ? null : open;
}

/** Applies the theme setting (FR-UI-02) to the document. */
export function applyTheme(theme: VaultConfig["theme"]) {
  document.documentElement.dataset.theme = theme;
}

/** A tree row currently being named inline (new note/folder or rename). `project`: a new PARA project. */
export type Editing = { mode: "rename"; path: string } | { mode: "new-folder"; parent: string; project?: boolean };
/** How to open a note: in a new tab (Ctrl+click, middle click) instead of the current one. */
export type OpenOpts = { newTab?: boolean };

/** How an editor saves. Resolves false when it could not. */
export type Flush = (force?: boolean) => Promise<boolean | void>;

/** What an editor tells about edits not yet on disk (NFR-REL-01). */
export interface UnsavedHooks {
  /**
   * True while there are edits not yet saved, or a save is still running. `quitting`: the app is
   * about to end, so text still being composed counts too.
   */
  pending(quitting?: boolean): boolean;
  /**
   * The user chose to go on without saving: keep the text aside (drafts) and stop saving it.
   * False: it could not be kept either; the edits stay unsaved and nothing may go on.
   */
  discard(): boolean;
  /**
   * The note at `path` is gone and its editor is about to close: deleted here (`byUser`), or by
   * another program. The editor's last save must not make a note the user deleted again.
   */
  gone?(path: string, byUser: boolean): void;
}

interface AppStore {
  vault: VaultInfo | null;
  tree: TreeNode[];
  /** Every note (path + title), for link completion and resolution. */
  notes: NoteRef[];
  pendingRelocate: PendingRelocate | null;
  /** Line to put the cursor on when the next note opens (from a backlink). */
  jumpLine: number | null;
  /** Heading the jump is for, so read mode can scroll to it ([[노트#제목]]). */
  jumpHeading: string | null;
  /** Bumped on every jump, so a jump within the open note is noticed too. */
  jumpSeq: number;
  /** Show the note formatted (read mode) instead of the editor (Ctrl+E). */
  readMode: boolean;
  /** Bumped after each save so panels that depend on links refresh. */
  savedSeq: number;
  sidebarTab: SidebarTab;
  editorApi: EditorApi | null;
  /** In-app confirmation waiting for an answer (see ConfirmDialog). */
  confirm: {
    title: string;
    message: string;
    okLabel: string;
    focusCancel?: boolean;
    /** A second way to go on, between cancel and ok. */
    alt?: { label: string; choose: () => void };
    resolve: (ok: boolean) => void;
  } | null;
  config: VaultConfig;
  /** What this PC's user allowed the open vault to do. */
  trust: DeviceTrust;
  setTrust(t: DeviceTrust): void;
  modal: Modal;
  /** Version viewer (SCR-10): the note and the version to select first. */
  versionView: { path: string; id: number | null } | null;
  /** Folder shown as a table of its notes' properties in place of the editor (FR-PRP-05), or null. */
  tableView: string | null;
  /** PDF shown in place of the editor (FR-ATT-03): its path and the page to go to. `seq` repeats a jump. */
  pdfView: { path: string; page: number; seq: number } | null;
  /** Canvas board (.canvas) shown in place of the editor, or null. */
  canvasView: string | null;
  folderMode: FolderMode;
  /** Folder views (표·보드·캘린더·그래프) open as tabs next to the note tabs; the one on screen is `tableView` + `folderMode`. */
  viewTabs: ViewTab[];
  /** Folder picked in the file tree while a graph is on screen: its notes stand out there (FR-UI-05). A new object at every pick. */
  graphFocus: { folder: string } | null;
  /** Note shown beside the current one, in the right pane of the split view (FR-EDT-07), or null. */
  splitPath: string | null;
  leftOpen: boolean;
  rightOpen: boolean;
  /** Back/forward note navigation (Alt+←/→) of the tab on screen. */
  back: string[];
  forward: string[];
  /** Open notes, one tab each (FR-EDT-07). The one on screen is `openPath`. */
  tabs: Tab[];
  /** Recently closed tabs, newest last (Ctrl+Shift+T). */
  closedTabs: ClosedTab[];
  /** Bumped to move focus into the search box (Ctrl+Shift+F). */
  searchFocusSeq: number;
  /** Text to put in the search box on the next focus (a clicked #태그), or null to keep it. */
  searchSeed: string | null;
  /** Bumped to start renaming the open note in its title (F2). */
  titleEditSeq: number;
  quickOpen: boolean;
  /** Recently opened note paths, newest first (quick open ordering). */
  recent: string[];
  /** Current editor text (debounced), for the properties panel; null when no note is open. */
  docText: string | null;
  /**
   * Edits the open note's text as if typed (undoable, autosaved). `fn` returns
   * the new text, or null to refuse. Returns false when it was refused.
   */
  editText: (fn: (text: string) => string | null) => boolean;
  expanded: Set<string>;
  openPath: string | null;
  editing: Editing | null;
  toasts: Toast[];
  /** Bumped when another program changes notes; the editor reloads if `externalPaths` has its note. */
  externalSeq: number;
  externalPaths: string[];
  /** Set by the editor; saves unsaved text before files move under it. False: something could not be saved. */
  flushEditor: Flush;
  /**
   * Saves both editors; when that fails, asks whether to go on without saving.
   * True: go on (the unsaved text was kept aside as a draft). False: stay as it is.
   */
  flushOrAsk(): Promise<boolean>;

  /** Note folders on the rail at the window's left edge, in order (FR-VLT-07). */
  rail: RailEntry[];
  /** Root of the folder opened from Explorer that isn't on the rail ("잠깐 연 폴더"), or null. */
  tempVault: string | null;
  /** Folder being checked and opened after a rail click, or null. */
  switching: string | null;
  /** From the save at the start of a folder switch until it ends: editors take no typing then. */
  switchLocked: boolean;
  /** The app is ending (lib/quit): everything is saved, so nothing more may be typed. */
  exitLocked: boolean;
  /** The start screen is shown over the open folder to add another one ("노트 폴더 더 열기"). */
  adding: boolean;
  /** Reads the rail file into `rail`; null when it was never saved. */
  loadRail(): Promise<RailFile | null>;
  /**
   * Opens a vault; true when it opened. It goes on the rail and becomes the one opened at
   * the next start, unless `temporary`.
   */
  openVault(path: string, opts?: { temporary?: boolean }): Promise<boolean>;
  /**
   * Shows another note folder, keeping what this one had on screen for coming back. The
   * latest call wins; if the folder can't be opened, the one shown stays. True when it opened.
   */
  switchVault(path: string, opts?: { temporary?: boolean }): Promise<boolean>;
  /** Takes a folder (the one shown by default) off the rail; the shown one gives way to the next. */
  closeRailVault(path?: string): Promise<void>;
  /** Puts the temporary folder on the rail for good. */
  pinTempVault(): Promise<void>;
  moveRail(path: string, delta: -1 | 1): Promise<void>;
  setAdding(on: boolean): void;
  /** Opens a note Windows handed over (FR-VLT-10), asking before making a note folder. */
  openFileFromOs(path: string): Promise<void>;
  closeVault(): Promise<void>;
  refreshTree(): Promise<void>;
  toggleFolder(path: string, open?: boolean): void;
  /** Opens a note in the current tab, or in a new one with `newTab`; an open note's tab is reused. */
  openNote(path: string, line?: number, heading?: string, opts?: OpenOpts): void;
  /**
   * Opens the note a link points at, creating it when it doesn't exist (FR-LNK-02),
   * then goes to `heading` in it. An empty target with a heading means the open note.
   */
  followLink(target: string, heading?: string | null, opts?: OpenOpts): Promise<void>;
  /** Opens a non-note file with its default program (FR-ATT-05). */
  openAttachment(target: string, page?: number): Promise<void>;
  /** Opens a vault file (a note too) with the program Windows uses for its type. */
  openExternal(path: string): Promise<void>;
  /** Shows a PDF in the app at `page` (1-based). */
  openPdf(path: string, page?: number): void;
  closePdf(): void;
  /** Shows a canvas board in place of the editor. */
  openCanvas(path: string): void;
  closeCanvas(): void;
  /** Makes an empty canvas board in `dir` and opens it. */
  createCanvas(dir: string): Promise<void>;
  /** Adds an annotation of a PDF to its "<name> 주석.md" note, making the note if needed. */
  annotatePdf(pdfPath: string, page: number, quote: string, memo: string): Promise<boolean>;
  confirmRelocate(updateLinks: boolean | null): Promise<void>;
  noteSaved(): void;
  setSidebarTab(tab: SidebarTab): void;
  setModal(m: Modal): void;
  /** Opens the right panel and puts the cursor in the AI question box. */
  focusAi(): void;
  setEditorApi(e: EditorApi | null): void;
  /** Asks in an in-app dialog; resolves true when the user agrees. `focusCancel`: Enter means no. */
  ask(title: string, message: string, okLabel: string, opts?: { focusCancel?: boolean }): Promise<boolean>;
  /** The same dialog with two ways to go on; null when the user closes it. */
  askChoice(title: string, message: string, okLabel: string, altLabel: string): Promise<"ok" | "alt" | null>;
  setVersionView(v: { path: string; id: number | null } | null): void;
  /**
   * Opens a folder view as its own tab (or shows the one already open), in `mode` or the mode used last.
   * `replace` changes the mode of the view tab on screen instead of opening another. `null` closes the view tab on screen.
   */
  setTableView(folder: string | null, mode?: FolderMode, opts?: { replace?: boolean }): void;
  /** Closes one folder view tab. */
  /** Makes a folder's notes stand out in the graph on screen; does nothing without one. */
  focusGraph(folder: string): void;
  closeViewTab(tab: ViewTab): void;
  /** Sets (or with undefined removes) a frontmatter property, through the editor when the note is open. */
  setNoteProperty(path: string, key: string, value: Prop["value"] | undefined): Promise<void>;
  /**
   * Changes a note's text with `fn` (null = can't), through the editor when the note is open
   * there, else on disk. `failed` is the message shown when `fn` gives up.
   */
  editNote(path: string, fn: (text: string) => string | null, failed: string): Promise<boolean>;
  /** Opens a note in the right pane, beside the current note. */
  openSplit(path: string): void;
  /** False: the right pane's edits could not be saved and the user chose to keep it open. */
  closeSplit(): Promise<boolean>;
  setPanels(p: { leftOpen?: boolean; rightOpen?: boolean }): void;
  goBack(): void;
  /** Closes a tab (the one on screen by default). */
  closeTab(path?: string): void;
  closeOtherTabs(path?: string): void;
  stepTab(dir: 1 | -1): void;
  reopenClosedTab(): void;
  setReadMode(on: boolean): void;
  goForward(): void;
  saveConfig(c: VaultConfig): Promise<void>;
  applyPreset(): Promise<void>;
  openTodayJournal(): Promise<void>;
  /** Opens or creates the journal of a day (YYYY-MM-DD). */
  openJournalOn(date: string): Promise<void>;
  /** Collects the week or month around `date` into a review note and opens it (an existing one is just opened). */
  createReview(kind: ReviewKind, date?: Date): Promise<void>;
  /**
   * Copies files dropped from Windows Explorer into `dir` (never over an existing file:
   * a taken name gets a number). `folders` are dropped folders, which are not copied.
   */
  importFiles(dir: string, files: File[], folders?: string[]): Promise<void>;
  /** Backs the vault up to Git now (and syncs with its remote); `quiet` only reports problems. */
  backupNow(quiet?: boolean): Promise<boolean>;
  /** Saves a web page's article as a note in the Inbox and opens it (FR-ATT-03); false if it failed. */
  clipWebPage(url: string): Promise<boolean>;
  /** Folder new notes go to: the open note's folder, else the vault root. */
  currentDir(): string;
  /** Creates a note (optionally from a template); without a name it starts renaming it in the tree. */
  createFromTemplate(dir: string, template: string | null, name?: string): Promise<void>;
  /** Puts a template into the open note at the cursor ("템플릿 삽입"). */
  insertTemplate(template: string): Promise<void>;
  focusSearch(): void;
  /** Shows the search tab filtered by a tag (clicking #태그 in read mode). */
  searchTag(tag: string): void;
  editTitle(): void;
  setQuickOpen(open: boolean): void;
  setDocText(text: string | null): void;
  setEditText(fn: AppStore["editText"]): void;
  createNote(dir: string): Promise<void>;
  createFolder(parent: string, name: string): Promise<void>;
  /** PARA: a project folder with an overview note, which then opens. */
  createProject(name: string): Promise<void>;
  /** Starts naming a new project in the file tree. */
  startNewProject(): void;
  /** PARA: moves a finished or paused note/folder into the archive folder. */
  archive(path: string): Promise<void>;
  /** PARA: moves an archived note/folder back out, into a project, area or resource folder. */
  unarchive(path: string, to: ParaFolder): Promise<void>;
  rename(path: string, newName: string): Promise<void>;
  /** Colors a folder's name in the file tree, and what is inside it; `null` clears it. */
  setFolderColor(path: string, color: string | null): Promise<void>;
  move(path: string, newParent: string): Promise<void>;
  remove(path: string): Promise<void>;
  setEditing(e: Editing | null): void;
  /** Registers how the main editor (or, with `side`, the right pane's) saves; flushEditor saves both. */
  setFlushEditor(fn: Flush, side?: boolean, unsaved?: UnsavedHooks): void;
  toast(message: string, kind?: ToastKind, action?: Toast["action"]): void;
  dismissToast(id: number): void;
  /** While the pointer or the focus is on the notices, none of them goes away by itself. */
  holdToasts(on: boolean): void;
}

let toastSeq = 0;
let toastsHeld = false;
/** Notices whose time ran out while they were held. */
const toastsDue = new Set<number>();
const seenDriveConflicts = new Set<string>();
/** Largest file taken from a drop (as for attachments in the editor). */
const MAX_IMPORT_BYTES = 50 * 1024 * 1024;
let backingUp = false;
let remoteWarned = false;

function parentOf(p: string) {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}
function baseOf(p: string) {
  return p.slice(p.lastIndexOf("/") + 1);
}
let unlistenChanges: UnlistenFn | null = null;
// Folder switches (FR-VLT-07): only the latest counts, and opens run one at a time.
let switchSeq = 0;
let switchChain: Promise<unknown> = Promise.resolve();
let treeTimer: number | undefined;
// Reads of the tree and note list run side by side: an answer older than the one shown is dropped.
// Each is counted on its own, since either read can fail while the other answers.
let treeAsked = 0;
let treeShown = 0;
let notesShown = 0;
// The two editors' save functions: the main one and the split view's right pane.
let flushMain: Flush = async () => {};
let flushSide: Flush = async () => {};
const flushBoth: Flush = async (force) => {
  const saved = await Promise.all([flushMain(force), flushSide(force)]);
  return saved.every((s) => s !== false);
};
// Whether each editor has edits not yet on disk. An editor that doesn't tell (the canvas) counts as saved.
const noUnsaved: UnsavedHooks = { pending: () => false, discard: () => true };
let unsavedMain = noUnsaved;
let unsavedSide = noUnsaved;
/** True while an open editor holds text not on disk, asked right before the app ends. */
export function editorsUnsaved(): boolean {
  // Both are asked: asking takes in a sheet cell being written.
  return [unsavedMain, unsavedSide].map((u) => u.pending(true)).some(Boolean);
}
/** The save question being decided: one at a time, the next move waits for its answer. */
let deciding: Promise<boolean> | null = null;
function decide(run: () => Promise<boolean>): Promise<boolean> {
  if (deciding) return deciding.then(() => decide(run));
  const p: Promise<boolean> = run().finally(() => {
    if (deciding === p) deciding = null;
  });
  deciding = p;
  return p;
}

export const useApp = create<AppStore>((set, get) => {
  /** Tells about conflict copies the drive's app made since the last look. */
  const reportDriveConflicts = async () => {
    if (!get().vault?.drive) return;
    const found = await api.driveConflicts().catch(() => null);
    if (!found) return;
    const fresh = unseenConflicts(found, seenDriveConflicts);
    if (!fresh.length) return;
    const message =
      fresh.length === 1
        ? tx("드라이브가 만든 충돌본이 있습니다: {0}", fresh[0].copy)
        : tx("드라이브가 만든 충돌본이 {0}개 있습니다. 설정 > 백업에서 모두 볼 수 있습니다", fresh.length);
    get().toast(message, "info", { label: tx("열기"), run: () => get().openNote(fresh[0].copy) });
  };

  /** Asks whether to go on without saving; yes keeps the unsaved text aside first. */
  const askDiscard = async (which: UnsavedHooks[]) => {
    const go = await get().ask(
      tx("저장하지 못한 편집"),
      tx("저장하지 못한 편집이 있습니다. 저장하지 않고 진행할까요?\n\n진행하면 지금 글은 따로 보관했다가 그 노트를 다시 열 때 되살릴 수 있습니다."),
      tx("저장하지 않고 진행"),
      { focusCancel: true },
    );
    if (!go) return false;
    // Every editor's text must be kept aside before anything goes on (none may be skipped).
    if (!which.map((u) => u.discard()).every(Boolean)) {
      get().toast(tx("저장하지 못한 글을 따로 보관하지도 못해 진행하지 않았습니다. 디스크 공간을 확인한 뒤 다시 저장하세요"), "error");
      return false;
    }
    return true;
  };

  /**
   * Leaves what an editor shows (another note, a closed tab, a folder view). Right away when nothing is
   * unsaved, as before; else after the save, and when that fails only if the user says to go on.
   */
  const leave = (go: () => void, side = false): Promise<boolean> => {
    if (deciding) return deciding.then(() => leave(go, side));
    const which = side ? [unsavedSide] : [unsavedMain, unsavedSide];
    const flush = side ? flushSide : get().flushEditor;
    if (!which.some((u) => u.pending())) {
      void flush();
      go();
      return Promise.resolve(true);
    }
    return decide(() =>
      flush()
        .then((r) => r !== false, () => false)
        .then((saved) => saved || askDiscard(which))
        .then((ok) => {
          if (ok) go();
          return ok;
        }),
    );
  };

  /** Runs a backend call and reports failures as an error toast. */
  async function attempt<T>(fn: () => Promise<T>): Promise<T | undefined> {
    try {
      return await fn();
    } catch (e) {
      get().toast(errorMessage(e), "error");
      return undefined;
    }
  }

  async function doRename(path: string, newName: string, updateLinks: boolean) {
    const to = await attempt(() => api.renameEntry(path, newName, updateLinks));
    if (!to) return;
    await afterRelocate(path, to);
  }

  async function doMove(path: string, newParent: string, updateLinks: boolean) {
    const to = await attempt(() => api.moveEntry(path, newParent, updateLinks));
    if (!to || to === path) return;
    await afterRelocate(path, to);
    expandTo(to);
  }

  /** Moves or drops (`null`) folder colors whose folder moved or went away. */
  async function recolor(map: (path: string) => string | null) {
    const colors = get().config.folder_colors ?? {};
    const next: Record<string, string> = {};
    for (const [p, c] of Object.entries(colors)) {
      const to = map(p);
      if (to) next[to] = c;
    }
    if (JSON.stringify(next) !== JSON.stringify(colors)) await get().saveConfig({ ...get().config, folder_colors: next });
  }

  async function afterRelocate(from: string, to: string) {
    // Text kept aside for a note (or the notes of a folder) follows it.
    const root = get().vault?.root;
    const stuck = root ? moveDrafts(root, from, to).failed : [];
    if (stuck.length) {
      get().toast(tx("따로 보관한 글 {0}개를 새 위치로 옮기지 못해 옛 이름에 그대로 두었습니다. 다음 실행 때 다시 옮깁니다", stuck.length), "error");
    }
    // Set the new paths before the tree refresh so they aren't reported as deleted.
    if (get().tabs.length || get().openPath) applyTabs(remapTabs(tabState(), (p) => remapPath(p, from, to)));
    // Folders that were open stay open under their new path.
    set({ expanded: new Set([...get().expanded].map((p) => remapPath(p, from, to))) });
    const split = get().splitPath;
    if (split) set({ splitPath: remapPath(split, from, to) });
    const canvas = get().canvasView;
    if (canvas) set({ canvasView: remapPath(canvas, from, to) });
    await recolor((p) => remapPath(p, from, to));
    await get().refreshTree();
    get().noteSaved();
  }

  const tabState = (): Tabs => ({ tabs: get().tabs, active: get().openPath });

  /** Puts a tab state on screen; the shown tab's history drives the back/forward buttons. */
  function applyTabs(next: Tabs, extra: Partial<AppStore> = {}) {
    const cur = next.tabs.find((t) => t.path === next.active);
    // Showing another note closes the table view.
    const other = next.active !== get().openPath;
    const tableView = other ? null : get().tableView;
    const pdfView = other ? null : get().pdfView;
    const canvasView = other ? null : get().canvasView;
    set({ tabs: next.tabs, openPath: next.active, back: cur?.back ?? [], forward: cur?.forward ?? [], tableView, pdfView, canvasView, ...extra });
    if (next.active) expandTo(next.active);
    if (get().vault) void api.setWorkspace(next.active, next.tabs.map((t) => t.path)).catch(() => {});
  }

  /** Remembers tabs about to close, with their place and history, for Ctrl+Shift+T. */
  function rememberClosed(paths: string[]) {
    const { tabs } = get();
    const closed = tabs.flatMap((tab, at) => (paths.includes(tab.path) ? [{ tab, at }] : []));
    if (closed.length) set({ closedTabs: [...get().closedTabs.filter((c) => !paths.includes(c.tab.path)), ...closed].slice(-20) });
  }

  /**
   * Drops tabs of notes `keep` rejects; if the shown note goes, another tab (or none) shows.
   * `byUser`: the user deleted them here, rather than another program.
   */
  function dropMissing(keep: (path: string) => boolean, byUser = false): boolean {
    const split = get().splitPath;
    if (split && !keep(split)) {
      unsavedSide.gone?.(split, byUser);
      set({ splitPath: null });
    }
    const s = tabState();
    if (s.active && !keep(s.active)) unsavedMain.gone?.(s.active, byUser);
    if (s.tabs.every((t) => keep(t.path)) && (!s.active || keep(s.active))) return false;
    let next = dropTabs(s, keep);
    if (next.active && !keep(next.active)) next = { ...next, active: next.tabs[0]?.path ?? null };
    applyTabs(next);
    return !!s.active && !keep(s.active);
  }

  function expandTo(path: string) {
    const expanded = new Set(get().expanded);
    ancestors(path).forEach((p) => expanded.add(p));
    set({ expanded });
  }

  /** What the open folder has on screen, to bring back when it is shown again. */
  function snapshotNow(): VaultSnapshot {
    const s = get();
    return {
      tabs: s.tabs,
      openPath: s.openPath,
      closedTabs: s.closedTabs,
      splitPath: s.splitPath,
      expanded: [...s.expanded],
      tableView: s.tableView,
      viewTabs: s.viewTabs,
      folderMode: s.folderMode,
      pdfView: s.pdfView,
      canvasView: s.canvasView,
      ai: useAi.getState().snapshot(),
      tree: s.tree,
      notes: s.notes,
    };
  }

  /** Puts a snapshot back on screen, leaving out notes that went away meanwhile. */
  function restoreSnapshot(snap: VaultSnapshot) {
    const exists = (p: string | null) => !!p && !!findNode(get().tree, p);
    const tabs = snap.tabs.filter((t) => exists(t.path));
    const active = snap.openPath && tabs.some((t) => t.path === snap.openPath) ? snap.openPath : (tabs[0]?.path ?? null);
    set({ closedTabs: snap.closedTabs, expanded: new Set(snap.expanded), splitPath: exists(snap.splitPath) ? snap.splitPath : null });
    applyTabs({ tabs, active });
    const folderOk = (p: string) => p === "" || exists(p);
    set({
      viewTabs: (snap.viewTabs ?? []).filter((v) => folderOk(v.folder)),
      folderMode: snap.folderMode ?? get().folderMode,
      tableView: snap.tableView !== null && folderOk(snap.tableView) ? snap.tableView : null,
      pdfView: snap.pdfView && exists(snap.pdfView.path) ? snap.pdfView : null,
      canvasView: exists(snap.canvasView) ? snap.canvasView : null,
    });
  }

  /** Nothing open, front and back: the start screen shows. */
  function showStart() {
    unlistenChanges?.();
    unlistenChanges = null;
    set({ vault: null, tempVault: null, trust: NO_TRUST, tree: [], openPath: null, editing: null, tabs: [], back: [], forward: [], splitPath: null, tableView: null, viewTabs: [], pdfView: null, canvasView: null });
  }

  return {
    vault: null,
    rail: [],
    tempVault: null,
    switching: null,
    switchLocked: false,
    exitLocked: false,
    adding: false,
    tree: [],
    notes: [],
    pendingRelocate: null,
    jumpLine: null,
    jumpHeading: null,
    jumpSeq: 0,
    readMode: false,
    savedSeq: 0,
    sidebarTab: "files",
    editorApi: null,
    confirm: null,
    config: DEFAULT_CONFIG,
    trust: NO_TRUST,
    setTrust(trust) {
      set({ trust });
    },
    modal: null,
    versionView: null,
    tableView: null,
    pdfView: null,
    canvasView: null,
    folderMode: "table",
    viewTabs: [],
    graphFocus: null,
    splitPath: null,
    leftOpen: true,
    rightOpen: true,
    back: [],
    forward: [],
    tabs: [],
    closedTabs: [],
    searchFocusSeq: 0,
    searchSeed: null,
    titleEditSeq: 0,
    quickOpen: false,
    recent: [],
    docText: null,
    editText: () => false,
    expanded: new Set(),
    openPath: null,
    editing: null,
    toasts: [],
    externalSeq: 0,
    externalPaths: [],
    flushEditor: flushBoth,

    async loadRail() {
      const r = await api.railList().catch(() => null);
      if (r) set({ rail: r.entries });
      return r;
    },

    async openVault(path, opts) {
      // Listen before opening: indexing starts with the open and, in a small vault,
      // is done before anything after the open could start listening.
      unlistenChanges?.();
      const changes = await listen<VaultChanged>("vault-changed", ({ payload }) => {
        if (payload.external.length) {
          set({ externalSeq: get().externalSeq + 1, externalPaths: payload.external });
        }
        // Coalesce bursts (e.g. a sync tool writing many files) into one tree refresh.
        window.clearTimeout(treeTimer);
        treeTimer = window.setTimeout(() => {
          void get().refreshTree();
          void reportDriveConflicts();
        }, 150);
      });
      // Indexing runs in the background after opening: reload the note list (link
      // completion, idea board, folder views) once it is done. It is told once per folder: told
      // before this folder is on screen, the list read below may be from before it, so that is
      // noted and the list read once more then. (The signal doesn't name its folder. One of the
      // previous folder only costs an extra read; later signals still count.)
      let shown = false;
      let toldEarly = false;
      const indexed = await listen("index-ready", () => {
        if (!shown) toldEarly = true;
        if (get().vault) void get().refreshTree();
      });
      unlistenChanges = () => {
        changes();
        indexed();
      };

      const info = await attempt(() => api.openVault(path));
      if (!info) return false;
      const temporary = !!opts?.temporary;
      // What this folder had on screen earlier in this run, if it was shown before (FR-VLT-07).
      const snap = takeSnapshot(info.root);
      // Everything the folder shows is read first and put on screen in one go: the screen used to
      // go empty ("열린 노트가 없습니다") for as long as these reads took, one after the other.
      // A folder shown before comes back with the tree it had, and the tree is read again after.
      const [railed, config, trust, listed, noteList, ws] = await Promise.all([
        temporary ? null : api.railAdd(info.root, info.name).catch(() => null),
        api.getConfig().catch(() => DEFAULT_CONFIG),
        api.deviceTrust().catch(() => NO_TRUST),
        snap?.tree ? null : attempt(() => api.listTree()),
        snap?.tree ? null : api.listNotes().catch(() => null),
        snap ? null : api.getWorkspace().catch(() => null),
      ]);
      set({
        vault: info,
        tempVault: temporary ? info.root : null,
        trust,
        config,
        tree: snap?.tree ?? listed ?? [],
        notes: snap?.notes ?? noteList ?? [],
        expanded: new Set(),
        openPath: null,
        editing: null,
        back: [],
        forward: [],
        tabs: [],
        closedTabs: [],
        tableView: null,
        pdfView: null,
        canvasView: null,
        splitPath: null,
        sidebarTab: get().sidebarTab === "ideas" && !config.preset_enabled ? "files" : get().sidebarTab,
      });
      shown = true;
      if (railed) set({ rail: railed.entries });
      useAi.getState().restore(snap?.ai);
      if (!temporary) await api.railSetActive(info.root).catch(() => {});
      if (info.store_warning) {
        get().toast(tx("이전 히스토리를 드라이브 밖으로 옮기지 못했습니다. 원본은 .app 폴더에 그대로 있고, 다음에 열 때 다시 시도합니다: {0}", info.store_warning), "error");
      }
      seenDriveConflicts.clear();
      void reportDriveConflicts();
      applyTheme(config.theme);

      if (snap) {
        restoreSnapshot(snap);
        if (snap.tree) void get().refreshTree();
      } else {
        // Reopen the tabs and the note that were open last time (FR-VLT-02).
        const exists = (p: string) => !!findNode(get().tree, p);
        const saved = (ws?.tabs ?? []).filter(exists);
        if (saved.length) set({ tabs: saved.map((path) => ({ path, back: [], forward: [] })) });
        const last = ws?.open_path && exists(ws.open_path) ? ws.open_path : saved[0];
        if (last) get().openNote(last);
      }
      if (toldEarly && !snap?.tree) void get().refreshTree(); // with a kept tree it was just read again

      // The history policy (FR-HIS-08) is applied each time the vault opens.
      if (config.history_thin_days || config.history_delete_days) void api.pruneHistory(false).catch(() => {});
      return true;
    },

    async switchVault(path, opts) {
      const cur = get().vault;
      if (cur && samePath(cur.root, path)) {
        // Back to the folder shown: a switch still being checked is called off.
        ++switchSeq;
        set({ switching: null });
        return true;
      }
      const mine = ++switchSeq;
      set({ switching: path });
      const there = await api.folderExists(path).catch(() => false);
      if (mine !== switchSeq) return false;
      if (!there) {
        set({ switching: null });
        get().toast(tx("노트 폴더를 찾을 수 없습니다: {0}", path), "error");
        return false;
      }
      const run = switchChain.then(async () => {
        if (mine !== switchSeq) return false;
        const ai = useAi.getState();
        if (ai.edits?.applying) {
          if (mine === switchSeq) set({ switching: null });
          get().toast(tx("AI 제안을 적용하는 중입니다. 끝난 뒤에 노트 폴더를 바꾸세요"), "error");
          return false;
        }
        // A PDF export or print is reading this folder's notes (FR-EXP-01·02).
        const held = vaultHoldReason();
        if (held) {
          if (mine === switchSeq) set({ switching: null });
          get().toast(held, "error");
          return false;
        }
        const prev = get().vault;
        const prevTemp = !!prev && !!get().tempVault && samePath(get().tempVault!, prev.root);
        // Dialogs about the shown folder's notes close; typing stops until the switch is over.
        set({ switchLocked: true, versionView: null, modal: null, quickOpen: false });
        try {
          if (!(await get().flushOrAsk())) return false;
          await canvasSavesSettled(); // a closed board's save may still be on its way (FR-VLT-07)
          ai.stop();
          if (ai.preview?.streaming) ai.closePreview();
          // Kept even for a temporary folder until the open succeeds: a failed open stays on it.
          if (prev) keepSnapshot(prev.root, snapshotNow());
          const ok = await get().openVault(path, opts);
          if (prev) {
            const kept = takeSnapshot(prev.root);
            if (!ok) {
              // The backend opens another folder beside the shown one, which stays open when that
              // fails: the screen is still as it was, only the AI panel was put aside.
              useAi.getState().restore(kept?.ai);
            } else if (kept && !prevTemp) {
              keepSnapshot(prev.root, kept);
            }
          }
          return ok;
        } finally {
          set({ switchLocked: false });
          if (mine === switchSeq) set({ switching: null });
        }
      });
      switchChain = run.catch(() => {});
      return run;
    },

    async closeRailVault(path) {
      const cur = get().vault;
      const target = path ?? cur?.root;
      if (!target) return;
      const shown = !!cur && samePath(cur.root, target);
      const held = shown ? vaultHoldReason() : null;
      if (held) return get().toast(held, "error");
      // From here until the close is over a PDF export or print does not start (FR-EXP-01·02):
      // checked and marked with no wait between, so the two are never under way together.
      const release = shown ? markVaultClosing() : null;
      try {
        // Closing the shown folder: settle its unsaved edits before the rail changes, so cancelling
        // leaves everything as it was, and a later failed open is not taken for a cancel.
        if (shown && !(await get().flushOrAsk())) return;
        const temp = get().tempVault;
        if (temp && samePath(temp, target)) {
          // Back to the rail: the folder shown there last, else its first one, else the start screen.
          const r = await get().loadRail();
          const order = [...new Set([r?.active, ...(r?.entries ?? []).map((e) => e.path)].filter((p): p is string => !!p))];
          for (const p of order) if (await get().switchVault(p)) return;
          await get().closeVault();
          return;
        }
        const before = get().rail.map((e) => e.path);
        const r = await attempt(() => api.railRemove(target));
        if (r) set({ rail: r.entries });
        dropSnapshot(target);
        if (!shown) return;
        for (const p of nextAfterClose(before, target)) {
          if (await get().switchVault(p)) {
            dropSnapshot(target);
            return;
          }
        }
        dropSnapshot(target);
        await get().closeVault();
      } finally {
        release?.();
      }
    },

    async pinTempVault() {
      const v = get().vault;
      if (!v || !get().tempVault || !samePath(get().tempVault!, v.root)) return;
      const r = await attempt(() => api.railAdd(v.root, v.name));
      if (!r) return;
      set({ rail: r.entries, tempVault: null });
      await api.railSetActive(v.root).catch(() => {});
    },

    async moveRail(path, delta) {
      const r = await attempt(() => api.railMove(path, delta));
      if (r) set({ rail: r.entries });
    },

    setAdding(on) {
      set({ adding: on });
    },

    async openFileFromOs(path) {
      const found = await attempt(() => api.locateNoteFile(path));
      if (found === undefined) return;
      if (!found) return get().toast(tx("파일을 찾을 수 없습니다: {0}", path), "error");
      const here = (root?: string) => root?.toLowerCase() === found.root.toLowerCase();
      if (!here(get().vault?.root)) {
        const ok =
          found.in_vault ||
          (await get().ask(
            tx("이 폴더를 노트 폴더로 열까요?"),
            tx("{0}\n\n이 폴더를 열면 안에 앱 데이터를 담는 .app 폴더가 생깁니다. 노트 파일은 바뀌지 않습니다.", found.root),
            tx("열기"),
          ));
        if (!ok) return;
        // A folder not on the rail opens only for now ("잠깐 연 폴더"): it isn't saved there.
        let rail = await get().loadRail();
        if (!rail) {
          // First run after the update, started from Explorer: the folder used last goes on the
          // rail now, before opening this one makes it the latest in the recent list.
          const last = (await api.recentVaults().catch(() => []))[0];
          if (last && !samePath(last.path, found.root)) {
            rail = await api.railAdd(last.path, last.name).catch(() => null);
            await api.railSetActive(last.path).catch(() => {});
            if (rail) set({ rail: rail.entries });
          }
        }
        const onRail = get().rail.some((e) => samePath(e.path, found.root));
        // With no rail and no folder before it, this one starts the rail.
        if (!(await get().switchVault(found.root, { temporary: !onRail && !!rail }))) return;
        if (!here(get().vault?.root)) return;
      }
      get().openNote(found.rel);
    },

    async closeVault() {
      const held = vaultHoldReason();
      if (held) return get().toast(held, "error");
      // No PDF export or print starts while this waits on the save question (FR-EXP-01·02).
      const release = markVaultClosing();
      try {
        if (!(await get().flushOrAsk())) return;
        unlistenChanges?.();
        unlistenChanges = null;
        await attempt(() => api.closeVault());
        showStart();
      } finally {
        release();
      }
    },

    async refreshTree() {
      const root = get().vault?.root;
      const mine = ++treeAsked;
      const [tree, notes] = await Promise.all([attempt(() => api.listTree()), api.listNotes().catch(() => null)]);
      // The folder was switched while this was read: the answer is the previous folder's.
      if (get().vault?.root !== root) return;
      if (notes && mine > notesShown) {
        notesShown = mine;
        set({ notes });
      }
      if (!tree || mine < treeShown) return;
      treeShown = mine;
      set({ tree });
      const canvas = get().canvasView;
      if (canvas && !findNode(tree, canvas)) set({ canvasView: null });
      // A folder view whose folder went away closes.
      const gone = get().viewTabs.filter((v) => v.folder !== "" && !findNode(tree, v.folder));
      gone.forEach((v) => get().closeViewTab(v));
      if (dropMissing((p) => !!findNode(tree, p))) get().toast(tx("열려 있던 노트가 다른 프로그램에서 삭제되거나 이동되었습니다"));
    },

    toggleFolder(path, open) {
      const expanded = new Set(get().expanded);
      const next = open ?? !expanded.has(path);
      if (next) expanded.add(path);
      else expanded.delete(path);
      set({ expanded });
    },

    openNote(path, line, heading, opts) {
      void leave(() =>
        applyTabs(openTab(tabState(), path, !!opts?.newTab), {
          tableView: null,
          pdfView: null,
          canvasView: null,
          jumpLine: line ?? null,
          jumpHeading: heading ?? null,
          jumpSeq: line ? get().jumpSeq + 1 : get().jumpSeq,
          recent: [path, ...get().recent.filter((p) => p !== path)].slice(0, 30),
        }),
      );
    },

    setReadMode(readMode) {
      set({ readMode });
    },

    async createNote(dir) {
      // A blank note: starts with the default properties (type·date·status).
      const path = await attempt(() => api.createFromTemplate(dir, null, null));
      if (!path) return;
      set({ readMode: false }); // a new note is for writing
      await get().refreshTree();
      get().openNote(path);
      // Name it inline in the file tree, so make sure the tree is showing.
      set({ editing: { mode: "rename", path }, sidebarTab: "files", leftOpen: true });
    },

    async createFolder(parent, name) {
      const path = await attempt(() => api.createFolder(parent, name));
      if (!path) return;
      await get().refreshTree();
      expandTo(path + "/");
    },

    async createProject(name) {
      const path = await attempt(() => api.createProject(name));
      if (!path) return;
      await get().refreshTree();
      get().openNote(path);
    },

    startNewProject() {
      const parent = get().config.project_folder;
      get().toggleFolder(parent, true);
      set({ editing: { mode: "new-folder", parent, project: true }, sidebarTab: "files", leftOpen: true });
    },

    async archive(path) {
      await get().move(path, get().config.archive_folder);
    },

    async unarchive(path, to) {
      await get().move(path, get().config[to]);
    },

    openPdf(path, page = 1) {
      void leave(() => set({ pdfView: { path, page, seq: (get().pdfView?.seq ?? 0) + 1 }, tableView: null, canvasView: null }));
    },

    closePdf() {
      set({ pdfView: null });
    },

    async openExternal(path) {
      try {
        // A link's words are the note writer's, so "회의록 보기" may be 회의록.bat.
        if (
          !opensWithoutAsking(path) &&
          !(await get().ask(
            tx("이 파일을 열까요?"),
            tx("{0}\n\n이 형식의 파일은 프로그램이 실행될 수 있습니다. 만든 사람을 믿을 수 있을 때만 여세요.", path),
            tx("열기"),
          ))
        ) {
          return;
        }
        // Unsaved edits of an open note go to disk before another program reads it.
        if (path === get().openPath || path === get().splitPath) await get().flushEditor();
        await openWithOs(await api.attachmentPath(path));
      } catch (e) {
        get().toast(tx("파일을 열지 못했습니다: {0}", errorMessage(e)), "error");
      }
    },

    openCanvas(path) {
      void leave(() => set({ canvasView: path, pdfView: null, tableView: null }));
    },

    closeCanvas() {
      set({ canvasView: null });
    },

    async createCanvas(dir) {
      const path = await attempt(() => api.createCanvas(dir));
      if (!path) return;
      await get().refreshTree();
      expandTo(path);
      get().openCanvas(path);
      // Name it inline in the file tree, like a new note.
      set({ editing: { mode: "rename", path }, sidebarTab: "files", leftOpen: true });
    },

    async annotatePdf(pdfPath, page, quote, memo) {
      const path = annotationPath(pdfPath);
      const entry = annotationEntry(pdfPath, page, quote, memo);
      if (findNode(get().tree, path)) {
        return get().editNote(path, (t) => t.replace(/\s*$/, "\n") + entry, tx("주석을 넣지 못했습니다"));
      }
      const slash = path.lastIndexOf("/");
      const created = await attempt(() =>
        api.createNote(slash < 0 ? "" : path.slice(0, slash), path.slice(slash + 1), annotationNote(pdfPath, day(Date.now())) + entry),
      );
      if (!created) return false;
      await get().refreshTree();
      get().noteSaved();
      return true;
    },

    async openAttachment(target, page) {
      const rel = await api.resolveAttachment(target, get().openPath ?? "").catch(() => null);
      const folder = get().config.attachment_folder;
      if (!rel) {
        get().toast(tx("첨부 파일을 찾을 수 없음: {0}", target), "error", {
          label: tx("폴더 열기"),
          run: () => {
            const root = get().vault?.root;
            if (root) void revealItemInDir(`${root}\\${folder.replace(/\//g, "\\")}`).catch(() => {});
          },
        });
        return;
      }
      if (/\.pdf$/i.test(rel)) return get().openPdf(rel, page);
      if (/\.canvas$/i.test(rel)) return get().openCanvas(rel);
      return get().openExternal(rel);
    },

    async followLink(target, heading, opts) {
      // [[견적서.xlsx]] and other non-note files open in their own program.
      // [[문서.pdf#page=3]] opens the PDF at that page.
      // Another name (aliases) that looks like a file, `[[Node.js]]`, is the note's link (FR-LNK-09).
      if (looksLikeFile(target) && !isAlias(get().notes, target)) {
        const page = /^page=(\d+)$/i.exec(heading ?? "");
        return get().openAttachment(target, page ? Number(page[1]) : undefined);
      }
      const found = target ? await attempt(() => api.resolveLink(target)) : get().openPath;
      if (found === undefined) return;
      if (found && heading) {
        // Read the saved text, so flush the editor first when the heading is in the open note.
        if (found === get().openPath) await get().flushEditor();
        const text = await attempt(() => api.readNote(found));
        // [[노트#^id]] points at a block, [[노트#제목]] at a heading.
        const block = heading.startsWith("^");
        const line = text === undefined ? null : block ? findBlockLine(text, heading) : findHeadingLine(text, heading);
        if (line === null) get().toast((block ? tx("'{0}' 블록을 찾지 못해 노트 처음을 엽니다", heading) : tx("'{0}' 제목을 찾지 못해 노트 처음을 엽니다", heading)));
        return get().openNote(found, line ?? undefined, line === null ? undefined : heading, opts);
      }
      if (found) return get().openNote(found, undefined, undefined, opts);
      if (!target) return;
      // [[폴더/이름]] creates 폴더/이름.md; a bare [[이름]] creates it at the vault root.
      const clean = target.replace(/\.md$/i, "");
      const slash = clean.lastIndexOf("/");
      const dir = slash < 0 ? "" : clean.slice(0, slash);
      const name = slash < 0 ? clean : clean.slice(slash + 1);
      if (dir && !findNode(get().tree, dir)) {
        await attempt(() => api.createFolder(parentOf(dir), baseOf(dir)));
      }
      const created = await attempt(() => api.createFromTemplate(dir, name, null));
      if (!created) return;
      await get().refreshTree();
      get().openNote(created, undefined, undefined, opts);
    },

    async confirmRelocate(updateLinks) {
      const p = get().pendingRelocate;
      set({ pendingRelocate: null });
      if (!p || updateLinks === null) return;
      if (p.kind === "rename") await doRename(p.path, p.arg, updateLinks);
      else await doMove(p.path, p.arg, updateLinks);
    },

    noteSaved() {
      set({ savedSeq: get().savedSeq + 1 });
    },

    setSidebarTab(sidebarTab) {
      set({ sidebarTab });
    },

    setModal(modal) {
      set({ modal });
    },

    focusAi() {
      set({ rightOpen: true });
      useRightPanel.getState().reveal("ai");
      // After the panel renders.
      setTimeout(() => document.querySelector<HTMLTextAreaElement>(".ai-input textarea")?.focus(), 0);
    },

    setEditorApi(editorApi) {
      set({ editorApi });
    },

    ask(title, message, okLabel, opts) {
      // One question on screen: the one it pushes aside is answered no, never left waiting.
      get().confirm?.resolve(false);
      return new Promise((resolve) => set({ confirm: { title, message, okLabel, focusCancel: opts?.focusCancel, resolve } }));
    },

    askChoice(title, message, okLabel, altLabel) {
      get().confirm?.resolve(false); // as in ask
      return new Promise((resolve) =>
        set({
          confirm: { title, message, okLabel, alt: { label: altLabel, choose: () => resolve("alt") }, resolve: (ok) => resolve(ok ? "ok" : null) },
        }),
      );
    },

    setVersionView(versionView) {
      set({ versionView });
    },

    openSplit(path) {
      void leave(() => set({ splitPath: path }), true);
    },

    closeSplit() {
      return leave(() => set({ splitPath: null }), true);
    },

    setTableView(tableView, mode, opts) {
      const { viewTabs, folderMode } = get();
      if (tableView === null) {
        const cur = get().tableView;
        set({ tableView: null, viewTabs: cur === null ? viewTabs : viewTabs.filter((v) => !sameView(v, { folder: cur, mode: folderMode })) });
        return;
      }
      void leave(() => {
        const { viewTabs, folderMode } = get();
        const next: ViewTab = { folder: tableView, mode: mode ?? folderMode };
        const cur = get().tableView;
        let tabs = opts?.replace && cur !== null ? viewTabs.filter((v) => !sameView(v, { folder: cur, mode: folderMode })) : viewTabs;
        if (!tabs.some((v) => sameView(v, next))) tabs = [...tabs, next];
        set({ tableView, folderMode: next.mode, viewTabs: tabs, pdfView: null, canvasView: null });
      });
    },

    focusGraph(folder) {
      if (get().tableView !== null && get().folderMode === "graph") set({ graphFocus: { folder } });
    },

    closeViewTab(tab) {
      const { viewTabs, tableView, folderMode } = get();
      const showing = tableView !== null && sameView(tab, { folder: tableView, mode: folderMode });
      set({ viewTabs: viewTabs.filter((v) => !sameView(v, tab)), ...(showing ? { tableView: null } : {}) });
    },

    async setNoteProperty(path, key, value) {
      await get().editNote(path, (t) => setProperty(t, key, value), tx("속성 YAML에 오류가 있어 속성을 바꾸지 못했습니다"));
    },

    async editNote(path, fn, failed) {
      const root = get().vault?.root ?? "";
      const refuse = () => {
        get().toast(failed, "error");
        return false;
      };
      /**
       * Puts the change into the editors showing the note (both panes), not on disk: an editor writes
       * its own text at its next save, over anything put in the file behind its back. All or none.
       * Worked out and put in without waiting in between, so nothing typed can fall out. True also
       * when the save after it fails: the editor holds the change, says so and tries again.
       */
      const inEditors = async (editors: LiveEditor[]) => {
        // What was typed goes first, as a version of its own; this also takes in a sheet cell being written.
        for (const e of editors) void e.save(false);
        const plans = editors.map((e) => {
          const before = e.text();
          return { e, before, next: before === null ? null : fn(before) };
        });
        if (plans.some((p) => p.next === null)) return refuse();
        for (const { e, before, next } of plans) {
          // An editor that takes no changes now (switchGuard) still holds the text from before.
          if (!e.replace(before!, next!) || (next !== before && e.text() === before)) return refuse();
        }
        for (const e of editors) await e.save(true);
        return true;
      };
      try {
        let before: string;
        let next: string | null;
        for (;;) {
          const editors = liveEditors(root, path);
          if (editors.length) return await inEditors(editors);
          const opening = openingEditors(root, path);
          if (opening.length) await Promise.all(opening);
          else if (closingSaves()) await closingSavesSettled(); // a closed editor's last text may still be on its way
          else {
            before = await api.readNote(path);
            // Opened, or being opened, while it was read: through that editor instead.
            if (!liveEditors(root, path).length && !openingEditors(root, path).length) break;
          }
        }
        // The same path in another folder is another note (FR-VLT-07).
        if ((get().vault?.root ?? "") !== root) throw new Error(tx("노트 폴더가 바뀌었습니다"));
        next = fn(before);
        if (next === null) return refuse();
        const out = await api.writeNote(path, next, true);
        if (out.conflict) get().toast(tx("다른 프로그램이 동시에 고쳐서 \"{0}\"로 따로 저장했습니다", out.conflict), "error");
        get().noteSaved();
        if (out.conflict || next === before) return true;
        // An editor opened during the write may have read the text from before it: the change goes in there too.
        await Promise.all(openingEditors(root, path));
        const stale = liveEditors(root, path).filter((e) => e.opened === before && e.text() !== next);
        return stale.length ? await inEditors(stale) : true;
      } catch (e) {
        get().toast(tx("노트를 고치지 못했습니다: {0}", errorMessage(e)), "error");
        return false;
      }
    },

    setPanels(p) {
      set(p);
    },

    goBack() {
      // A PDF or canvas shown over the note: back is the note.
      if (get().pdfView || get().canvasView) return set({ pdfView: null, canvasView: null });
      if (!goHistory(tabState(), -1, (p) => !!findNode(get().tree, p))) return;
      void leave(() => {
        const next = goHistory(tabState(), -1, (p) => !!findNode(get().tree, p));
        if (next) applyTabs(next, { jumpLine: null });
      });
    },

    closeTab(path = get().openPath ?? undefined) {
      if (!path || !get().tabs.some((t) => t.path === path)) return;
      const close = () => {
        if (!get().tabs.some((t) => t.path === path)) return;
        rememberClosed([path]);
        applyTabs(closeTab(tabState(), path), { jumpLine: null });
      };
      if (path === get().openPath) void leave(close);
      else close();
    },

    closeOtherTabs(path = get().openPath ?? undefined) {
      if (!path) return;
      const close = () => {
        rememberClosed(get().tabs.map((t) => t.path).filter((p) => p !== path));
        applyTabs(closeOtherTabs(tabState(), path), { jumpLine: null });
      };
      if (path !== get().openPath) void leave(close);
      else close();
    },

    stepTab(dir) {
      if (stepTab(tabState(), dir).active === get().openPath) return;
      void leave(() => applyTabs(stepTab(tabState(), dir), { jumpLine: null }));
    },

    reopenClosedTab() {
      const { closedTabs, tabs, tree } = get();
      const open = new Set(tabs.map((t) => t.path));
      const closed = [...closedTabs].reverse().find((c) => !open.has(c.tab.path) && findNode(tree, c.tab.path));
      if (!closed) return set({ closedTabs: [] });
      void leave(() => {
        set({ closedTabs: get().closedTabs.filter((c) => c !== closed) });
        applyTabs(reopenTab(tabState(), closed), { jumpLine: null });
      });
    },

    goForward() {
      if (!goHistory(tabState(), 1, (p) => !!findNode(get().tree, p))) return;
      void leave(() => {
        const next = goHistory(tabState(), 1, (p) => !!findNode(get().tree, p));
        if (next) applyTabs(next, { jumpLine: null });
      });
    },

    async saveConfig(config) {
      const ok = await attempt(() => api.setConfig(config).then(() => true));
      if (!ok) return;
      set({ config });
      applyTheme(config.theme);
    },

    async applyPreset() {
      const c = get().config;
      // PARA (Projects·Areas·Resources·Archives), the app's folders inside them, then the rest.
      const folders = [
        tx("{0}  — 정리 전 메모", c.inbox_folder),
        tx("{0}  — 프로젝트: 끝과 목표가 있는 일", c.project_folder),
        tx("{0}  — 영역: 계속 맡아 챙기는 일", c.area_folder),
        tx("{0}  — 자료: 관심 주제·참고 자료", c.resource_folder),
        `   ${c.idea_folder}`,
        `   ${c.research_folder}`,
        tx("{0}  — 보관: 끝났거나 쉬는 것", c.archive_folder),
        c.template_folder,
        c.attachment_folder,
      ];
      const ok = await get().ask(
        tx("기본 구조 만들기 (PARA)"),
        tx("노트 폴더에 PARA 방식의 폴더와 템플릿 5개(프로젝트·업무일지·회의록·아이디어·자료)를 만들고, 폴더마다 무엇을 넣는지 적은 '_안내' 노트를 넣습니다.\n\n{0}\n\n이미 있는 폴더와 노트는 바꾸지 않습니다.", folders.join("\n")),
        tx("켜기"),
      );
      if (!ok) return;
      const r = await attempt(() => api.applyPreset());
      if (!r) return;
      const config = await api.getConfig().catch(() => get().config);
      set({ config });
      await get().refreshTree();
      const made = r.created_folders.length + r.created_templates.length + r.created_guides.length;
      get().toast(
        made
          ? tx("기본 구조를 만들었습니다 · 폴더 {0}개, 템플릿 {1}개, 안내 노트 {2}개", r.created_folders.length, r.created_templates.length, r.created_guides.length)
          : tx("기본 구조를 켰습니다 · 이미 있는 폴더와 템플릿은 그대로 두었습니다"),
      );
    },

    async openTodayJournal() {
      // The journal lives in the preset's folders; offer to set them up first.
      if (!get().config.preset_enabled) {
        await get().applyPreset();
        if (!get().config.preset_enabled) return;
      }
      const path = await attempt(() => api.openTodayJournal());
      if (!path) return;
      await get().refreshTree();
      get().openNote(path);
    },

    async createReview(kind, date = new Date()) {
      const config = get().config;
      const p = period(kind, date);
      const folder = reviewFolder(config);
      const name = reviewName(kind, p);
      const path = `${folder}/${name}.md`;
      if (get().notes.some((n) => n.path.toLowerCase() === path.toLowerCase())) {
        get().openNote(path);
        get().toast(tx("이미 만든 회고를 엽니다 · 다시 만들려면 이 노트를 지우고 실행하세요"));
        return;
      }
      const table = await attempt(() => api.folderTable(""));
      if (!table) return;
      const content = buildReview(kind, p, table.rows, config, day(Date.now()));
      const created = await attempt(() => api.createNote(folder, name, content));
      if (!created) return;
      await get().refreshTree();
      get().openNote(created);
    },

    async importFiles(dir, files, folders = []) {
      const saved: string[] = [];
      for (const f of files) {
        if (f.size > MAX_IMPORT_BYTES) {
          get().toast(tx("\"{0}\"은(는) 50MB가 넘어 넣지 않았습니다", f.name), "error");
          continue;
        }
        try {
          saved.push(await api.saveAttachment(f.name, new Uint8Array(await f.arrayBuffer()), dir));
        } catch (e) {
          get().toast(tx("\"{0}\"을(를) 넣지 못했습니다: {1}", f.name, errorMessage(e)), "error");
        }
      }
      if (folders.length) get().toast(tx("폴더는 넣을 수 없습니다: {0} · 폴더 안의 파일을 골라 끌어다 놓으세요", folders.join(", ")), "error");
      if (!saved.length) return;
      await get().refreshTree();
      if (dir) expandTo(dir + "/");
      const where = dir || tx("노트 폴더 맨 위");
      get().toast(
        saved.length === 1 ? tx("\"{0}\"을(를) {1}에 넣었습니다", saved[0].split("/").pop(), where) : tx("파일 {0}개를 {1}에 넣었습니다", saved.length, where),
      );
    },

    async backupNow(quiet = false) {
      if (backingUp) {
        // It may be one of the folder open before: that one goes on to its end.
        if (!quiet) get().toast(tx("앞서 시작한 백업이 아직 끝나지 않았습니다"), "error");
        return false;
      }
      backingUp = true;
      try {
        // An edit that did not reach the disk would be missing from the backup: none is made, and the
        // next one tries the save again. Also the last saves of editors and boards just closed.
        const failures = canvasSaveFailures();
        const [saved, closed] = await Promise.all([get().flushEditor(), closingSavesSettled()]);
        await canvasSavesSettled();
        if (saved === false || !closed || boardsFailed() || canvasSaveFailures() !== failures) {
          throw new Error(tx("저장하지 못한 편집이 있습니다. 저장된 뒤 다시 백업하세요"));
        }
        const r = await api.backupNow(tx("Notevine 백업 {0}", new Date().toLocaleString(dateLocale())));
        if (r.pulled) await get().refreshTree();
        if (!quiet || r.pulled) {
          const parts = [
            r.committed ? tx("노트 {0}개 변경을 저장", r.files) : tx("바뀐 노트 없음"),
            ...(r.pulled ? [tx("다른 PC의 변경을 받음")] : []),
            ...(r.pushed ? [tx("원격 저장소로 보냄")] : []),
          ];
          get().toast(tx("백업했습니다 · {0}", parts.join(" · ")));
        }
        // Not quiet-able: the user thinks the notes are on the remote when they aren't.
        // A manual backup always says so; automatic ones only once per run.
        if (r.remote_missing && (!quiet || !remoteWarned)) {
          remoteWarned = true;
          get().toast(tx("원격 저장소 주소가 없어 이 PC에만 저장했습니다. 설정 > 백업에서 주소를 넣어 주세요"), "error");
        }
        // Not quiet-able either: the user has to compare the two versions and merge them.
        const copies = r.conflict_copies ?? [];
        if (copies.length) {
          get().toast(
            copies.length === 1
              ? tx("다른 PC와 같은 곳을 고친 노트가 있어 다른 PC의 내용을 따로 두었습니다: {0}. 확인해 합친 뒤 지우세요", copies[0])
              : tx("다른 PC와 같은 곳을 고친 노트가 {0}개 있어 다른 PC의 내용을 따로 두었습니다: {1}. 확인해 합친 뒤 지우세요", copies.length, copies.join(", ")),
            "error",
          );
        }
        return true;
      } catch (e) {
        get().toast(tx("백업하지 못했습니다: {0}", errorMessage(e)), "error");
        return false;
      } finally {
        backingUp = false;
        // The top bar's 백업 button reads the status again.
        window.dispatchEvent(new Event(BACKUP_CHANGED_EVENT));
      }
    },

    async clipWebPage(url) {
      const config = get().config;
      // Loaded here: its article extractor and HTML converter are only needed for clipping.
      const { clipFetched, clipFileName, clipNote, saveClipImages } = await import("./lib/clip");
      let page: { url: string; html: string };
      let clip: Awaited<ReturnType<typeof clipFetched>>;
      try {
        page = await api.fetchPage(url);
        clip = await clipFetched(page, api.fetchPage);
      } catch (e) {
        get().toast(errorMessage(e), "error");
        return false;
      }
      if (!clip) {
        get().toast(tx("이 페이지에서 본문을 찾지 못했습니다"), "error");
        return false;
      }
      const folder = config.preset_enabled ? config.inbox_folder : "";
      const pageUrl = page.url;
      const images = await saveClipImages(clip.markdown, (image) => api.saveWebImage(image, pageUrl, config.attachment_folder));
      // A note open in the editor takes the clip at the cursor (at its end in the read view,
      // where the cursor isn't seen); otherwise it becomes a note of its own.
      const target = clipTarget(get());
      const ed = get().editorApi;
      if (target && ed && clipTarget(get()) === target) {
        const { clipSection, insertClip } = await import("./lib/clip");
        const section = clipSection({ ...clip, markdown: images.markdown }, pageUrl, day(Date.now()));
        const atEnd = get().readMode;
        ed.rewrite((cur, cursor) => insertClip(cur, atEnd ? cur.length : cursor, section));
        get().toast(tx("웹 페이지를 열린 노트에 넣었습니다 · {0}", noteTitle(target)));
        if (images.failed) get().toast(tx("그림 {0}개는 받지 못해 웹 주소로 남겼습니다", images.failed), "error");
        return true;
      }
      const content = clipNote({ ...clip, markdown: images.markdown }, pageUrl, day(Date.now()));
      const base = clipFileName(clip.title);
      // Same title clipped again: "제목 2", "제목 3"…
      for (let n = 1; n <= 50; n++) {
        try {
          const created = await api.createNote(folder, n === 1 ? base : `${base} ${n}`, content);
          await get().refreshTree();
          get().openNote(created);
          get().toast(tx("웹 페이지를 노트로 저장했습니다 · {0}", created));
          if (images.failed) get().toast(tx("그림 {0}개는 받지 못해 웹 주소로 남겼습니다", images.failed), "error");
          return true;
        } catch (e) {
          if ((e as AppError)?.code !== "already_exists") {
            get().toast(errorMessage(e), "error");
            return false;
          }
        }
      }
      get().toast(tx("같은 이름의 노트가 너무 많습니다"), "error");
      return false;
    },

    async openJournalOn(date) {
      if (!get().config.preset_enabled) {
        await get().applyPreset();
        if (!get().config.preset_enabled) return;
      }
      const path = await attempt(() => api.openJournalOn(date));
      if (!path) return;
      await get().refreshTree();
      get().openNote(path);
    },

    currentDir() {
      const p = get().openPath;
      return p ? parentOf(p) : "";
    },

    async createFromTemplate(dir, template, name) {
      const path = await attempt(() => api.createFromTemplate(dir, name?.trim() || null, template));
      if (!path) return;
      await get().refreshTree();
      get().openNote(path);
      if (name?.trim()) return;
      // Name it inline in the file tree, so make sure the tree is showing.
      set({ editing: { mode: "rename", path }, sidebarTab: "files", leftOpen: true });
    },

    async insertTemplate(template) {
      const path = get().openPath;
      if (!path) return;
      const title = (path.split("/").pop() ?? "").replace(/\.md$/i, "");
      const text = await attempt(() => api.renderTemplate(template, title));
      const ed = get().editorApi;
      // Another note may have opened while the template was read.
      if (text === undefined || !ed || get().openPath !== path) return;
      if (get().readMode) set({ readMode: false });
      ed.rewrite((cur, cursor) => insertTemplate(cur, cursor, text));
    },

    focusSearch() {
      set({ sidebarTab: "search", searchFocusSeq: get().searchFocusSeq + 1 });
    },

    searchTag(tag) {
      set({ leftOpen: true, sidebarTab: "search", searchSeed: `#${tag}`, searchFocusSeq: get().searchFocusSeq + 1 });
    },

    editTitle() {
      set({ titleEditSeq: get().titleEditSeq + 1 });
    },

    setQuickOpen(quickOpen) {
      set({ quickOpen });
    },

    setDocText(docText) {
      set({ docText });
    },

    setEditText(editText) {
      set({ editText });
    },

    async rename(path, newName) {
      if (!(await get().flushOrAsk())) return;
      if (!get().config.update_links_on_rename) return doRename(path, newName, false);
      const changes = await attempt(() => api.previewRename(path, newName));
      if (!changes) return;
      if (changes.length) return set({ pendingRelocate: { kind: "rename", path, arg: newName, changes } });
      await doRename(path, newName, true);
    },

    async setFolderColor(path, color) {
      const { [path]: _old, ...rest } = get().config.folder_colors ?? {};
      await get().saveConfig({ ...get().config, folder_colors: color ? { ...rest, [path]: color } : rest });
    },

    async move(path, newParent) {
      if (!(await get().flushOrAsk())) return;
      if (!get().config.update_links_on_rename) return doMove(path, newParent, false);
      const changes = await attempt(() => api.previewMove(path, newParent));
      if (!changes) return;
      if (changes.length) return set({ pendingRelocate: { kind: "move", path, arg: newParent, changes } });
      await doMove(path, newParent, true);
    },

    async remove(path) {
      if (!(await get().flushOrAsk())) return;
      const ok = await attempt(() => api.deleteEntry(path).then(() => true));
      if (!ok) return;
      // The deleted note (or everything in the deleted folder) leaves its tabs.
      dropMissing((p) => remapPath(p, path, "\0") === p, true);
      await recolor((p) => (remapPath(p, path, "\0") === p ? p : null));
      await get().refreshTree();
      get().toast(tx("휴지통으로 옮겼습니다"));
    },

    setFlushEditor(fn, side, unsaved = noUnsaved) {
      if (side) {
        flushSide = fn;
        unsavedSide = unsaved;
      } else {
        flushMain = fn;
        unsavedMain = unsaved;
      }
      set({ flushEditor: flushBoth });
    },

    flushOrAsk() {
      return decide(async () => {
        const saved = await get().flushEditor().then(
          (r) => r !== false,
          () => false,
        );
        // A closed editor's last save may still wait behind the one before it. Sent after the folder
        // switched, it would be written over the new folder's note of that name. One that fails is
        // kept aside by itself.
        await closingSavesSettled();
        return saved || askDiscard([unsavedMain, unsavedSide]);
      });
    },

    setEditing(editing) {
      set({ editing });
    },

    toast(message, kind = "info", action) {
      const id = ++toastSeq;
      set({ toasts: [...get().toasts, { id, kind, message, action }] });
      // Errors stay longer, to be read, but don't pile up on screen (SCR-17).
      // One with a button stays as long: gone while being pressed, the press did nothing.
      setTimeout(() => (toastsHeld ? toastsDue.add(id) : get().dismissToast(id)), kind === "error" || action ? 10_000 : 4000);
    },

    dismissToast(id) {
      set({ toasts: get().toasts.filter((t) => t.id !== id) });
      // The browser doesn't tell that the pointer left a notice that was taken away.
      get().holdToasts(false);
    },

    holdToasts(on) {
      toastsHeld = on;
      if (on || !toastsDue.size) return;
      const due = new Set(toastsDue);
      toastsDue.clear();
      set({ toasts: get().toasts.filter((t) => !due.has(t.id)) });
    },
  };
});

// Before any component draws again: notes and the format bar read the types from callout.ts.
useApp.subscribe((s, prev) => {
  if (s.config.callout_types !== prev.config.callout_types) setCustomCallouts(s.config.callout_types);
});

/**
 * Board changes kept because their note folder was closed (FR-VLT-07) are saved beside the board
 * when that folder opens, also after a restart: they are kept in app data. In the board save
 * queue, so a folder switch (`canvasSavesSettled`) and quit wait for the copy on its way.
 */
function recoverKeptBoards(root: string): Promise<void> {
  const { toast } = useApp.getState();
  const isOpen = () => useApp.getState().vault?.root === root;
  return saveKeptBoards(root, {
    isOpen,
    create: (dir, name, text) => api.createCanvas(dir, name, text),
    saved: async (path) => {
      toast(tx("저장하지 못했던 캔버스 변경을 \"{0}\"로 저장했습니다", path), "info", {
        label: tx("열기"),
        run: () => {
          if (isOpen()) useApp.getState().openCanvas(path);
        },
      });
      if (isOpen()) await useApp.getState().refreshTree();
    },
    failed: (e) => toast(tx("캔버스를 저장하지 못했습니다: {0}", errorMessage(e)), "error"),
  });
}

useApp.subscribe((s, prev) => {
  const root = s.vault?.root;
  if (root && root !== prev.vault?.root) void queueCanvasSave(() => recoverKeptBoards(root));
});
