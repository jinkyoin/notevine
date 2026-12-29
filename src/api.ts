// Typed wrappers for the Tauri commands in src-tauri/src/commands.rs.
// Keep names and argument shapes in sync with the Rust side.
import { Channel, invoke } from "@tauri-apps/api/core";
import { tx } from "./i18n";

export type EntryKind = "folder" | "note" | "file";

export interface TreeNode {
  path: string; // vault-relative, "/" separators
  name: string;
  kind: EntryKind;
  mtime: number; // ms since epoch
  children?: TreeNode[];
}

export type DriveKind = "onedrive" | "google";

export interface VaultInfo {
  root: string;
  name: string;
  /** Set when the note folder is inside a cloud drive folder. */
  drive: DriveKind | null;
  /** Folder holding the history and search index: `.app`, or this PC for a drive folder. */
  store_dir: string;
  /** Kept on this PC, not in the note folder's `.app`. */
  store_on_this_pc: boolean;
  /** The earlier history could not be moved off the drive. */
  store_warning: string | null;
}

/** A drive folder on this PC. */
export interface DriveRoot {
  kind: DriveKind;
  name: string;
  root: string;
  /** Where the folder picker starts. */
  start: string;
}

/** A copy the drive's app made when two PCs changed a note at once. */
export interface DriveConflict {
  copy: string;
  original: string;
}

export interface RecentVault {
  path: string;
  name: string;
  opened_at: number;
}

/** A note folder on the rail at the window's left edge (FR-VLT-07). */
export interface RailEntry {
  path: string;
  name: string;
}

/** The rail in order, and the folder shown last (opened at the next start). */
export interface RailFile {
  entries: RailEntry[];
  active: string | null;
}

export interface VersionMeta {
  id: number;
  path: string;
  started_at: number;
  saved_at: number;
  size: number;
  origin: "app" | "external" | "restore" | "mcp";
}

export interface SaveOutcome {
  /** Saved, but the history snapshot or index update failed. */
  warning: string | null;
  /** Another program changed the file; the editor's text was saved to this path instead. */
  conflict: string | null;
  /** The note was renamed or moved to this path while this save waited; the text went to the conflict copy beside it. */
  moved: string | null;
}

/** Where a board save went (save_canvas). */
export interface BoardSaved {
  /** The board's own path, or a conflict copy. */
  path: string;
  /** `path` is a copy: the board was renamed or moved while the save waited, or its file changed since `base`. */
  conflict: boolean;
  /** The conflict is a rename or move; the copy is beside the board's new path. */
  moved?: boolean;
}

export interface VaultChanged {
  changed: string[];
  external: string[];
}

/** A folder's notes with their properties (FR-PRP-05). */
export interface FolderTable {
  /** Property keys, the most used first. */
  columns: string[];
  rows: { path: string; title: string; mtime: number; props: Record<string, string> }[];
}

/** A condition of a ```query block, for the index (query_table, FR-PRP-07). */
export type TableCondOp = "eq" | "ne" | "contains" | "empty" | "filled" | "gt" | "ge" | "lt" | "le";
export interface TableCond {
  /** A property, or "\u0000title" / "\u0000mtime" (value in ms) / "\u0000folder". */
  key: string;
  op: TableCondOp;
  value: string;
}
export interface TableQuery {
  text: string[];
  tags: string[];
  folders: string[];
  exclude: string[];
  conds: TableCond[];
  sort: { key: string; desc: boolean }[];
  limit: number;
}
/** The matching notes (at most `limit`, up to 500) and how many matched in all. */
export interface TableResult {
  rows: FolderTable["rows"];
  total: number;
  took_ms: number;
}

/** Notes of a folder and the links between them; edges index into `nodes`. */
export interface LinkGraph {
  nodes: { path: string; title: string }[];
  edges: [number, number][];
}

export interface NoteRef {
  path: string;
  title: string;
  /** Other names from the `aliases` property (absent when none). */
  aliases?: string[];
}

/** Where another note writes this note's name or alias as plain text (SCR-07). */
export interface Mention {
  path: string;
  title: string;
  line: number;
  /** Byte offset in the line; with `text`, how the backend finds it again. */
  at: number;
  text: string;
  /** What it becomes: `[[KYWA]]` or `[[정식이름|KYWA]]`. */
  link: string;
  before: string;
  after: string;
}

