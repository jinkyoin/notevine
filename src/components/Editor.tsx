// SCR-04 편집기: 라이브 미리보기 마크다운 편집, 1초 자동 저장, Ctrl+S 수동 저장.
// 위쪽 서식 막대로 마크다운을 넣고, 읽기 모드(Ctrl+E)로 서식이 적용된 노트를 본다.
import { useEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, drawSelection } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, isolateHistory } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { syntaxHighlighting } from "@codemirror/language";
import { api, errorMessage } from "../api";
import { useApp } from "../store";
import { noteTitle } from "../lib/tree";
import type { SheetSpot } from "../lib/sheetBox";
import { calloutTypesChanged, frontmatterEnd, livePreview, livePreviewTheme } from "../editor/livePreview";
import { frontmatterFold } from "../editor/frontmatterFold";
import { flushGrids, gridTextNow, hasGridEdits } from "../editor/gridEdits";
import { restoreSheetSpots, sheetBlock, sheetMergeEnv, sheetSpots } from "../editor/sheetBlock";
import { registerShownNote } from "../lib/shownNotes";
import { queryBlock } from "../editor/queryBlock";
import { tableBlock, tableLinks, type TableLinkEnv } from "../editor/tableBlock";
import { tableBreak } from "../editor/tableEnter";
import { headingFold } from "../editor/headingFold";
import { setOutlineHost } from "../lib/outlineHost";
import { excelPaste } from "../editor/excelPaste";
import { attachments, dropFilesOn, linkFor, TREE_DRAG_TYPE } from "../editor/attachments";
import { webImages } from "../editor/webImages";
import { askPastePicture, fetchWebImages } from "../webImageFetch";
import { noteHighlight } from "../editor/highlight";
import { refreshLinks, wikiLinks } from "../editor/wikilinks";
import { openUrl } from "@tauri-apps/plugin-opener";
import { findNode } from "../lib/tree";
import { toggleLines, toggleWrap, webLink } from "../editor/format";
import { colorSpans } from "../editor/colors";
import { koDate } from "../editor/koDate";
import { toggleTask } from "../lib/renderNote";
import { viewKey } from "../lib/vaultMemory";
import { takeOutKept } from "../lib/keptNote";
import { draftToOffer, dropDraft, dropExtraDraft, extraDrafts, keepBeside, keepDraft, pruneDrafts, retryDraftMoves, type Draft } from "../lib/drafts";
import { saveConflictCopy } from "../lib/noteConflict";
import { holdUnkept, registerOpenEditor } from "../lib/emergency";
import { editorOpening, registerLiveEditor } from "../lib/liveEditors";
import { createSaver } from "../lib/noteSaver";
import { switchGuard } from "../editor/switchGuard";
import { installNoteZoom, onNoteZoom } from "../lib/noteZoom";
import { FormatBar, ModeSwitch, type FormatAction } from "./FormatBar";
import { NoteView } from "./NoteView";
import { NoteTags } from "./NoteTags";

import { dateLocale, tx } from "../i18n";
const SAVE_DELAY_MS = 1000;
/** Old drafts are cleared once a run, when the first note opens. */
let draftsPruned = false;
const DOC_TEXT_DELAY_MS = 250;

/** Smallest single change turning `a` into `b`, so the cursor and undo history stay sensible. */
function minimalChange(a: string, b: string) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return { from: start, to: endA, insert: b.slice(start, endB) };
}

type SaveState = "saved" | "dirty" | "saving" | "error";

let historyWarned = false;

/** Cursor and scroll of notes shown before (and of their sheets), so going back to a tab finds them as they were. */
const viewMemory = new Map<string, { anchor: number; head: number; top: number; sheets: SheetSpot[] }>();
/** The same for the sheets of the read view. */
const readSheets = new Map<string, Map<string, SheetSpot>>();
const readSheetsOf = (key: string) => {
  let m = readSheets.get(key);
  if (!m) readSheets.set(key, (m = new Map()));
  return m;
};

