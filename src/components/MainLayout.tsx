// SCR-02 메인 화면: 상단바 + 왼쪽 사이드바(파일·검색·아이디어) + 편집기 + 오른쪽 패널(속성·목차·백링크·히스토리).
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { listen } from "@tauri-apps/api/event";
import { useApp } from "../store";
import { useLock, whenUnlocked } from "../lock/lockStore";
import { dispatchKey, setKeyOverrides } from "../commands";
import { VaultRail } from "./VaultRail";
import { BackupButton } from "./BackupButton";
import { WebMenu } from "./WebMenu";
import { Icon } from "./Icon";
import { api, errorMessage } from "../api";
import { Explorer } from "./Explorer";
import { Editor } from "./Editor";
import { TabBar } from "./TabBar";
import { Backlinks } from "./Backlinks";
import { OutlinePanel } from "./OutlinePanel";
import { RelocateDialog } from "./RelocateDialog";
import { SearchPanel } from "./SearchPanel";
import { TaskList } from "./TaskList";
import { QuickOpen } from "./QuickOpen";
import { PropertiesPanel } from "./PropertiesPanel";
import { HistoryPanel } from "./HistoryPanel";
import { FolderView } from "./FolderView";
import { SplitPane } from "./SplitPane";
// Not in the PdfView chunk: loaded later, it would come after App.css and win over its rules.
import { PanelResizer } from "./PanelResizer";
import { PluginPanels } from "./PluginPanels";
import { usePluginHost } from "../plugins";
import { checkForUpdate } from "../updates";
import { IdeaBoard } from "./IdeaBoard";
import { CommandPalette } from "./CommandPalette";
import { QuickMemo } from "./QuickMemo";
import { TemplatePicker } from "./TemplatePicker";
import { autoBackupDue, CHECK_MINUTES } from "../lib/autoBackup";
import { AiPanel } from "./AiPanel";
import { AiPreview, AiSendConfirm } from "./AiDialogs";
import { AiEdits } from "./AiEdits";
import { AreaBoundary } from "./ErrorBoundary";

import { tx } from "../i18n";

// pdf.js is large and most sessions never open a PDF.
const PdfView = lazy(() => import("./PdfView").then((m) => ({ default: m.PdfView })));
// Screens opened now and then load on first use, so the app starts with less to parse.
// The manual carries the whole of docs/사용자매뉴얼.md.
const CanvasView = lazy(() => import("./CanvasView").then((m) => ({ default: m.CanvasView })));
const Settings = lazy(() => import("./Settings").then((m) => ({ default: m.Settings })));
const DeletedNotes = lazy(() => import("./DeletedNotes").then((m) => ({ default: m.DeletedNotes })));
const MarkdownHelp = lazy(() => import("./MarkdownHelp").then((m) => ({ default: m.MarkdownHelp })));
const UserManual = lazy(() => import("./UserManual").then((m) => ({ default: m.UserManual })));
const WebClip = lazy(() => import("./WebClip").then((m) => ({ default: m.WebClip })));
const LinkCandidates = lazy(() => import("./LinkCandidates").then((m) => ({ default: m.LinkCandidates })));
const VersionView = lazy(() => import("./VersionView").then((m) => ({ default: m.VersionView })));
/** The vault's `.app/custom.css`, last in the page so it wins over the app's own styles. */
function applyUserCss(text: string) {
  let el = document.getElementById("user-css");
  if (!text) return void el?.remove();
  if (!el) {
    el = document.createElement("style");
    el.id = "user-css";
  }
  document.head.appendChild(el);
  if (el.textContent !== text) el.textContent = text;
}

/** The vault name in the top bar; opens a menu to switch to another vault (FR-VLT-02). */
/** A window split into a side column, filled while that panel is open. */
function PanelIcon({ side, open }: { side: "left" | "right"; open: boolean }) {
  const left = side === "left";
  return (
    <svg className="panel-icon" viewBox="0 0 16 16" aria-hidden="true">
      {open && <path className="panel-fill" d={left ? "M2.5 3.2h3.5v9.6H2.5z" : "M10 3.2h3.5v9.6H10z"} />}
      <rect x="1.8" y="2.5" width="12.4" height="11" rx="1.5" />
      <path d={left ? "M6 2.5v11" : "M10 2.5v11"} />
    </svg>
  );
}