export interface Mentions {
  items: Mention[];
  total: number;
  took_ms: number;
}

export interface Linked {
  linked: number;
  skipped: number;
  notes: string[];
  /** The text written to each of `notes`. */
  texts: string[];
  failed: string[];
}

/** An open note's text with mentions linked (`linkMentionsText`); nothing written. */
export interface PlannedLinks {
  text: string;
  linked: number;
  skipped: number;
}

export interface Backlink {
  path: string;
  title: string;
  line: number;
  context: string;
}

/** A note whose links a rename/move would rewrite. */
export interface LinkChange {
  path: string;
  title: string;
  count: number;
}

export interface PropFilter {
  key: string;
  op: "eq" | "ne" | "contains" | "empty";
  value: string | null;
}

export interface DateFilter {
  field: "created" | "modified";
  from: number | null;
  to: number | null;
}

export interface SearchQuery {
  text: string[];
  tags: string[];
  props: PropFilter[];
  date?: DateFilter | null;
  limit?: number;
}

export interface SearchHit {
  path: string;
  title: string;
  mtime: number;
  parts: { text: string; hit: boolean }[];
  line: number | null;
}

export interface SearchResult {
  hits: SearchHit[];
  total: number;
  took_ms: number;
}

/** A PDF as last seen on disk. */
export interface PdfFile {
  path: string;
  mtime: number;
  size: number;
}

/** What PDF search knows of the note folder's PDFs (FR-SRC-08). */
export interface PdfScan {
  total: number;
  /** New or changed since their text was read. */
  pending: PdfFile[];
  /** Read, but without text (scans). */
  empty: string[];
  /** Only in OneDrive: not downloaded for the search. */
  online_only: string[];
}

export interface PdfHit {
  path: string;
  /** 1-based. */
  page: number;
  /** The sentence around the match. */
  parts: { text: string; hit: boolean }[];
}

export interface PdfSearchResult {
  hits: PdfHit[];
  /** Pages that match; `shown` of them are in `hits`. */
  total: number;
  shown: number;
  took_ms: number;
}

export interface VaultConfig {
  preset_enabled: boolean;
  inbox_folder: string;
  /** PARA (Tiago Forte): Projects, Areas, Resources, Archives. */
  project_folder: string;
  area_folder: string;
  resource_folder: string;
  archive_folder: string;
  journal_folder: string;
  idea_folder: string;
  research_folder: string;
  template_folder: string;
  attachment_folder: string;
  journal_path: string;
  idea_statuses: string[];
  link_click: "ctrl" | "click";
  update_links_on_rename: boolean;
  autosave_ms: number;
  theme: "system" | "light" | "dark";
  language: "ko" | "en";
  /** Folder path → color of its name in the file tree; what is inside takes it too. */
  folder_colors: Record<string, string>;
  /** Named searches shown in the search panel (FR-SRC-06). */
  saved_searches: SavedSearch[];
  /** History older than this many days keeps one version per note per day; 0 = off (FR-HIS-08). */
  history_thin_days: number;
  /** History older than this many days is removed (each note's newest stays); 0 = off. */
  history_delete_days: number;
  /** Command id → shortcut ("" = none) replacing the built-in one (FR-UI-05). */
  keybindings: Record<string, string>;
  /** How the AI should answer in this note folder, added to every AI request. */
  ai_instructions: string;
  /** Callout types the user added to the format bar's list (FR-EDT-09). */
  callout_types: CustomCallout[];
}

export interface CustomCallout {
  /** Written in notes: `[!일정]`. */
  name: string;
  /** One character; "" = the first one of the name. */
  icon: string;
  /** `#rrggbb`, one of FOLDER_COLORS. */
  color: string;
}

/** What this PC's user allowed the open vault to do; kept outside the vault, which can't grant it. */
/** What AI tools may do with this vault through `notevine --mcp` (src-tauri/src/mcp.rs). */
export interface McpGrant {
  enabled: boolean;
  /** Creating and changing notes too; counts only while enabled. */
  write: boolean;
  /** Vault-relative folders AI tools never see. */
  excluded: string[];
}

export interface McpActivity {
  /** ms since epoch */
  at: number;
  vault: string;
  tool: string;
  target: string;
  ok: boolean;
}