/** The note's name above the editor; click it (or F2, unless `f2` is off) to rename the note. */
function NoteTitle({ path, f2 = true }: { path: string; f2?: boolean }) {
  const title = noteTitle(path);
  const editSeq = useApp((s) => s.titleEditSeq);
  const [editing, setEditing] = useState(false);
  const startSeq = useRef(editSeq);
  const done = useRef(false);

  useEffect(() => {
    if (f2 && editSeq !== startSeq.current) setEditing(true);
  }, [editSeq, f2]);

  if (!editing) {
    return (
      <h1
        className="note-title editable"
        title={tx("눌러서 이름 바꾸기 (F2)")}
        onClick={() => {
          done.current = false;
          setEditing(true);
        }}
      >
        {title}
      </h1>
    );
  }

  const finish = (value: string | null) => {
    if (done.current) return;
    done.current = true;
    setEditing(false);
    const name = value?.trim();
    if (name && name !== title) void useApp.getState().rename(path, name);
  };
  return (
    <input
      className="note-title note-title-input"
      aria-label={tx("노트 이름")}
      defaultValue={title}
      ref={(el) => {
        if (el && document.activeElement !== el) {
          done.current = false;
          el.focus();
          el.select();
        }
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") finish(e.currentTarget.value);
        else if (e.key === "Escape") finish(null);
        else return;
        e.preventDefault();
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
    />
  );
}

/**
 * Edits a note. `side`: the split view's right pane, which keeps its own read mode
 * and saving and leaves the shared hooks (AI, properties panel, F2, jumps) to the main editor.
 */
// Which pane (main or side) was clicked last; the Insert key goes to that one.
let lastClickedSide = false;

export function Editor({ path, side = false }: { path: string; side?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef<HTMLDivElement>(null);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [loadError, setLoadError] = useState<string | null>(null);
  const setFlushEditor = useApp((s) => s.setFlushEditor);
  const toast = useApp((s) => s.toast);
  const sharedReadMode = useApp((s) => s.readMode);
  const setSharedReadMode = useApp((s) => s.setReadMode);
  const [sideReadMode, setSideReadMode] = useState(false);
  const readMode = side ? sideReadMode : sharedReadMode;
  const setReadMode = side ? setSideReadMode : setSharedReadMode;
  const viewRef = useRef<EditorView | null>(null);
  const readModeRef = useRef(readMode);
  // Text shown in read mode (kept in step with the editor while reading).
  const [readText, setReadText] = useState<string | null>(null);

  const calloutTypes = useApp((s) => s.config.callout_types);
  useEffect(() => viewRef.current?.dispatch({ effects: calloutTypesChanged.of(null) }), [calloutTypes]);

  useEffect(() => {
    readModeRef.current = readMode;
    const v = viewRef.current;
    if (!v) return;
    if (readMode) setReadText(v.state.doc.toString());
    else v.focus();
  }, [readMode]);

  // Ctrl+wheel on the note changes the text size; the editor measures its lines again afterwards.
  useEffect(() => {
    const el = scroller.current;
    const stopWatching = onNoteZoom(() => viewRef.current?.requestMeasure());
    const stopWheel = el ? installNoteZoom(el) : () => {};
    return () => {
      stopWatching();
      stopWheel();
    };
  }, []);

  // Insert key in read mode switches to edit mode. With a side pane open, the
  // pane last clicked (the main one by default) takes the key.
  useEffect(() => {
    if (!readMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Insert" || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.isComposing) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (side !== lastClickedSide) return;
      e.preventDefault();
      setReadMode(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [readMode, setReadMode, side]);

  // A jump within this note ([[#제목]], a search hit here): the note is already
  // loaded, so move the cursor now. Jumps into a newly opened note happen on load.
  const jumpSeq = useApp((s) => s.jumpSeq);
  const seenJump = useRef(jumpSeq);
  useEffect(() => {
    if (side || jumpSeq === seenJump.current) return;
    seenJump.current = jumpSeq;
    const v = viewRef.current;
    const line = useApp.getState().jumpLine;
    if (!v || !line || line > v.state.doc.lines) return;
    const at = v.state.doc.line(line).from;
    v.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "start", yMargin: 40 }) });
    if (!readModeRef.current) v.focus();
  }, [jumpSeq, side]);

  const applyFormat = (a: FormatAction) => {
    const v = viewRef.current;
    if (!v || readModeRef.current) return;
    v.dispatch(a(v.state));
    v.focus();
  };

  const toggleTaskAt = (index: number) => {
    const v = viewRef.current;
    if (!v) return;
    const cur = v.state.doc.toString();
    const next = toggleTask(cur, index);
    if (next !== null) v.dispatch({ changes: minimalChange(cur, next), userEvent: "input.task" });
  };

  useEffect(() => {
    let view: EditorView | null = null;
    let timer: number | undefined;
    let disposed = false;
    let docTimer: number | undefined;
    let unregisterRescue = () => {};
    let unregisterShown = () => {};
    let unregisterOutline = () => {};
    let unregisterLive = () => {};
    // The right pane leaves the shared hooks alone: they belong to the main editor.
    const { setDocText, setEditText, setEditorApi } = side
      ? { setDocText: () => {}, setEditText: () => {}, setEditorApi: () => {} }
      : useApp.getState();
    const scrollEl = scroller.current;
    // Taken now: by cleanup another note folder may already be open (FR-VLT-07).
    const root = useApp.getState().vault?.root ?? "";
    const memoryKey = viewKey(root, path);
    /** Puts text that could not be written aside, to offer when the note opens again (NFR-REL-01). */
    const keepAside = (text: string, gen: number) => {
      const r = keepDraft(root, path, text, gen);
      if (r === "failed") toast(tx("저장하지 못한 글을 따로 보관하지도 못했습니다: {0}", noteTitle(path)), "error");
      return r;
    };
    // Read on scroll: by cleanup the editor may already be off the page and read as 0.
    let top = 0;
    const onScroll = () => scrollEl && (top = scrollEl.scrollTop);
    scrollEl?.addEventListener("scroll", onScroll, { passive: true });
    const publishText = () => view && setDocText(view.state.doc.toString());

    // The save queue (lib/noteSaver): one write at a time, edits numbered so the newest text wins.
    const saver = createSaver({
      text: () => view?.state.doc.toString() ?? null,
      write: async (text, force) => {
        const { warning, conflict, moved } = await api.writeNote(path, text, force);
        if (warning && !historyWarned) {
          historyWarned = true;
          toast(tx("노트는 저장했지만 히스토리·인덱스를 갱신하지 못했습니다: {0}", warning), "error");
        }
        if (conflict) {
          // Disk kept the other program's version; show it and point to our copy (NFR-REL-02).
          const { refreshTree, openNote } = useApp.getState();
          // `moved`: the note was renamed or moved while this save waited; the copy is beside it.
          const message = moved
            ? tx("노트 이름이나 위치가 그사이 바뀌었습니다. 내 변경은 \"{0}\"로 따로 저장했습니다", conflict)
            : tx("다른 프로그램이 이 노트를 동시에 고쳤습니다. 내 변경은 \"{0}\"로 저장했습니다", conflict);
          toast(message, "error", { label: tx("열기"), run: () => openNote(conflict) });
          await refreshTree();
          // After a move there is nothing at `path` to read back. With newer text on its way (typed,
          // or in a save waiting behind this one) the note is not read: that save has to meet the
          // conflict too, not overwrite the other program's text, and the editor keeps the newest text.
          if (!moved && !disposed && !saver.dirty && !saver.queued) await reload();
        }
        useApp.getState().noteSaved();
      },
      keep: (text, gen) => {
        const r = keepAside(text, gen);
        // The editor is gone and app data refused its text: held in memory, to copy from the notice
        // (UnkeptNotice), and a quit asks first.
        if (r === "failed" && disposed) holdUnkept({ root, path, text });
        return r;
      },
      drop: (gen) => dropDraft(root, path, gen),
      state: setSaveState,
      failed: (e) => toast(tx("저장하지 못했습니다: {0}", errorMessage(e)), "error"),
    });

    /** Writes the note. `force` (Ctrl+S, app exit) always lands in a history version. False: it could not be written. */
    const save = (force = false) => {
      // Text typed into a sheet cell not yet left (Ctrl+S, closing the note or app): into the doc first.
      // Its change runs the update listener, which marks the note dirty.
      if (view) flushGrids(view);
      window.clearTimeout(timer);
      return saver.save(force);
    };

    /** The note was deleted: closing must not write it (see `gone` below). */
    let noLastSave = false;
    let applyingExternal = false;
    /** Edits by the user (not reloads), counted so a reload sees typing during its read (P4). */
    let userEdits = 0;
    /**
     * Puts the disk text in without treating it as an edit. It stays in the undo history,
     * apart from the typing around it, so Ctrl+Z brings back the text before it.
     */
    const showDisk = (text: string) => {
      if (!view) return;
      applyingExternal = true;
      try {
        // `filter: false`: past switchGuard, also while the note folder switches. Kept out, the editor
        // would hold the old text and the save waiting for this reload write it over the disk text.
        view.dispatch({
          changes: minimalChange(view.state.doc.toString(), text),
          annotations: isolateHistory.of("full"),
          filter: false,
        });
      } finally {
        applyingExternal = false;
      }
    };
    /** Replaces the editor text with the file on disk. */
    const reload = async () => {
      const edits = userEdits;
      // From the read on, the backend counts the disk text as the note's own: a save before this
      // reload is settled would overwrite the other program's change without a conflict. Saves
      // asked meanwhile (autosave, Ctrl+S, switching notes, closing) wait, and run once it is.
      const release = saver.hold();
      let how: "write" | "clean" | "failed" = "write";
      try {
        const text = await api.readNote(path);
        if (!view) return;
        // Also once the editor is closed: its last save is among those waiting.
        const mine = view.state.doc.toString();
        if (text === mine) return;
        if (userEdits === edits && !saver.dirty) {
          if (!disposed) showDisk(text);
          else how = "clean"; // nothing typed: a waiting Ctrl+S must not write the old text back
          return;
        }
        // Typed while the note was read: a conflict. The disk text stays, mine goes to a copy
        // beside the note (NFR-REL-02). An open editor shows the disk text (Ctrl+Z brings mine
        // back) and its waiting save writes that; a closed one's save is dropped.
        if (!disposed) showDisk(text);
        else how = "clean";
        try {
          const copy = await saveConflictCopy(path, mine, (dir, name, t) => api.createNote(dir, name, t));
          const { refreshTree, openNote } = useApp.getState();
          toast(tx("다른 프로그램이 이 노트를 동시에 고쳤습니다. 내 변경은 \"{0}\"로 저장했습니다", copy), "error", {
            label: tx("열기"),
            run: () => openNote(copy),
          });
          await refreshTree();
        } catch (e) {
          // Not lost: kept aside and offered when the note opens again; Ctrl+Z also brings it back.
          // Beside any draft the note has: that one is another version, not to be replaced.
          if (keepBeside(root, path, mine) === "failed") {
            // Nowhere on disk or in app data: held in memory, to take out again from the notice
            // (UnkeptNotice) and asked about on quit. Never written over the other program's text:
            // the closed editor's last save reports failure instead.
            holdUnkept({ root, path, text: mine });
            if (disposed) how = "failed";
          }
          toast(tx("다른 프로그램이 이 노트를 동시에 고쳤지만 내 변경을 따로 저장하지 못했습니다: {0}", errorMessage(e)), "error");
        }
      } finally {
        release(how);
      }
    };

    // Link styles depend on which notes exist.
    const unsubscribeNotes = useApp.subscribe((s, prev) => {
      if (s.notes !== prev.notes) view?.dispatch({ effects: refreshLinks.of(null) });
    });

    // Another program changed this note: reload unless there are unsaved edits,
    // in which case the next save reports a conflict instead of overwriting.
    const unsubscribe = useApp.subscribe((s, prev) => {
      if (s.externalSeq !== prev.externalSeq && s.externalPaths.includes(path)) {
        // A cell being typed in is not "dirty" until written: write it first, so it counts as an unsaved edit.
        if (view) flushGrids(view);
        if (saver.dirty) return;
        // A write on its way goes first: read before it lands, the disk text would count as the
        // note's own and the write would then overwrite it. (A write that meets the change reports
        // a conflict and reloads by itself, also one asked while this waited.)
        void saver
          .save()
          .then(() => (disposed || saver.pending() ? undefined : reload()))
          .catch((e) => toast(tx("노트를 다시 읽지 못했습니다: {0}", errorMessage(e)), "error"));
      }
    });

    /** Whether an answer to a question about this note may still be carried out. */
    const editable = () => {
      const s = useApp.getState();
      return !disposed && !readModeRef.current && !s.confirm && s.vault?.root === root;
    };

    /** Following links: in the note's text and in its table cells. */
    const links: TableLinkEnv = {
      path: () => path,
      // A note link opens in a tab of its own (an open note's tab is reused).
      follow: (target, heading) => void useApp.getState().followLink(target, heading, { newTab: true }),
      openPath: (p) => {
        const st = useApp.getState();
        const node = findNode(st.tree, p);
        if (node?.kind === "note") st.openNote(p, undefined, undefined, { newTab: true });
        else if (node && /\.pdf$/i.test(p)) st.openPdf(p);
        else if (node) void st.openExternal(p);
        else st.toast(tx("첨부 파일을 찾을 수 없음: {0}", p), "error");
      },
      openUrl: (url) => void openUrl(url).catch(() => {}),
      clickMode: () => useApp.getState().config.link_click,
    };

    setLoadError(null);
    setSaveState("saved");
    const opened = editorOpening(root, path);
    api
      .readNote(path)
      .then((text) => {
        if (disposed || !host.current) return;
        view = new EditorView({
          parent: host.current,
          state: EditorState.create({
            doc: text,
            extensions: [
              switchGuard,
              history(),
              drawSelection(),
              EditorView.lineWrapping,
              // Keep the cursor out from under the title and format bar pinned at the top, but only
              // once the note is scrolled under them: CodeMirror also takes the margin off the area
              // where it shows tooltips, and a margin on an unscrolled note hid the [[ suggestions.
              EditorView.scrollMargins.of((view) => {
                const top = pinned.current;
                if (!top) return null;
                const covered = top.getBoundingClientRect().bottom > view.scrollDOM.getBoundingClientRect().top;
                return covered ? { top: top.offsetHeight + 8 } : null;
              }),
              EditorView.contentAttributes.of({ spellcheck: "false", autocorrect: "off" }),
              markdown({ base: markdownLanguage, codeLanguages: languages, extensions: [koDate] }),
              syntaxHighlighting(noteHighlight),
              livePreview,
              livePreviewTheme,
              colorSpans,
              frontmatterFold,
              headingFold({ memoryKey: () => memoryKey }),
              sheetBlock,
              queryBlock,
              sheetMergeEnv.of({
                ask: async (kept, cleared, formulas) => {
                  const choice = await useApp
                    .getState()
                    .askChoice(
                      tx("합칠 칸 여러 곳에 글이 있습니다"),
                      tx("맨 위 글만 남기면 \"{0}\"만 남고 나머지 {1}칸의 글은 지워집니다.", kept, cleared) +
                        (formulas ? " " + tx("모두 이어 붙이면 수식은 지금 계산된 값으로 들어갑니다.") : ""),
                      tx("모두 이어 붙이기"),
                      tx("맨 위 글만 남기기"),
                    );
                  return choice && (choice === "ok" ? "join" : "top");
                },
                allowed: editable,
                refused: () => toast(tx("그사이 노트가 바뀌어 칸을 합치지 않았습니다. 다시 해 보세요"), "error"),
              }),
              excelPaste({
                ask: async (rows, cols) => {
                  const choice = await useApp
                    .getState()
                    .askChoice(
                      tx("큰 표를 시트로 바꿀까요?"),
                      tx("붙여 넣을 표가 {0}행 x {1}열입니다. 시트로 바꾸면 화면이 몇 초 멈출 수 있습니다.", rows, cols),
                      tx("시트로 바꾸기"),
                      tx("글자로 붙이기"),
                    );
                  return choice && (choice === "ok" ? "sheet" : "text");
                },
                allowed: editable,
                refused: () => toast(tx("그사이 노트나 커서 위치가 바뀌어 표를 붙이지 않았습니다. 다시 붙여 넣으세요"), "error"),
              }),
              tableBlock,
              tableLinks.of(links),
              wikiLinks({
                ...links,
                notes: () => useApp.getState().notes,
                readTarget: async (target) => {
                  const found = await api.resolveLink(target).catch(() => null);
                  if (!found) return null;
                  // An open note may have edits not saved yet.
                  if (found === useApp.getState().openPath) await useApp.getState().flushEditor();
                  const text = await api.readNote(found).catch(() => null);
                  return text === null ? null : { path: found, text };
                },
                editTarget: (p, fn) => useApp.getState().editNote(p, fn, tx("블록 ID를 넣지 못했습니다")),
                tags: () => api.allTags().catch(() => []),
              }),
              attachments({
                path: () => path,
                folder: () => useApp.getState().config.attachment_folder,
                save: async (name, data) => {
                  const rel = await api.saveAttachment(name, data, useApp.getState().config.attachment_folder);
                  void useApp.getState().refreshTree();
                  return rel;
                },
                resolve: (target) => api.resolveAttachment(target, path),
                absPath: (rel) => api.attachmentPath(rel),
                error: (m) => useApp.getState().toast(m, "error"),
                linkTo: (p) => {
                  const { tree, notes } = useApp.getState();
                  const node = findNode(tree, p);
                  return node && node.kind !== "folder" ? linkFor(p, notes) : null;
                },
              }),
              webImages({ path: () => path, allowed: editable, fetch: (t, edit, opts) => void fetchWebImages(t, edit, opts), askPaste: askPastePicture }),
              keymap.of([
                { key: "Mod-s", run: () => (void save(true), true), preventDefault: true },
                ...(
                  [
                    ["Mod-b", (s) => toggleWrap(s, "**")],
                    ["Mod-i", (s) => toggleWrap(s, "*")],
                    ["Mod-Shift-x", (s) => toggleWrap(s, "~~")],
                    ["Mod-Shift-h", (s) => toggleWrap(s, "==")],
                    ["Mod-`", (s) => toggleWrap(s, "`")],
                    ["Mod-l", (s) => toggleLines(s, "task")],
                    ["Mod-k", webLink],
                  ] as [string, FormatAction][]
                ).map(([key, a]) => ({ key, run: (v: EditorView) => (v.dispatch(a(v.state)), true), preventDefault: true })),
                indentWithTab,
                // In a table's source, a line break within the cell (FR-EDT-15).
                {
                  key: "Shift-Enter",
                  run: (v) => {
                    const spec = tableBreak(v.state);
                    if (spec) v.dispatch(spec);
                    return !!spec;
                  },
                },
                // Esc switches to read mode. Popups (autocomplete, search) handle Esc first; during IME composition Esc belongs to the IME.
                { key: "Escape", run: (v) => (v.composing ? false : (setReadMode(true), true)) },
                ...defaultKeymap,
                ...historyKeymap,
              ]),
              EditorView.updateListener.of((u) => {
                if (!u.docChanged) return;
                if (readModeRef.current) setReadText(u.state.doc.toString());
                window.clearTimeout(docTimer);
                docTimer = window.setTimeout(publishText, DOC_TEXT_DELAY_MS);
                if (applyingExternal) return;
                userEdits++;
                saver.edited();
                setSaveState("dirty");
                window.clearTimeout(timer);
                timer = window.setTimeout(() => save(), useApp.getState().config.autosave_ms || SAVE_DELAY_MS);
              }),
            ],
          }),
        });
        viewRef.current = view;
        // The outline panel follows the main editor (SCR-31).
        if (!side && scrollEl) {
          unregisterOutline = setOutlineHost({ path, view, scroller: scrollEl, pinned: () => pinned.current, readMode: () => readModeRef.current });
        }
        // Other screens (unlinked mentions, the store's editNote) change this note through here, not on disk (FR-LNK-08).
        unregisterLive = registerLiveEditor({
          root,
          path,
          side,
          opened: text,
          text: () => (view && !disposed ? view.state.doc.toString() : null),
          replace: (before, next) => {
            const v = view;
            if (!v || disposed || v.state.doc.toString() !== before) return false;
            if (next !== before) v.dispatch({ changes: minimalChange(before, next), userEvent: "input.link" });
            return true;
          },
          save: (force) => (disposed ? Promise.resolve(false) : save(force)),
        });
        // If this editor's area fails to render, its unsaved text is kept aside at once (P6).
        unregisterRescue = registerOpenEditor(() => {
          const v = view;
          if (!v || disposed || !saver.pending()) return null;
          return { root, path, text: v.state.doc.toString(), connected: () => v.dom.isConnected };
        });
        // PDF export and print read the note from here, as shown and without saving (FR-EXP-01·02).
        const shownView = view;
        unregisterShown = registerShownNote({
          root,
          path,
          side,
          text: () => gridTextNow(shownView),
          connected: () => !disposed && shownView.dom.isConnected,
          focused: () => shownView.dom.contains(document.activeElement),
          pending: () => saver.pending() || hasGridEdits(shownView),
        });
        // An empty note is for writing, not reading.
        if (!text.slice(frontmatterEnd(view.state)).trim() && readModeRef.current) setReadMode(false);
        else if (readModeRef.current) setReadText(text);
        // Coming from a backlink: put the cursor on the linking line.
        const jump = side ? null : useApp.getState().jumpLine;
        const seen = viewMemory.get(memoryKey);
        if (jump && jump <= view.state.doc.lines) {
          const at = view.state.doc.line(jump).from;
          view.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: "center" }) });
        } else if (seen) {
          // Back to a note shown before (another tab, back/forward): where it was left.
          const len = view.state.doc.length;
          view.dispatch({ selection: { anchor: Math.min(seen.anchor, len), head: Math.min(seen.head, len) } });
          restoreSheetSpots(view, seen.sheets);
          requestAnimationFrame(() => scrollEl && (scrollEl.scrollTop = seen.top));
        } else {
          // Start below the properties so they stay folded (SCR-04).
          const fmEnd = frontmatterEnd(view.state);
          if (fmEnd) view.dispatch({ selection: { anchor: Math.min(fmEnd, view.state.doc.length) } });
        }
        publishText();
        setEditorApi({
          selection: () => {
            if (!view) return { from: 0, to: 0, text: "", whole: false };
            const s = view.state.selection.main;
            if (!s.empty) return { from: s.from, to: s.to, text: view.state.sliceDoc(s.from, s.to), whole: false };
            // No selection: the paragraph around the cursor (lines up to blank lines).
            const doc = view.state.doc;
            let a = doc.lineAt(s.head).number;
            let b = a;
            if (!doc.line(a).text.trim()) return { from: s.head, to: s.head, text: "", whole: true };
            while (a > 1 && doc.line(a - 1).text.trim()) a--;
            while (b < doc.lines && doc.line(b + 1).text.trim()) b++;
            const from = doc.line(a).from;
            const to = doc.line(b).to;
            return { from, to, text: doc.sliceString(from, to), whole: true };
          },
          replace: (from, to, text, expect) => {
            if (!view || to > view.state.doc.length || view.state.sliceDoc(from, to) !== expect) return false;
            view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.ai" });
            view.focus();
            return true;
          },
          rewrite: (fn) => {
            if (!view) return;
            const cur = view.state.doc.toString();
            const r = fn(cur, view.state.selection.main.head);
            view.dispatch({
              changes: minimalChange(cur, r.text),
              selection: { anchor: r.cursor },
              scrollIntoView: true,
              userEvent: "input.template",
            });
            view.focus();
          },
          focus: () => {
            if (view && !readModeRef.current) view.focus();
          },
        });
        setEditText((fn) => {
          if (!view) return false;
          const cur = view.state.doc.toString();
          const next = fn(cur);
          if (next === null) return false;
          if (next !== cur) view.dispatch({ changes: minimalChange(cur, next), userEvent: "input.properties" });
          return true;
        });
        if (!draftsPruned) {
          draftsPruned = true;
          retryDraftMoves(); // drafts that could not follow a renamed note last time
          pruneDrafts(); // note text does not stay in app data for ever
        }
        void offerKept(draftToOffer(root, path, text), text);
        // A new note opens with its name being typed in the tree; don't steal that focus.
        // Nor after a click in the file tree: the keyboard stays there (Delete on the row).
        const inTree = document.activeElement?.closest(".tree") != null;
        if (!useApp.getState().editing && !readModeRef.current && !inTree) view.focus();
      })
      .catch((e) => !disposed && setLoadError(errorMessage(e)))
      .finally(opened);

    /** Text kept aside when it could not be saved: put it back in, or let it go. */
    const offerDraft = async (draft: Draft) => {
      const restore = await useApp
        .getState()
        .ask(
          tx("저장하지 못한 글"),
          tx(
            "이 노트에 저장하지 못하고 따로 보관한 글이 있습니다 ({0}). 그 글로 바꿀까요?\n\n바꾸면 지금 글은 히스토리에 남고, 실행 취소(Ctrl+Z)로 되돌릴 수 있습니다. 취소하면 보관한 글을 그대로 두고 다음에 이 노트를 열 때 다시 묻습니다.",
            new Date(draft.at).toLocaleString(dateLocale()),
          ),
          tx("보관한 글로 바꾸기"),
        );
      // Not restored (or another question pushed this one aside): kept, and asked again next time.
      if (!restore || disposed || !view) return;
      const cur = view.state.doc.toString();
      view.dispatch({ changes: minimalChange(cur, draft.text), userEvent: "input.restore" });
      // Kept until a write of the restored text lands: a failed save must not lose it again.
      saver.restored();
    };

    /**
     * Another text kept for this note beside its draft (a note moved onto its name, a rescue after
     * an error screen, lib/emergency): out as its own note.
     */
    const offerExtra = async (key: string, draft: Draft) => {
      const out = await useApp
        .getState()
        .ask(
          tx("저장하지 못한 글"),
          tx(
            "이 노트에 저장하지 못하고 따로 보관한 글이 하나 더 있습니다 ({0}). 새 노트로 꺼낼까요?\n\n취소하면 그대로 두고 다음에 이 노트를 열 때 다시 묻습니다.",
            new Date(draft.at).toLocaleString(dateLocale()),
          ),
          tx("새 노트로 꺼내기"),
        );
      if (!out || disposed) return;
      const slash = path.lastIndexOf("/");
      const stamp = new Date(draft.at).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
      const dir = slash < 0 ? "" : path.slice(0, slash);
      try {
        // A taken name (two kept in the same second, or a note already there): the next numbered one.
        const made = await takeOutKept({ key, draft }, `${tx("{0} (보관한 글)", noteTitle(path))} ${stamp}`, (name, text) =>
          api.createNote(dir, name, text),
        );
        await useApp.getState().refreshTree();
        toast(tx("보관한 글을 새 노트로 꺼냈습니다: {0}", made), "info", { label: tx("열기"), run: () => useApp.getState().openNote(made) });
      } catch (e) {
        toast(tx("보관한 글을 새 노트로 꺼내지 못했습니다: {0}", errorMessage(e)), "error");
      }
    };

    /** On opening: this note's kept text, then any others kept beside it, one question at a time. */
    const offerKept = async (draft: Draft | null, diskText: string) => {
      if (draft) await offerDraft(draft);
      for (const e of extraDrafts(root, path)) {
        if (disposed) return;
        // The note holds it already (its last save landed after all): nothing to offer.
        if (e.draft.text === diskText) dropExtraDraft(e.key);
        else await offerExtra(e.key, e.draft);
      }
    };

    setFlushEditor((force) => save(force), side, {
      pending: (quitting) => {
        // Before a quit also a cell still being composed, as it has no later save; it stays editable.
        if (view) flushGrids(view, quitting);
        return saver.pending();
      },
      discard: () => {
        if (view) flushGrids(view);
        if (!saver.discard()) return false;
        window.clearTimeout(timer);
        return true;
      },
      gone: (p, byUser) => {
        if (p !== path) return;
        if (view) flushGrids(view);
        // Deleted by another program: ordinary unsaved text is still saved, which makes the note again.
        noLastSave = byUser || !saver.dirty;
      },
    });

    return () => {
      if (view) {
        const sel = view.state.selection.main;
        viewMemory.set(memoryKey, { anchor: sel.anchor, head: sel.head, top, sheets: sheetSpots(view) });
      }
      scrollEl?.removeEventListener("scroll", onScroll);
      // Also a cell still being composed: it has no later save. Not for a deleted note, which that
      // alone would make again; what was typed while the user's delete was under way is kept aside.
      if (view && !noLastSave) flushGrids(view, true);
      if (noLastSave && saver.dirty) saver.discard();
      window.clearTimeout(timer);
      void saver.dispose();
      disposed = true;
      window.clearTimeout(docTimer);
      setDocText(null);
      setEditText(() => false);
      setEditorApi(null);
      unsubscribe();
      unsubscribeNotes();
      unregisterRescue();
      unregisterShown();
      unregisterOutline();
      unregisterLive();
      opened();
      setFlushEditor(async () => {}, side);
      viewRef.current = null;
      setReadText(null);
      view?.destroy();
    };
  }, [path, side, setFlushEditor, toast, setReadMode]);

  return (
    <div
      className="editor"
      ref={scroller}
      onMouseDownCapture={() => {
        lastClickedSide = side;
      }}
      // Files from Windows Explorer may land beside or below the text, not only on it.
      onDragOver={(e) => {
        if (!readMode && (e.dataTransfer.types.includes("Files") || e.dataTransfer.types.includes(TREE_DRAG_TYPE))) e.preventDefault();
      }}
      onDrop={(e) => {
        if (!readMode) dropFilesOn(viewRef.current, e.nativeEvent);
      }}
    >
      {/* Title, mode switch and format bar stay on screen while the note scrolls. */}
      <div className="editor-top" ref={pinned}>
        <div className="editor-head">
          <NoteTitle path={path} f2={!side} />
          {!loadError && <ModeSwitch readMode={readMode} setReadMode={setReadMode} />}
          <span className={`save-state ${saveState}`}>
            {saveState === "saved" && tx("√ 저장됨")}
            {saveState === "dirty" && tx("편집 중")}
            {saveState === "saving" && tx("저장 중…")}
            {saveState === "error" && tx("저장 실패")}
          </span>
        </div>
        {!loadError && <FormatBar apply={applyFormat} readMode={readMode} />}
      </div>
      {loadError ? (
        <p className="error pad">{tx("노트를 열지 못했습니다: {0}", loadError)}</p>
      ) : (
        <>
          <div className="cm-host" ref={host} hidden={readMode} />
          {readMode && readText !== null && (
            // Double-click on plain text switches to edit mode (links, checkboxes, images, etc. keep their own behavior).
            <div
              onDoubleClick={(e) => {
                const t = e.target as HTMLElement;
                if (t.closest("a, input, button, img, svg, video, audio, iframe, summary, .note-embed-body")) return;
                setReadMode(false);
              }}
            >
              <NoteView path={path} text={readText} onToggleTask={toggleTaskAt} sheets={readSheetsOf(viewKey(useApp.getState().vault?.root ?? "", path))} />
            </div>
          )}
          <NoteTags path={path} />
          <div
            className="editor-tail"
            // A click below the note puts the cursor at its end, as on an empty page.
            onMouseDown={(e) => {
              const v = viewRef.current;
              if (readMode || !v) return;
              e.preventDefault();
              v.focus();
              v.dispatch({ selection: { anchor: v.state.doc.length }, scrollIntoView: true });
            }}
          />
        </>
      )}
    </div>
  );
}