function VaultMenu({ name, root }: { name: string; root: string }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [open]);
  const run = (f: () => void) => {
    setOpen(false);
    f();
  };
  return (
    <div className="vault-menu" ref={box}>
      <button className="vault-name" title={tx("{0}\n노트 폴더 메뉴", root)} aria-haspopup="true" aria-expanded={open} onClick={() => setOpen(!open)}>
        {name} <Icon name="down" className="ui-icon caret" />
      </button>
      {open && (
        <div className="menu" role="menu">
          <button role="menuitem" onClick={() => run(() => useApp.getState().setAdding(true))}>
            {tx("노트 폴더 더 열기…")}
          </button>
          <button role="menuitem" onClick={() => run(() => void revealItemInDir(root).catch(() => {}))}>
            {tx("탐색기에서 노트 폴더 열기")}
          </button>
          <button role="menuitem" onClick={() => run(() => void useApp.getState().closeRailVault())}>
            {tx("이 노트 폴더 닫기")}
          </button>
        </div>
      )}
    </div>
  );
}

let updateChecked = false;

/** When the timed backup last tried each folder in this run (a failing one is retried after the interval). */
const lastTimedTry = new Map<string, number>();

export function MainLayout() {
  const vault = useApp((s) => s.vault);
  const openPath = useApp((s) => s.openPath);
  const tableView = useApp((s) => s.tableView);
  const pdfView = useApp((s) => s.pdfView);
  const canvasView = useApp((s) => s.canvasView);
  const modal = useApp((s) => s.modal);
  const versionView = useApp((s) => s.versionView);
  const splitPath = useApp((s) => s.splitPath);
  const sidebarTab = useApp((s) => s.sidebarTab);
  const preset = useApp((s) => s.config.preset_enabled);
  const leftOpen = useApp((s) => s.leftOpen);
  const rightOpen = useApp((s) => s.rightOpen);
  const canBack = useApp((s) => s.back.length > 0);
  const canForward = useApp((s) => s.forward.length > 0);
  const lockOn = useLock((s) => !!s.status && s.status.mode !== "off");
  const { setSidebarTab, focusSearch, setPanels, setModal, goBack, goForward } = useApp.getState();

  // All shortcuts go through the command registry (FR-EXT-01).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => void dispatchKey(e);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // The user's shortcuts and CSS (FR-UI-05). The CSS is read again whenever the window
  // comes back to the front, so saving it in another editor shows at once.
  const keybindings = useApp((s) => s.config.keybindings);
  const customCss = useApp((s) => s.trust.custom_css);
  useEffect(() => setKeyOverrides(keybindings), [keybindings]);
  useEffect(() => {
    if (!customCss) return applyUserCss("");
    const load = () => void api.customCss(false).then(([, text]) => applyUserCss(text)).catch(() => {});
    load();
    window.addEventListener("focus", load);
    return () => {
      window.removeEventListener("focus", load);
      applyUserCss("");
    };
  }, [customCss, vault?.root]);

  // Ctrl+Alt+N from any program (FR-PRS-08): the backend brings the window forward.
  useEffect(() => {
    const off = listen("quick-memo", () =>
      // While the app is locked the memo waits (NFR-SEC-04).
      whenUnlocked("memo", () => {
        const { modal, setModal } = useApp.getState();
        if (modal === null || modal === "palette") setModal("quickMemo");
      }),
    );
    return () => void off.then((f) => f());
  }, []);

  // Git backup on a timer (settings → 백업), only when the vault is a repository with changes.
  // It looks every few minutes but backs up once `backupMinutes` have passed since the LAST backup,
  // so switching folders (which restarts this effect) neither delays nor skips it.
  const backupMinutes = useApp((s) => s.trust.backup_minutes);
  // A reason it can't run (e.g. no key for an encrypted vault) is told once, not every tick.
  useEffect(() => {
    if (!backupMinutes) return;
    const root = vault?.root ?? "";
    let told: string | null = null;
    const tell = (problem: string | null) => {
      if (problem && problem !== told) useApp.getState().toast(tx("자동 백업을 하지 못했습니다: {0}", problem), "error");
      told = problem;
    };
    const check = () =>
      void api
        .backupStatus()
        .then((s) => {
          if (!s.repo || !s.trusted) return;
          tell(s.problem);
          const now = Date.now();
          if (!autoBackupDue(s, now, backupMinutes, lastTimedTry.get(root) ?? null)) return;
          lastTimedTry.set(root, now);
          void useApp.getState().backupNow(true);
        })
        .catch((e) => tell(errorMessage(e)));
    const first = window.setTimeout(check, 20_000); // a folder opened long after its last backup doesn't wait for the first tick
    const id = window.setInterval(check, Math.min(backupMinutes, CHECK_MINUTES) * 60_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [backupMinutes, vault?.root]);

  // A new version, once per run, only for someone who turned this on (settings → 정보).
  useEffect(() => {
    if (import.meta.env.DEV || updateChecked) return;
    updateChecked = true;
    void api
      .appSettings()
      .then((s) => (s.update_check ? checkForUpdate(true) : undefined))
      .catch(() => {});
  }, []);

  // Plugins of this vault (FR-EXT-02), run while it is open.
  usePluginHost();

  const crumbs = openPath ? openPath.split("/") : [];

  return (
    <div className="shell">
    <VaultRail />
    <div className="main">
      <header className="topbar">
        <button
          className="icon-btn"
          title={leftOpen ? tx("왼쪽 사이드바 닫기 (Ctrl+\\)") : tx("왼쪽 사이드바 열기 (Ctrl+\\)")}
          aria-label={tx("왼쪽 사이드바")}
          aria-pressed={leftOpen}
          onClick={() => setPanels({ leftOpen: !leftOpen })}
        >
          <PanelIcon side="left" open={leftOpen} />
        </button>
        <button className="icon-btn" title={tx("이전 노트 (Alt+←)")} aria-label={tx("이전 노트")} disabled={!canBack} onClick={goBack}>
          <Icon name="back" />
        </button>
        <button className="icon-btn" title={tx("다음 노트 (Alt+→)")} aria-label={tx("다음 노트")} disabled={!canForward} onClick={goForward}>
          <Icon name="forward" />
        </button>
        <VaultMenu name={vault?.name ?? ""} root={vault?.root ?? ""} />
        <nav className="crumbs">
          {crumbs.map((c, i) => (
            <span key={i}>
              {i > 0 && <Icon name="forward" className="ui-icon sep" />}
              {i === crumbs.length - 1 ? c.replace(/\.md$/i, "") : c}
            </span>
          ))}
        </nav>
        <span className="spacer" />
        {/* Until the folders exist, offer to create them. Today's journal is Ctrl+Shift+D or the palette. */}
        {!preset && (
          <button
            className="btn ghost small"
            onClick={() => void useApp.getState().applyPreset()}
            title={tx("PARA(프로젝트·영역·자료·보관) 폴더와 템플릿을 만듭니다")}
          >
            {tx("기본 구조 만들기")}
          </button>
        )}
        <BackupButton root={vault?.root ?? ""} />
        <button className="btn ghost small" onClick={() => setModal("quickMemo")} title={tx("Ctrl+Shift+N · 다른 프로그램을 쓰는 중에는 Ctrl+Alt+N")}>
          {tx("빠른 메모")}
        </button>
        <WebMenu />
        <button className="icon-btn" title={tx("명령 팔레트 (Ctrl+P)")} aria-label={tx("명령 팔레트")} onClick={() => setModal("palette")}>
          <Icon name="command" />
        </button>
        {lockOn && (
          <button className="icon-btn" title={tx("지금 잠그기 (Ctrl+Alt+L)")} aria-label={tx("지금 잠그기")} onClick={() => void api.lockNow()}>
            <Icon name="lock" />
          </button>
        )}
        <button className="icon-btn" title={tx("설정 (Ctrl+,)")} aria-label={tx("설정")} onClick={() => setModal("settings")}>
          <Icon name="settings" />
        </button>
        <button
          className="icon-btn"
          title={rightOpen ? tx("오른쪽 패널 닫기 (Ctrl+Shift+\\)") : tx("오른쪽 패널 열기 (Ctrl+Shift+\\)")}
          aria-label={tx("오른쪽 패널")}
          aria-pressed={rightOpen}
          onClick={() => setPanels({ rightOpen: !rightOpen })}
        >
          <PanelIcon side="right" open={rightOpen} />
        </button>
      </header>
      <div className="body">
        {leftOpen && (
          <aside className="sidebar">
            <div className="side-tabs" role="tablist">
              <button role="tab" className={sidebarTab === "files" ? "on" : ""} onClick={() => setSidebarTab("files")}>
                {tx("파일")}
              </button>
              <button role="tab" className={sidebarTab === "search" ? "on" : ""} onClick={focusSearch} title="Ctrl+Shift+F">
                {tx("검색")}
              </button>
              <button role="tab" className={sidebarTab === "tasks" ? "on" : ""} onClick={() => setSidebarTab("tasks")}>
                {tx("할 일")}
              </button>
              {preset && (
                <button role="tab" className={sidebarTab === "ideas" ? "on" : ""} onClick={() => setSidebarTab("ideas")}>
                  {tx("아이디어")}
                </button>
              )}
            </div>
            <AreaBoundary resetKey={sidebarTab}>
              {sidebarTab === "search" ? (
                <SearchPanel />
              ) : sidebarTab === "tasks" ? (
                <TaskList />
              ) : sidebarTab === "ideas" && preset ? (
                <IdeaBoard />
              ) : (
                <Explorer />
              )}
            </AreaBoundary>
            <PanelResizer side="left" />
          </aside>
        )}
        <main className="center">
          <div className="pane">
            <AreaBoundary>
              <TabBar />
            </AreaBoundary>
            {/* Opening another note, board, PDF or folder view tries a failed area again (P6). */}
            <AreaBoundary resetKey={`${canvasView}\n${pdfView?.path}\n${tableView}\n${openPath}`}>
              {canvasView ? (
                <Suspense fallback={null}>
                  <CanvasView key={canvasView} path={canvasView} />
                </Suspense>
              ) : pdfView ? (
                <Suspense fallback={null}>
                  <PdfView key={pdfView.path} path={pdfView.path} page={pdfView.page} seq={pdfView.seq} />
                </Suspense>
              ) : tableView !== null ? (
                <FolderView key={tableView} folder={tableView} />
              ) : openPath ? (
                <Editor key={openPath} path={openPath} />
              ) : (
                <div className="empty">
                  <p>{tx("열린 노트가 없습니다.")}</p>
                  <button className="btn primary" onClick={() => setModal("template")}>
                    {tx("새 노트 (Ctrl+N)")}
                  </button>
                  {!preset && (
                    <p className="muted small">
                      {tx("PARA(프로젝트·영역·자료·보관) 폴더와 템플릿이 필요하면")}{" "}
                      <button className="link-btn" onClick={() => void useApp.getState().applyPreset()}>
                        {tx("기본 구조 만들기")}
                      </button>
                    </p>
                  )}
                </div>
              )}
            </AreaBoundary>
          </div>
          {splitPath && (
            <AreaBoundary resetKey={splitPath}>
              <SplitPane path={splitPath} />
            </AreaBoundary>
          )}
        </main>
        {rightOpen && (
          <aside className="rightpanel">
            <PanelResizer side="right" />
            {/* Note info on top, the AI assistant always below it (SCR-18). */}
            <div className="info-scroll">
              <AreaBoundary resetKey={openPath}>
                {openPath && <PropertiesPanel />}
                <OutlinePanel />
                <Backlinks />
                <HistoryPanel />
              </AreaBoundary>
              <AreaBoundary>
                <PluginPanels />
              </AreaBoundary>
            </div>
            <div className="ai-dock">
              <AreaBoundary>
                <AiPanel />
              </AreaBoundary>
            </div>
          </aside>
        )}
      </div>
      <RelocateDialog />
      <QuickOpen />
      <CommandPalette />
      <QuickMemo />
      <TemplatePicker />
      {/* Mounted only while open, so their code loads on first use. */}
      <AreaBoundary resetKey={modal}>
        <Suspense fallback={null}>
          {modal === "settings" && <Settings />}
          {modal === "deleted" && <DeletedNotes />}
          {modal === "mdHelp" && <MarkdownHelp />}
          {modal === "manual" && <UserManual />}
          {modal === "clip" && <WebClip />}
          {modal === "linkCandidates" && <LinkCandidates />}
          {versionView && <VersionView />}
        </Suspense>
      </AreaBoundary>
      <AiSendConfirm />
      <AiPreview />
      <AiEdits />
    </div>
    </div>
  );
}