export interface McpStatus {
  grant: McpGrant;
  /** This app's executable, for the connection commands. */
  exe: string;
  vault: string;
  /** Newest first. */
  activity: McpActivity[];
}

export interface DeviceTrust {
  /** Git may run in the vault's existing `.git`. */
  git: boolean;
  /** Back up to Git every this many minutes when something changed; 0 = only by hand. */
  backup_minutes: number;
  /** Apply `.app/custom.css` on top of the app's styles (FR-UI-05). */
  custom_css: boolean;
}

/** The vault as a Git repository (backup). */
export interface BackupStatus {
  git: boolean;
  repo: boolean;
  /** The user allowed Git to run in it on this PC; until then the rest stays empty. */
  trusted: boolean;
  branch: string | null;
  remote: string | null;
  changed: number;
  ahead: number;
  behind: number;
  last_at: number | null;
  last_message: string | null;
  /** The repository's files are stored encrypted (Git backup encryption). */
  encrypted: boolean;
  /** This PC holds the key that matches the encrypted repository. */
  key_ok: boolean;
  /** Why backups can't run now (no matching key, or Git can't read the vault). */
  problem: string | null;
}

/** The encryption key kept on this PC. */
export interface CryptKeyStatus {
  has_key: boolean;
  key_id: string | null;
}

export interface BackupResult {
  committed: boolean;
  files: number;
  pushed: boolean;
  pulled: boolean;
  remote_missing: boolean;
  /** 두 PC가 같은 곳을 고친 노트: 이 PC 글은 노트에 두고, 다른 PC 글을 넣은 사본 경로 */
  conflict_copies: string[];
}

export type PluginPermission = "read" | "write" | "network" | "theme";

/** An installed plugin; `error` says why it can't be used. */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  author: string;
  permissions: PluginPermission[];
  error: string | null;
  /** The permissions it runs with; null = off. */
  granted: PluginPermission[] | null;
  /** It was on, but its code or manifest changed since: needs turning on again. */
  changed: boolean;
  /** Installed for every note folder, not only in this one's `.app/plugins`. */
  common: boolean;
}

/** App lock (NFR-SEC-04). "broken": the settings file can't be read, so the app stays locked. */
export type LockMode = "off" | "hello" | "password" | "broken";
export type LockReason = "start" | "manual" | "idle" | "session" | "sleep";
export interface LockStatus {
  mode: LockMode;
  locked: boolean;
  reason: LockReason | null;
  /** Grows with every new lock. */
  epoch: number;
  /** The Windows session is locked or disconnected. */
  away: boolean;
  idle_minutes: number;
}
export type HelloOutcome = "ok" | "cancelled" | "unavailable" | "failed";
export type ChangeOutcome = { status: "ok" | "wrong" | "cancelled" | "unavailable" | "failed" } | { status: "wait"; seconds: number };
export interface LockChange {
  mode?: LockMode;
  /** The new password. */
  password?: string;
  idle_minutes?: number;
}

/** App-wide settings (not per vault). */
export interface AppSettings {
  /** Closing the window keeps Notevine in the tray. */
  tray: boolean;
  /** Ollama's address on this PC; "" = http://127.0.0.1:11434. */
  ollama_url: string;
  /** Windows starts Notevine (into the tray) at sign-in. */
  autostart: boolean;
  /** Look for a new version at start-up; off until the user turns it on. */
  update_check: boolean;
}

export interface HistoryStats {
  versions: number;
  notes: number;
  stored_bytes: number;
  file_bytes: number;
  oldest: number | null;
}

export interface SavedSearch {
  name: string;
  /** Search box text, in its syntax (#태그 status:검토 ...). */
  text: string;
  /** Conditions added with ＋ 조건. */
  filters: PropFilter[];
  date_field: DateFilter["field"];
  range: "all" | "today" | "7d" | "30d";
}

export interface PresetResult {
  created_folders: string[];
  created_templates: string[];
  /** "_안내.md" notes that explain each PARA folder. */
  created_guides: string[];
  skipped: string[];
}

export interface TemplateRef {
  path: string;
  title: string;
  preview: string;
  folder: string | null;
}

export interface IdeaItem {
  path: string;
  title: string;
  status: string;
  mtime: number;
}

/** A task box in some note (FR-PRS-09). */
export interface TaskItem {
  path: string;
  title: string;
  /** 1-based line in the whole note. */
  line: number;
  done: boolean;
  text: string;
  /** YYYY-MM-DD after 📅, or null. */
  due: string | null;
  mtime: number;
}

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
  old_no: number | null;
  new_no: number | null;
}

export interface DeletedNote {
  path: string;
  title: string;
  last_saved_at: number;
  versions: number;
}

export interface AiProvider {
  id: "claude" | "codex" | "anthropic" | "openai" | "ollama";
  name: string;
  available: boolean;
  version: string | null;
  logged_in: boolean | null;
  detail: string | null;
}

export interface ContextNote {
  path: string;
  title: string;
  snippet: string;
  chars: number;
  /** Matched well enough to be offered checked. */
  relevant: boolean;
}

export type AiEvent =
  | { kind: "started"; model: string | null }
  | { kind: "delta"; text: string }
  | { kind: "notice"; message: string }
  | { kind: "progress"; message: string }
  | { kind: "done"; text: string; cost_usd: number | null }
  | { kind: "error"; message: string };

export interface AppError {
  code: string;
  message: string;
}

/** Backend errors whose wording the screen language decides; the detail after ": " is kept. */
const ERROR_TEXT: Record<string, () => string> = {
  no_vault: () => tx("노트 폴더가 열려 있지 않습니다"),
  not_a_directory: () => tx("폴더를 찾을 수 없습니다"),
  not_found: () => tx("파일이나 폴더를 찾을 수 없습니다"),
  already_exists: () => tx("같은 이름이 이미 있습니다"),
  invalid_name: () => tx("사용할 수 없는 이름입니다"),
  outside_vault: () => tx("노트 폴더 밖의 경로는 사용할 수 없습니다"),
  vault_changed: () => tx("노트 폴더가 바뀌어 넣지 않았습니다"),
  trash: () => tx("휴지통으로 옮기지 못했습니다"),
  remote_stalled: () => tx("원격 저장소가 3분 동안 응답하지 않아 연결을 끊었습니다. 인터넷 연결과 서버 상태를 확인한 뒤 다시 시도하세요"),
  login_timeout: () => tx("원격 저장소 로그인을 10분 동안 마치지 않아 멈췄습니다. 다시 시도해 로그인 창에서 로그인하세요"),
  cloud_file: () => tx("드라이브에서 파일을 받지 못했습니다. 인터넷 연결과 드라이브 앱을 확인하세요"),
};

export function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) {
    const { code, message } = e as AppError;
    const text = ERROR_TEXT[code];
    if (!text) return String(message);
    const at = String(message).indexOf(": ");
    return at < 0 ? text() : `${text()}: ${String(message).slice(at + 2)}`;
  }
  return String(e);
}

/** Where a file handed over by Windows belongs (FR-VLT-10). */
export interface NoteFile {
  root: string;
  rel: string;
  in_vault: boolean;
}

export const api = {
  openVault: (path: string) => invoke<VaultInfo>("open_vault", { path }),
  closeVault: () => invoke<void>("close_vault"),
  installedDrives: () => invoke<DriveRoot[]>("installed_drives"),
  driveConflicts: () => invoke<DriveConflict[]>("drive_conflicts"),
  recentVaults: () => invoke<RecentVault[]>("recent_vaults"),
  folderExists: (path: string) => invoke<boolean>("folder_exists", { path }),
  takeOpenedFile: () => invoke<string | null>("take_opened_file"),
  startedWithFile: () => invoke<boolean>("started_with_file"),
  locateNoteFile: (path: string) => invoke<NoteFile | null>("locate_note_file", { path }),
  forgetVault: (path: string) => invoke<void>("forget_vault", { path }),
  /** null before the rail was ever saved (the first run after the update). */
  railList: () => invoke<RailFile | null>("rail_list"),
  railAdd: (path: string, name: string) => invoke<RailFile>("rail_add", { path, name }),
  railRemove: (path: string) => invoke<RailFile>("rail_remove", { path }),
  railMove: (path: string, delta: number) => invoke<RailFile>("rail_move", { path, delta }),
  railSetActive: (path: string) => invoke<void>("rail_set_active", { path }),
  listTree: () => invoke<TreeNode[]>("list_tree"),
  readNote: (path: string) => invoke<string>("read_note", { path }),
  /** FR-EXP-01: the window as printed (src/lib/printNote.css), saved as an A4 PDF at `path` (absolute, *.pdf). */
  printToPdf: (path: string) => invoke<void>("print_to_pdf", { path }),
  writeNote: (path: string, content: string, force = false) =>
    invoke<SaveOutcome>("write_note", { path, content, force }),
  getWorkspace: () => invoke<{ open_path: string | null; tabs?: string[] }>("get_workspace"),
  setWorkspace: (openPath: string | null, tabs: string[]) => invoke<void>("set_workspace", { openPath, tabs }),
  listVersions: (path: string) => invoke<VersionMeta[]>("list_versions", { path }),
  versionContent: (id: number) => invoke<string>("version_content", { id }),
  historyStats: () => invoke<HistoryStats>("history_stats"),
  /** Applies the history policy; `dryRun` only counts. Returns versions removed. */
  pruneHistory: (dryRun: boolean) => invoke<number>("prune_history", { dryRun }),
  /** [path, text] of `.app/custom.css`; `create` makes a missing one with a short guide. */
  appSettings: () => invoke<AppSettings>("app_settings"),
  lockStatus: () => invoke<LockStatus>("lock_status"),
  lockNow: () => invoke<void>("lock_now"),
  /** 0 right, -1 wrong, n > 0: wait n seconds. */
  lockUnlockPassword: (password: string) => invoke<number>("lock_unlock_password", { password }),
  lockUnlockHello: (message: string) => invoke<HelloOutcome>("lock_unlock_hello", { message }),
  /** `proof`: the current password, when the lock is a password. */
  lockChange: (change: LockChange, proof: string | null, message: string) =>
    invoke<ChangeOutcome>("lock_change", { change, proof, message }),
  lockPainted: () => invoke<void>("lock_painted"),
  /** Downloads a web page (http/https only) for clipping; `url` is where it ended up. */
  fetchPage: (url: string) => invoke<{ url: string; html: string }>("fetch_page", { url }),
  setTray: (on: boolean) => invoke<void>("set_tray", { on }),
  setAutostart: (on: boolean) => invoke<void>("set_autostart", { on }),
  setUpdateCheck: (on: boolean) => invoke<void>("set_update_check", { on }),
  customCss: (create: boolean) => invoke<[string, string]>("custom_css", { create }),
  createNote: (dir: string, name?: string, content?: string) =>
    invoke<string>("create_note", { dir, name: name ?? null, content: content ?? null }),
  createFolder: (parent: string, name: string) => invoke<string>("create_folder", { parent, name }),
  renameEntry: (path: string, newName: string, updateLinks = true) =>
    invoke<string>("rename_entry", { path, newName, updateLinks }),
  moveEntry: (path: string, newParent: string, updateLinks = true) =>
    invoke<string>("move_entry", { path, newParent, updateLinks }),
  previewRename: (path: string, newName: string) => invoke<LinkChange[]>("preview_rename", { path, newName }),
  previewMove: (path: string, newParent: string) => invoke<LinkChange[]>("preview_move", { path, newParent }),
  listNotes: () => invoke<NoteRef[]>("list_notes"),
  rebuildIndex: () => invoke<number>("rebuild_index"),
  resolveLink: (target: string) => invoke<string | null>("resolve_link", { target }),
  backlinks: (path: string) => invoke<Backlink[]>("backlinks", { path }),
  unlinkedMentions: (path: string, withShort: boolean) => invoke<Mentions>("unlinked_mentions", { path, withShort }),
  /** `root`: the note folder the list was made in; refused (`vault_changed`, nothing written) if another is open now. */
  linkMentions: (root: string, path: string, items: Pick<Mention, "path" | "line" | "at" | "text">[], withShort: boolean) =>
    invoke<Linked>("link_mentions", { root, path, items, withShort }),
  /** For a note open in an editor: `text` (the editor's) with the mentions linked. Nothing is written. */
  linkMentionsText: (root: string, path: string, text: string, items: Pick<Mention, "path" | "line" | "at" | "text">[], withShort: boolean) =>
    invoke<PlannedLinks>("link_mentions_text", { root, path, text, items, withShort }),
  search: (query: SearchQuery) => invoke<SearchResult>("search", { query }),
  /** FR-SRC-08: which PDFs of the note folder still need their text read. `root` as in `linkMentions`. */
  pdfScan: (root: string) => invoke<PdfScan>("pdf_scan", { root }),
  /** Keeps a PDF's text on this PC, one entry per page. False when the file changed meanwhile. */
  pdfPutText: (root: string, file: PdfFile, pages: string[]) => invoke<boolean>("pdf_put_text", { root, ...file, pages }),
  pdfSearch: (root: string, terms: string[]) => invoke<PdfSearchResult>("pdf_search", { root, terms }),
  propertyKeys: () => invoke<string[]>("property_keys"),
  folderTable: (folder: string) => invoke<FolderTable>("folder_table", { folder }),
  queryTable: (query: TableQuery) => invoke<TableResult>("query_table", { query }),
  linkGraph: (folder: string) => invoke<LinkGraph>("link_graph", { folder }),
  propertyValues: (key: string) => invoke<string[]>("property_values", { key }),
  allTags: () => invoke<{ tag: string; count: number }[]>("all_tags"),
  noteTags: (path: string) => invoke<string[]>("note_tags", { path }),
  getConfig: () => invoke<VaultConfig>("get_config"),
  setConfig: (config: VaultConfig) => invoke<void>("set_config", { config }),
  applyPreset: () => invoke<PresetResult>("apply_preset"),
  listTemplates: () => invoke<TemplateRef[]>("list_templates"),
  createFromTemplate: (dir: string, name: string | null, template: string | null) =>
    invoke<string>("create_from_template", { dir, name, template }),
  /** A template's text with its variables filled in for a note named `title`. */
  renderTemplate: (template: string, title: string) => invoke<string>("render_template_text", { template, title }),
  openTodayJournal: () => invoke<string>("open_today_journal"),
  /** The journal of a day (YYYY-MM-DD), created from the template when missing. */
  openJournalOn: (date: string) => invoke<string>("open_journal_on", { date }),
  quickMemo: (text: string, title: string | null) => invoke<string>("quick_memo", { text, title }),
  /** PARA project folder + overview note; returns the note's path. */
  createProject: (name: string) => invoke<string>("create_project", { name }),
  ideas: () => invoke<IdeaItem[]>("ideas"),
  tasks: (withDone: boolean) => invoke<TaskItem[]>("tasks", { withDone }),
  restoreVersion: (path: string, id: number) => invoke<void>("restore_version", { path, id }),
  versionDiff: (path: string, fromId: number | null, toId: number | null) =>
    invoke<DiffLine[]>("version_diff", { path, fromId, toId }),
  deletedNotes: () => invoke<DeletedNote[]>("deleted_notes"),
  importAttachment: (src: string, folder: string) => invoke<string>("import_attachment", { src, folder }),
  saveAttachment: (name: string, data: Uint8Array, folder: string) =>
    invoke<string>("save_attachment", { name, data: Array.from(data), folder }),
  saveWebImage: (url: string, pageUrl: string, folder: string) => invoke<string>("save_web_image", { url, pageUrl, folder }),
  /** A web picture the user chose, saved as an attachment (FR-ATT-06). `allowHttp` only after asking; `root` is the note folder it was asked in. */
  fetchWebImage: (url: string, folder: string, allowHttp: boolean, root: string) =>
    invoke<string>("fetch_web_image", { url, folder, allowHttp, root }),
  resolveAttachment: (target: string, from: string) => invoke<string | null>("resolve_attachment", { target, from }),
  attachmentPath: (path: string) => invoke<string>("attachment_path", { path }),
  /** `refresh` probes the CLIs again instead of using the minute-long cache. */
  aiProviders: (refresh = false) => invoke<AiProvider[]>("ai_providers", { refresh }),
  /** Opens the CLI's own login window; resolves with the provider's state once it closes. */
  aiLogin: (provider: string) => invoke<AiProvider>("ai_login", { provider }),
  /** Saves an API key in the Windows Credential Manager; "" removes it (FR-AI-07). */
  aiSetKey: (provider: string, key: string) => invoke<void>("ai_set_key", { provider, key }),
  /** Models an API provider or Ollama offers. */
  aiModels: (provider: string) => invoke<string[]>("ai_models", { provider }),
  setOllamaUrl: (url: string) => invoke<void>("set_ollama_url", { url }),
  aiContext: (question: string, limit = 8) =>
    invoke<{ notes: ContextNote[]; private_excluded: string[] }>("ai_context", { question, limit }),
  /** The given notes that carry #비공개 (never sent to AI). */
  aiPrivateNotes: (paths: string[]) => invoke<string[]>("ai_private_notes", { paths }),
  /** Text of a non-note file (text, Office, hwpx) to send to AI. PDFs are read in the UI. */
  aiFileText: (path: string) => invoke<string>("ai_file_text", { path }),
  /** Starts an AI run; events arrive on `onEvent`. Resolves once the CLI has been started. */
  aiRun: (
    requestId: string,
    provider: string,
    system: string,
    prompt: string,
    notes: string[],
    files: { path: string; text: string }[],
    model: string | null,
    web: boolean,
    onEvent: (e: AiEvent) => void,
  ) => {
    const ch = new Channel<AiEvent>();
    ch.onmessage = onEvent;
    return invoke<void>("ai_run", { requestId, provider, system, prompt, notes, files, model, web, onEvent: ch });
  },
  aiCancel: (requestId: string) => invoke<boolean>("ai_cancel", { requestId }),
  /** Makes an empty `.canvas` board in `dir`; returns its path. */
  /** A new board; with `content`, holding it from the start (never left empty). */
  createCanvas: (dir: string, name?: string, content?: string) =>
    invoke<string>("create_canvas", { dir, name: name ?? null, content: content ?? null }),
  /** `base`: the file's text the board was made from. A file holding anything else is left alone. */
  saveCanvas: (path: string, content: string, base: string | null) => invoke<BoardSaved>("save_canvas", { path, content, base }),
  mcpStatus: () => invoke<McpStatus>("mcp_status"),
  setMcp: (g: McpGrant) => invoke<McpStatus>("set_mcp", { enabled: g.enabled, write: g.write, excluded: g.excluded }),
  deviceTrust: () => invoke<DeviceTrust>("device_trust"),
  setBackupMinutes: (minutes: number) => invoke<DeviceTrust>("set_backup_minutes", { minutes }),
  setCustomCss: (on: boolean) => invoke<DeviceTrust>("set_custom_css", { on }),
  backupStatus: () => invoke<BackupStatus>("backup_status"),
  /** Allows Git in the `.git` that was already in this folder. */
  backupTrust: () => invoke<BackupStatus>("backup_trust"),
  backupInit: () => invoke<void>("backup_init"),
  /** "" removes the remote. */
  backupSetRemote: (url: string) => invoke<void>("backup_set_remote", { url }),
  backupNow: (message: string) => invoke<BackupResult>("backup_now", { message }),
  cryptKeyStatus: () => invoke<CryptKeyStatus>("crypt_key_status"),
  /** Makes this PC's key; returns its recovery code. Fails when a key already exists. */
  cryptCreateKey: () => invoke<string>("crypt_create_key"),
  cryptShowRecoveryCode: () => invoke<string>("crypt_show_recovery_code"),
  /** Returns the key id. Fails when a different key already exists. */
  cryptImportKey: (code: string) => invoke<string>("crypt_import_key", { code }),
  /** Starts a new encrypted repository; returns the folder the old `.git` was moved to, or null. */
  backupEnableEncryption: () => invoke<string | null>("backup_enable_encryption"),
  /** Clones `url` into `dest` (an absolute path to a new or empty folder); returns the path to open. */
  backupClone: (url: string, dest: string) => invoke<string>("backup_clone", { url, dest }),
  listPlugins: () => invoke<PluginInfo[]>("list_plugins"),
  pluginSource: (id: string) => invoke<string>("plugin_source", { id }),
  /** Turns a plugin on, for its code as it is now, or off. */
  setPluginGrant: (id: string, on: boolean) => invoke<void>("set_plugin_grant", { id, on }),
  /** The common plugin folder as an absolute path (made if missing). */
  pluginsFolder: () => invoke<string>("plugins_folder"),
  /** Puts the app's own plugins in the common folder. */
  createSamplePlugins: () => invoke<void>("create_sample_plugins"),
  deleteEntry: (path: string) => invoke<void>("delete_entry", { path }),
  revealEntry: (path: string) => invoke<string>("reveal_entry", { path }),
};
