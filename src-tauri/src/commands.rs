//! Tauri commands. The TypeScript side mirrors these in `src/api.ts`;
//! keep names and argument shapes in sync.

use std::path::Path;
use std::sync::{Condvar, Mutex, MutexGuard};

use tauri::{AppHandle, Emitter, Manager, State};

use crate::drive::{self, DriveConflict, DriveRoot};
use crate::error::{AppError, AppResult};
use crate::history::VersionMeta;
use crate::index::Index;
use crate::index::NoteRef;
use crate::paths::{name_key, normalize_rel};
use crate::rail::RailFile;
use crate::recent::{RecentStore, RecentVault};
use crate::search::{SearchQuery, SearchResult, TagCount};
use crate::vault::{Backlink, LinkChange, SaveBase, SaveOutcome, TreeNode, Vault, VaultInfo, Workspace, under};
use crate::watcher::{self, VaultWatcher};

pub struct AppState {
    pub vault: Mutex<Option<Vault>>,
    pub watcher: Mutex<Option<VaultWatcher>>,
    pub recent: RecentStore,
    pub rail: crate::rail::RailStore,
    pub settings: crate::tray::SettingsStore,
    pub trust: crate::trust::TrustStore,
    /// Plugins installed for every note folder (FR-EXT-02).
    pub plugins: std::path::PathBuf,
    /// Held for a whole `open_vault`, so two opens can't leave one folder's vault with
    /// another's watcher.
    pub opening: Mutex<()>,
    /// The note Windows asked this app to open, until the page takes it (FR-VLT-10).
    pub opened_file: Mutex<Option<String>>,
    /// Whether this run began with such a note: the last note folder doesn't reopen then.
    pub started_with_file: bool,
}

pub(crate) fn with_vault<T>(state: &State<AppState>, f: impl FnOnce(&Vault) -> AppResult<T>) -> AppResult<T> {
    let guard = state.vault.lock().expect("vault lock poisoned");
    let v = guard.as_ref().ok_or(AppError::NoVault)?;
    f(v)
}

/// What a command changes or needs unchanged, for its place in [`Turns`].
pub(crate) enum Scope {
    /// One note ([`Scope::note`]).
    Note(String),
    /// A note that doesn't exist yet.
    New,
    /// Files and folders another program changed ([`Turns::enter_ready`]).
    Changed(Vec<String>),
    /// Any note: a rename, move or delete, and opening or closing a folder.
    All,
}

impl Scope {
    /// The file behind `path`, however the path is written.
    fn note(path: &str) -> Self {
        Scope::Note(name_key(&normalize_rel(path)))
    }

    fn meets(&self, other: &Scope) -> bool {
        match (self, other) {
            (Scope::All, _) | (_, Scope::All) => true,
            (Scope::Note(a), Scope::Note(b)) => a == b,
            (Scope::Note(a), Scope::Changed(b)) | (Scope::Changed(b), Scope::Note(a)) => b.iter().any(|b| under(a, b)),
            _ => false,
        }
    }
}

/// Lets commands about the same note run in the order they came, also while one has let the
/// vault go to wait for a held file. A lock alone doesn't: it is free then, and it gives no
/// order to those waiting for it.
///
/// Waiting for a turn can take as long as a held file, so it is never done on the main thread.
/// The turn always comes before the vault: whoever holds the vault never waits for a turn, so
/// the two can't block each other.
pub(crate) struct Turns {
    queue: Mutex<Vec<(u64, Scope)>>,
    left: Condvar,
}

pub(crate) static TURNS: Turns = Turns::new();

/// A command's place in [`Turns`], given up when dropped.
pub(crate) struct Turn<'a> {
    turns: &'a Turns,
    id: u64,
}

impl Turns {
    pub(crate) const fn new() -> Self {
        Self { queue: Mutex::new(Vec::new()), left: Condvar::new() }
    }

    fn queue(&self) -> MutexGuard<'_, Vec<(u64, Scope)>> {
        self.queue.lock().expect("turns lock poisoned")
    }

    #[cfg(test)]
    pub(crate) fn queued(&self) -> usize {
        self.queue().len()
    }

    /// Queues up, and returns once every earlier command that meets `scope` is done. Only
    /// earlier ones are waited for, so two commands never wait for each other.
    fn enter(&self, scope: Scope) -> Turn<'_> {
        let mut queue = self.queue();
        let id = queue.last().map_or(0, |(last, _)| last + 1);
        queue.push((id, scope));
        let blocked = |q: &mut Vec<(u64, Scope)>| {
            let at = q.iter().position(|(i, _)| *i == id).expect("queued above");
            q[..at].iter().any(|(_, s)| s.meets(&q[at].1))
        };
        drop(self.left.wait_while(queue, blocked).expect("turns lock poisoned"));
        Turn { turns: self, id }
    }

    /// The turn of those in `waiting` (path key and what goes with it) that no command is busy
    /// with, taking them out; waits until there is at least one. The rest are not in the queue
    /// yet, so a change that has to wait for one note's save holds up no other note.
    pub(crate) fn enter_ready<T>(&self, waiting: &mut Vec<(String, T)>) -> (Turn<'_>, Vec<T>) {
        let mut queue = self.queue();
        loop {
            let changed = |key: &String| Scope::Changed(vec![key.clone()]);
            let (ready, rest): (Vec<_>, Vec<_>) =
                waiting.drain(..).partition(|(key, _)| !queue.iter().any(|(_, s)| s.meets(&changed(key))));
            *waiting = rest;
            if !ready.is_empty() || waiting.is_empty() {
                let id = queue.last().map_or(0, |(last, _)| last + 1);
                let (keys, ready) = ready.into_iter().unzip();
                queue.push((id, Scope::Changed(keys)));
                return (Turn { turns: self, id }, ready);
            }
            queue = self.left.wait(queue).expect("turns lock poisoned");
        }
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.turns.queue().retain(|(id, _)| *id != self.id);
        self.turns.left.notify_all();
    }
}

pub(crate) type OpenVault = Mutex<Option<Vault>>;

/// Runs `f` on the open vault when its turn comes. While another program holds a file `f`
/// needs, `f` runs again from the start, and the vault is free between the tries
/// ([`drive::retry_released`]): neither the window nor another note waits for that file.
pub(crate) fn in_turn<T>(
    turns: &Turns,
    vault: &OpenVault,
    scope: Scope,
    f: impl FnMut(&Vault) -> AppResult<T>,
) -> AppResult<T> {
    let _turn = turns.enter(scope);
    with_vault_released(vault, f)
}

fn with_vault_released<T>(vault: &OpenVault, mut f: impl FnMut(&Vault) -> AppResult<T>) -> AppResult<T> {
    drive::retry_released(|| {
        let guard = vault.lock().expect("vault lock poisoned");
        f(guard.as_ref().ok_or(AppError::NoVault)?)
    })
}

pub(crate) fn save(turns: &Turns, vault: &OpenVault, path: &str, content: &str, force: bool) -> AppResult<SaveOutcome> {
    let mut base = SaveBase::default();
    in_turn(turns, vault, Scope::note(path), |v| v.save_note_since(path, content, force, &mut base))
}

/// Renames or moves `path` with `f`, which returns the new path, and then points the canvas
/// boards at it. A held board is waited for with the vault free, like a held note; one that
/// can't be changed is left as it is.
fn relocate(
    turns: &Turns,
    vault: &OpenVault,
    path: &str,
    update_links: bool,
    f: impl FnMut(&Vault) -> AppResult<String>,
) -> AppResult<String> {
    let _turn = turns.enter(Scope::All);
    let to = with_vault_released(vault, f)?;
    if update_links {
        let _ = with_vault_released(vault, |v| v.retarget_boards(&normalize_rel(path), &to));
    }
    Ok(to)
}

/// Shows another vault, or none, once the saves that came before have reached the old one.
fn set_vault(turns: &Turns, vault: &OpenVault, next: Option<Vault>) {
    let _turn = turns.enter(Scope::All);
    *vault.lock().expect("vault lock poisoned") = next;
}

/// Off the main thread: a folder on a network or a drive can take a long time to answer.
#[tauri::command(async)]
pub fn open_vault(app: AppHandle, state: State<AppState>, path: String) -> AppResult<VaultInfo> {
    let _opening = state.opening.lock().expect("opening lock poisoned");
    let current = state.vault.lock().expect("vault lock poisoned").as_ref().map(|v| v.root().to_path_buf());
    if must_close_first(current.as_deref(), Path::new(&path)) {
        *state.watcher.lock().expect("watcher lock poisoned") = None;
        set_vault(&TURNS, &state.vault, None);
    }
    let local_base = app.path().app_local_data_dir().map_err(|e| AppError::System(e.to_string()))?;
    let v = Vault::open_placed(Path::new(&path), &local_base, &drive::installed())?;
    let info = v.info();
    let root = v.root().to_path_buf();
    let store = v.store_dir();
    // A broken recent list must not block opening the vault.
    let _ = state.recent.touch(&info.root, &info.name);
    *state.watcher.lock().expect("watcher lock poisoned") = None;
    set_vault(&TURNS, &state.vault, Some(v));
    // Without a watcher the app still works; external edits just show up later.
    *state.watcher.lock().expect("watcher lock poisoned") = watcher::start(app.clone(), root.clone()).ok();

    // Bring the index up to date in the background on its own connection,
    // so a large vault doesn't block the UI (NFR-PRF-01).
    std::thread::spawn(move || {
        let result = Index::open(&crate::index::file_in(&store)).and_then(|ix| ix.scan(&root));
        let _ = app.emit("index-ready", result.map(|s| s.indexed + s.unchanged).map_err(|e| e.to_string()));
    });
    Ok(info)
}

/// Whether the open vault has to close before `target` opens. Only the same folder does:
/// Windows refuses to replace its database files while they are held open. Another folder
/// opens beside it, so the shown one keeps answering meanwhile and stays if the open fails
/// (FR-VLT-07).
fn must_close_first(current: Option<&Path>, target: &Path) -> bool {
    let Some(current) = current else { return false };
    // A folder that can't be read won't open either: no reason to close the shown one.
    crate::vault::canonical_root(target).is_ok_and(|t| t == current)
}

#[cfg(test)]
mod tests {
    use super::must_close_first;

    #[test]
    fn only_the_same_folder_closes_before_opening() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let a_root = crate::vault::canonical_root(a.path()).unwrap();
        assert!(!must_close_first(None, a.path()));
        assert!(must_close_first(Some(&a_root), a.path()));
        assert!(!must_close_first(Some(&a_root), b.path()));
        assert!(!must_close_first(Some(&a_root), &a.path().join("없음")));
    }
}

/// Drive folders on this PC, for the start screen. Off the main thread: it asks each
/// volume for its name.
#[tauri::command(async)]
pub fn installed_drives() -> Vec<DriveRoot> {
    drive::installed()
}

#[tauri::command]
pub fn drive_conflicts(state: State<AppState>) -> AppResult<Vec<DriveConflict>> {
    with_vault(&state, |v| v.drive_conflicts())
}

/// Off the main thread: a save still waiting for a held file goes first.
#[tauri::command(async)]
pub fn close_vault(state: State<AppState>) {
    *state.watcher.lock().expect("watcher lock poisoned") = None;
    set_vault(&TURNS, &state.vault, None);
}

#[tauri::command]
pub fn get_workspace(state: State<AppState>) -> AppResult<Workspace> {
    with_vault(&state, |v| Ok(v.workspace()))
}

#[tauri::command]
pub fn set_workspace(state: State<AppState>, open_path: Option<String>, tabs: Option<Vec<String>>) -> AppResult<()> {
    with_vault(&state, |v| v.set_workspace(&Workspace { open_path, tabs: tabs.unwrap_or_default() }))
}

#[tauri::command]
pub fn recent_vaults(state: State<AppState>) -> Vec<RecentVault> {
    state.recent.list()
}

/// On a blocking thread: an unreachable network path takes over 30 seconds to answer. On
/// the main thread the window would stop answering, and after 5 seconds of that it loses
/// its taskbar icon until the app restarts.
#[tauri::command]
pub async fn folder_exists(path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || Path::new(&path).is_dir()).await.unwrap_or(false)
}

#[tauri::command]
pub fn take_opened_file(state: State<AppState>) -> Option<String> {
    state.opened_file.lock().expect("opened file lock poisoned").take()
}

#[tauri::command]
pub fn started_with_file(state: State<AppState>) -> bool {
    state.started_with_file
}

#[tauri::command]
pub async fn locate_note_file(path: String) -> Option<crate::file_open::NoteFile> {
    tauri::async_runtime::spawn_blocking(move || crate::file_open::locate(Path::new(&path))).await.unwrap_or(None)
}

#[tauri::command]
pub fn forget_vault(state: State<AppState>, path: String) -> AppResult<()> {
    state.recent.forget(&path)
}

/// The note folder rail (FR-VLT-07); None before it was ever saved.
#[tauri::command]
pub fn rail_list(state: State<AppState>) -> Option<RailFile> {
    state.rail.load()
}

#[tauri::command]
pub fn rail_add(state: State<AppState>, path: String, name: String) -> AppResult<RailFile> {
    state.rail.add(&path, &name)
}

#[tauri::command]
pub fn rail_remove(state: State<AppState>, path: String) -> AppResult<RailFile> {
    state.rail.remove(&path)
}

#[tauri::command]
pub fn rail_move(state: State<AppState>, path: String, delta: i32) -> AppResult<RailFile> {
    state.rail.move_by(&path, delta)
}

#[tauri::command]
pub fn rail_set_active(state: State<AppState>, path: String) -> AppResult<()> {
    state.rail.set_active(&path)
}

/// Off the main thread and without holding the vault: walking a big folder takes seconds,
/// and neither the window nor other commands (opening a note) may wait for it.
#[tauri::command(async)]
pub fn list_tree(state: State<AppState>) -> AppResult<Vec<TreeNode>> {
    let root = with_vault(&state, |v| Ok(v.root().to_path_buf()))?;
    crate::vault::read_tree(&root)
}

/// Off the main thread, and in a drive vault the download happens without holding the
/// vault: a note that has to come from the network mustn't freeze the window.
#[tauri::command(async)]
pub fn read_note(state: State<AppState>, path: String) -> AppResult<String> {
    let target = with_vault(&state, |v| Ok(v.fetch_target(&path)?.map(|abs| (abs, v.is_online_only(&path)))))?;
    let was_online_only = match target {
        Some((abs, online_only)) => {
            drive::fetch(&abs, &path)?;
            online_only
        }
        None => false,
    };
    // After a save of it still on its way: the text read counts as the one the editor has.
    let _turn = TURNS.enter(Scope::note(&path));
    with_vault(&state, |v| {
        let content = v.read_note(&path)?;
        if was_online_only {
            // It was only listed by name until now.
            let _ = v.index().upsert_file(v.root(), &crate::paths::normalize_rel(&path));
        }
        Ok(content)
    })
}

/// Saves a note. `force` = manual save or app exit: always lands in a history
/// version. See [`SaveOutcome`] for warnings and conflicts. Off the main thread: while another
/// program holds the file this waits up to about 3 seconds, and the window must not.
#[tauri::command(async)]
pub fn write_note(
    state: State<AppState>,
    path: String,
    content: String,
    force: Option<bool>,
) -> AppResult<SaveOutcome> {
    save(&TURNS, &state.vault, &path, &content, force.unwrap_or(false))
}

#[tauri::command]
pub fn list_versions(state: State<AppState>, path: String) -> AppResult<Vec<VersionMeta>> {
    with_vault(&state, |v| v.history().list(&crate::paths::normalize_rel(&path)))
}

#[tauri::command]
pub fn version_content(state: State<AppState>, id: i64) -> AppResult<String> {
    with_vault(&state, |v| v.history().content(id))
}

/// Off the main thread, like `write_note`.
#[tauri::command(async)]
pub fn create_note(
    state: State<AppState>,
    dir: String,
    name: Option<String>,
    content: Option<String>,
) -> AppResult<String> {
    in_turn(&TURNS, &state.vault, Scope::New, |v| {
        v.create_note(&dir, name.as_deref(), content.as_deref().unwrap_or(""))
    })
}

#[tauri::command]
pub fn create_folder(state: State<AppState>, parent: String, name: String) -> AppResult<String> {
    with_vault(&state, |v| v.create_folder(&parent, &name))
}

/// Off the main thread: a rename also walks the whole folder for boards to update and moves
/// the note's history, which in a big folder takes long enough to freeze the window. From the
/// moment something moves the vault stays locked, so nothing sees the rename half done.
#[tauri::command(async)]
pub fn rename_entry(
    state: State<AppState>,
    path: String,
    new_name: String,
    update_links: Option<bool>,
) -> AppResult<String> {
    let update = update_links.unwrap_or(true);
    relocate(&TURNS, &state.vault, &path, update, |v| v.rename_notes(&path, &new_name, update))
}

/// Off the main thread, like `rename_entry`.
#[tauri::command(async)]
pub fn move_entry(
    state: State<AppState>,
    path: String,
    new_parent: String,
    update_links: Option<bool>,
) -> AppResult<String> {
    let update = update_links.unwrap_or(true);
    relocate(&TURNS, &state.vault, &path, update, |v| v.move_notes(&path, &new_parent, update))
}

/// Notes whose links a rename would rewrite, before doing it (SCR-15). Off the main thread
/// like `rename_entry`, which follows it.
#[tauri::command(async)]
pub fn preview_rename(state: State<AppState>, path: String, new_name: String) -> AppResult<Vec<LinkChange>> {
    with_vault(&state, |v| v.preview_relocate(&path, &v.rename_target(&path, &new_name)?))
}

#[tauri::command]
pub fn preview_move(state: State<AppState>, path: String, new_parent: String) -> AppResult<Vec<LinkChange>> {
    with_vault(&state, |v| v.preview_relocate(&path, &v.move_target(&path, &new_parent)?))
}

/// Rebuilds the search index from the files (NFR-REL-03). Returns the note count.
/// Off the main thread and without holding the vault: it reads every note.
#[tauri::command(async)]
pub fn rebuild_index(state: State<AppState>) -> AppResult<usize> {
    let (store, root) = with_vault(&state, |v| Ok((v.store_dir(), v.root().to_path_buf())))?;
    crate::pdf_text::remove_in(&store); // read again at the next PDF search
    Index::rebuild(&crate::index::file_in(&store), &root)
}

#[tauri::command(async)]
pub fn list_notes(state: State<AppState>) -> AppResult<Vec<NoteRef>> {
    with_vault(&state, |v| v.index().notes())
}

/// Note a `[[target]]` opens, or null when no such note exists yet.
#[tauri::command]
pub fn resolve_link(state: State<AppState>, target: String) -> AppResult<Option<String>> {
    with_vault(&state, |v| v.index().resolve(&target))
}

#[tauri::command]
pub fn backlinks(state: State<AppState>, path: String) -> AppResult<Vec<Backlink>> {
    with_vault(&state, |v| v.backlinks(&path))
}

/// Off the main thread: a save still waiting for the note goes first, or it would make the
/// deleted note again. On a thread of its own, since the recycle bin sets up COM its own way
/// and stops the app on a thread where something else set it up differently.
#[tauri::command(async)]
pub fn delete_entry(state: State<AppState>, path: String) -> AppResult<()> {
    let vault = &state.vault;
    std::thread::scope(|s| {
        let deleting = s.spawn(|| in_turn(&TURNS, vault, Scope::All, |v| v.delete(&path)));
        deleting.join().unwrap_or_else(|_| Err(AppError::Trash(path.clone())))
    })
}

#[tauri::command]
pub fn reveal_entry(state: State<AppState>, path: String) -> AppResult<String> {
    with_vault(&state, |v| Ok(v.abs(&path)?.display().to_string()))
}

/// Full-text search with tag/property/date filters (FR-SRC-02..05). Off the main thread: a
/// word in most notes of a big folder takes a while, and the window must not wait for it.
#[tauri::command(async)]
pub fn search(state: State<AppState>, query: SearchQuery) -> AppResult<SearchResult> {
    with_vault(&state, |v| crate::search::search(v.index(), &query))
}

/// Distinct frontmatter property keys, for the filter UI.
#[tauri::command]
pub fn property_keys(state: State<AppState>) -> AppResult<Vec<String>> {
    with_vault(&state, |v| crate::search::property_keys(v.index()))
}

/// Notes of a folder with their properties, for the table view (FR-PRP-05).
/// Off the main thread: the whole note folder can be thousands of notes.
#[tauri::command(async)]
pub fn folder_table(state: State<AppState>, folder: String) -> AppResult<crate::search::FolderTable> {
    with_vault(&state, |v| crate::search::folder_table(v.index(), &folder))
}

/// Notes matching a ```query block's conditions, for the condition table in a note (FR-PRP-07).
/// Off the main thread like search: a text condition scans bodies.
#[tauri::command(async)]
pub fn query_table(
    state: State<AppState>,
    query: crate::query_table::TableQuery,
) -> AppResult<crate::query_table::TableResult> {
    with_vault(&state, |v| crate::query_table::query_table(v.index(), &query))
}

/// Tags of one note, shown under it.
#[tauri::command]
pub fn note_tags(state: State<AppState>, path: String) -> AppResult<Vec<String>> {
    with_vault(&state, |v| crate::search::note_tags(v.index(), &path))
}

/// Notes of a folder and the links between them, for the graph view (FR-UI-05).
#[tauri::command]
pub fn link_graph(state: State<AppState>, folder: String) -> AppResult<crate::search::LinkGraph> {
    with_vault(&state, |v| crate::search::link_graph(v.index(), &folder))
}

/// Most frequent values of a property (key compared case-insensitively), max 50.
#[tauri::command]
pub fn property_values(state: State<AppState>, key: String) -> AppResult<Vec<String>> {
    with_vault(&state, |v| crate::search::property_values(v.index(), &key))
}

/// Every tag with its note count, most frequent first.
#[tauri::command]
pub fn all_tags(state: State<AppState>) -> AppResult<Vec<TagCount>> {
    with_vault(&state, |v| crate::search::all_tags(v.index()))
}

/// Commands while another program holds a note. `Hold` uses real Windows share modes; the
/// commands run on threads of their own, as they do in the app, and the test's thread plays
/// the window's.
#[cfg(all(test, windows))]
mod held_file_tests {
    use std::fs::{self, File, OpenOptions};
    use std::os::windows::fs::OpenOptionsExt;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::sync::mpsc;
    use std::thread::{JoinHandle, sleep, spawn};
    use std::time::{Duration, Instant};

    use super::*;

    /// Nothing else may open the file.
    const NOT_EVEN_READ: u32 = 0;
    /// Others may read and write it but not replace or remove it.
    const NOT_REPLACED: u32 = 3;

    fn hold(p: &Path, share: u32) -> File {
        let end = Instant::now() + Duration::from_secs(2);
        loop {
            match OpenOptions::new().read(true).share_mode(share).open(p) {
                Ok(f) => return f,
                Err(e) => assert!(Instant::now() < end, "{e}"),
            }
        }
    }

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    struct App {
        dir: tempfile::TempDir,
        turns: Arc<Turns>,
        vault: Arc<OpenVault>,
    }

    impl App {
        /// A folder with `a.md` ("a0") and `b.md` ("b0"), both open in the editor.
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let v = Vault::open(dir.path()).unwrap();
            for n in ["a", "b"] {
                v.create_note("", Some(n), &format!("{n}0")).unwrap();
                v.read_note(&format!("{n}.md")).unwrap();
            }
            Self { dir, turns: Arc::new(Turns::new()), vault: Arc::new(Mutex::new(Some(v))) }
        }

        fn path(&self, rel: &str) -> PathBuf {
            self.dir.path().join(rel)
        }

        fn text(&self, rel: &str) -> String {
            fs::read_to_string(self.path(rel)).unwrap()
        }

        fn names(&self) -> Vec<String> {
            let names = fs::read_dir(self.dir.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap());
            let mut names: Vec<String> = names.filter(|n| n != crate::paths::APP_DIR).collect();
            names.sort();
            names
        }

        /// Runs `f` as a command that came in now; returns once it is under way.
        fn start<T: Send + 'static>(&self, f: impl FnOnce(&Turns, &OpenVault) -> T + Send + 'static) -> JoinHandle<T> {
            let (turns, vault) = (self.turns.clone(), self.vault.clone());
            let before = self.turns.queued();
            let t = spawn(move || f(&turns, &vault));
            while self.turns.queued() <= before && !t.is_finished() {
                sleep(ms(1));
            }
            sleep(ms(40)); // into its first try
            t
        }

        fn save(&self, path: &'static str, text: &'static str) -> JoinHandle<AppResult<SaveOutcome>> {
            self.start(move |t, v| save(t, v, path, text, false))
        }

        /// What a command on the main thread does (tags, versions, ...): the vault for a moment.
        /// Does it over and over for `time`; returns the longest one took.
        fn longest_wait_of_the_window(&self, time: Duration) -> Duration {
            let end = Instant::now() + time;
            let mut longest = Duration::ZERO;
            while Instant::now() < end {
                let start = Instant::now();
                self.vault.lock().unwrap().as_ref().unwrap().history().list("a.md").unwrap();
                longest = longest.max(start.elapsed());
                sleep(ms(5));
            }
            longest
        }
    }

    fn the_window_is_free_while_a_save_waits(share: u32) {
        let app = App::new();
        let held = hold(&app.path("a.md"), share);
        let saving = app.save("a.md", "a1");
        let longest = app.longest_wait_of_the_window(ms(2000));
        drop(held);
        let saved = saving.join().unwrap();
        eprintln!("MEASURE window waited (share {share}): {longest:?}");
        assert!(longest < ms(1000), "the window waited {longest:?}");
        assert!(saved.unwrap().conflict.is_none());
        assert_eq!(app.text("a.md"), "a1");
    }

    #[test]
    fn the_window_is_free_while_a_save_waits_for_a_note_that_cannot_be_read() {
        the_window_is_free_while_a_save_waits(NOT_EVEN_READ);
    }

    #[test]
    fn the_window_is_free_while_a_save_waits_for_a_note_that_cannot_be_replaced() {
        the_window_is_free_while_a_save_waits(NOT_REPLACED);
    }

    /// A command waits off the main thread only if it is declared so; the attribute decides.
    #[test]
    fn commands_that_may_wait_for_a_file_or_a_turn_are_off_the_main_thread() {
        let source = include_str!("commands.rs").replace("\r\n", "\n");
        for name in [
            "open_vault",
            "close_vault",
            "read_note",
            "write_note",
            "create_note",
            "rename_entry",
            "move_entry",
            "delete_entry",
        ] {
            let declared = format!("#[tauri::command(async)]\npub fn {name}(");
            assert!(source.contains(&declared), "{name} would run on the main thread");
        }
    }

    fn another_note_saves_meanwhile(share: u32) {
        let app = App::new();
        let held = hold(&app.path("a.md"), share);
        let saving = app.save("a.md", "a1");
        let start = Instant::now();
        app.save("b.md", "b1").join().unwrap().unwrap();
        let took = start.elapsed();
        eprintln!("MEASURE other note saved (share {share}) in {took:?}");
        drop(held);
        saving.join().unwrap().unwrap();
        assert!(took < ms(1000), "took {took:?}");
        assert_eq!((app.text("a.md").as_str(), app.text("b.md").as_str()), ("a1", "b1"));
    }

    #[test]
    fn another_note_saves_while_one_cannot_be_read() {
        another_note_saves_meanwhile(NOT_EVEN_READ);
    }

    #[test]
    fn another_note_saves_while_one_cannot_be_replaced() {
        another_note_saves_meanwhile(NOT_REPLACED);
    }

    /// Held for reading, then from 2.5 s only for replacing: one wait, not one after the other.
    #[test]
    fn a_save_waits_about_three_seconds_in_all() {
        let app = App::new();
        let a = app.path("a.md");
        let first = hold(&a, NOT_EVEN_READ);
        let saving = app.start(|t, v| {
            let start = Instant::now();
            (save(t, v, "a.md", "a1", false), start.elapsed())
        });
        sleep(ms(2500));
        drop(first);
        let second = hold(&a, NOT_REPLACED);
        let (out, took) = saving.join().unwrap();
        drop(second);
        eprintln!("MEASURE save given up after {took:?}");
        assert!(out.is_err());
        // Two waits one after the other would take 6 s at least; the rest is disk and load.
        assert!(took < ms(5900), "took {took:?}");
        assert!(took > ms(2900), "gave up too early: {took:?}");
        assert_eq!(app.text("a.md"), "a0");
        assert_eq!(app.names(), ["a.md", "b.md"], "nothing is left behind");
    }

    #[test]
    fn saves_of_one_note_land_in_the_order_they_came() {
        let app = App::new();
        let held = hold(&app.path("a.md"), NOT_REPLACED);
        let saves: Vec<_> = ["a1", "a2", "a3", "a4"].into_iter().map(|t| app.save("a.md", t)).collect();
        drop(held);
        for s in saves {
            assert!(s.join().unwrap().unwrap().conflict.is_none());
        }
        assert_eq!(app.text("a.md"), "a4");
        assert_eq!(app.names(), ["a.md", "b.md"]);
    }

    #[test]
    fn a_rename_waits_for_the_save_before_it() {
        let app = App::new();
        let held = hold(&app.path("a.md"), NOT_REPLACED);
        let saving = app.save("a.md", "a1");
        let renaming = app.start(|t, v| in_turn(t, v, Scope::All, |v| v.rename("a.md", "c", true)));
        drop(held);
        assert!(saving.join().unwrap().unwrap().conflict.is_none());
        assert_eq!(renaming.join().unwrap().unwrap(), "c.md");
        assert_eq!(app.text("c.md"), "a1");
        assert_eq!(app.names(), ["b.md", "c.md"]);
    }

    #[test]
    fn a_save_after_a_rename_goes_to_a_copy_beside_the_renamed_note() {
        let app = App::new();
        let held = hold(&app.path("a.md"), NOT_REPLACED);
        let renaming = app.start(|t, v| in_turn(t, v, Scope::All, |v| v.rename("a.md", "c", true)));
        let saving = app.save("a.md", "a1");
        drop(held);
        renaming.join().unwrap().unwrap();
        let out = saving.join().unwrap().unwrap();
        assert_eq!(out.moved.as_deref(), Some("c.md"));
        assert_eq!(app.text("c.md"), "a0");
        assert_eq!(app.text(&out.conflict.unwrap()), "a1");
        assert!(!app.path("a.md").exists());
    }

    #[test]
    fn a_move_waits_for_the_save_before_it() {
        let app = App::new();
        fs::create_dir(app.path("f")).unwrap();
        let held = hold(&app.path("a.md"), NOT_REPLACED);
        let saving = app.save("a.md", "a1");
        let moving = app.start(|t, v| in_turn(t, v, Scope::All, |v| v.move_to("a.md", "f", true)));
        drop(held);
        assert!(saving.join().unwrap().unwrap().conflict.is_none());
        assert_eq!(moving.join().unwrap().unwrap(), "f/a.md");
        assert_eq!(app.text("f/a.md"), "a1");
        assert_eq!(app.names(), ["b.md", "f"]);
    }

    #[test]
    fn a_delete_waits_for_the_save_before_it_and_the_note_stays_deleted() {
        let app = App::new();
        let held = hold(&app.path("a.md"), NOT_REPLACED);
        let saving = app.save("a.md", "a1");
        let deleting = app.start(|t, v| in_turn(t, v, Scope::All, |v| v.delete("a.md")));
        drop(held);
        assert!(saving.join().unwrap().unwrap().conflict.is_none());
        deleting.join().unwrap().unwrap();
        assert_eq!(app.names(), ["b.md"]);
    }

    #[test]
    fn a_save_lands_in_its_own_folder_before_another_one_opens() {
        let app = App::new();
        let other = tempfile::tempdir().unwrap();
        let next = Vault::open(other.path()).unwrap();
        next.create_note("", Some("a"), "다른 폴더").unwrap();
        let held = hold(&app.path("a.md"), NOT_REPLACED);
        let saving = app.save("a.md", "a1");
        let switching = app.start(|t, v| set_vault(t, v, Some(next)));
        drop(held);
        assert!(saving.join().unwrap().unwrap().conflict.is_none());
        switching.join().unwrap();
        assert_eq!(app.text("a.md"), "a1");
        assert_eq!(fs::read_to_string(other.path().join("a.md")).unwrap(), "다른 폴더");
    }

    /// Quitting waits for the answer of its last save, so the answer must not come before the
    /// text is on disk, nor before a save of the same note that came earlier.
    #[test]
    fn the_last_save_answers_once_the_text_is_on_disk() {
        let app = App::new();
        let held = hold(&app.path("a.md"), NOT_REPLACED);
        let earlier = app.save("a.md", "a1");
        let (file, (tx, rx)) = (app.path("a.md"), mpsc::channel());
        app.start(move |t, v| {
            save(t, v, "a.md", "a2", true).unwrap();
            tx.send(fs::read_to_string(file).unwrap()).unwrap();
        });
        assert!(rx.recv_timeout(ms(300)).is_err(), "answered while the note was held");
        drop(held);
        assert_eq!(rx.recv_timeout(ms(8000)).unwrap(), "a2");
        earlier.join().unwrap().unwrap();
    }

    /// Restoring a version runs on the main thread and takes no turn (extras.rs), so it can come
    /// between two tries of a save: both texts must stay.
    #[test]
    fn a_version_restored_while_a_save_waits_loses_neither_text() {
        let app = App::new();
        save(&app.turns, &app.vault, "a.md", "a1", true).unwrap();
        let id = app.vault.lock().unwrap().as_ref().unwrap().history().list("a.md").unwrap().last().unwrap().id;
        let held = hold(&app.path("a.md"), NOT_REPLACED);
        let saving = app.save("a.md", "편집기 글");
        sleep(ms(250)); // into the longer waits
        {
            let guard = app.vault.lock().unwrap();
            drop(held);
            crate::extras::restore_version(guard.as_ref().unwrap(), "a.md", id).unwrap();
        }
        // Either the save came first and is in the history, or it went to a copy. A save that
        // failed leaves the text in the editor, unsaved.
        let out = saving.join().unwrap();
        let guard = app.vault.lock().unwrap();
        let h = guard.as_ref().unwrap().history();
        let kept = match out.map(|o| o.conflict) {
            Err(_) => true,
            Ok(Some(copy)) => app.text(&copy) == "편집기 글",
            Ok(None) => h.list("a.md").unwrap().iter().any(|m| h.content(m.id).unwrap() == "편집기 글"),
        };
        assert!(kept, "the editor's text is gone");
        assert_eq!(app.text("a.md"), "a0", "the restored text is gone");
    }

    /// The same with a note the app didn't know: one made there meanwhile is not overwritten.
    #[test]
    fn a_note_made_while_a_save_of_an_unknown_one_waits_stays() {
        let app = App::new();
        fs::write(app.path("새.md"), "밖에서 만든 글").unwrap();
        let held = hold(&app.path("새.md"), NOT_REPLACED);
        let saving = app.save("새.md", "편집기 글");
        sleep(ms(250));
        {
            let guard = app.vault.lock().unwrap();
            drop(held);
            fs::remove_file(app.path("새.md")).unwrap();
            guard.as_ref().unwrap().create_note("", Some("새"), "앱이 만든 글").unwrap();
        }
        let copy = saving.join().unwrap().unwrap().conflict.expect("a copy");
        assert_eq!(app.text("새.md"), "앱이 만든 글");
        assert_eq!(app.text(&copy), "편집기 글");
    }

    /// Commands that take no turn still get the vault at once while a save waits, and what they
    /// write stays (canvas boards, new notes, settings).
    #[test]
    fn other_writes_come_between_the_tries_of_a_save() {
        let app = App::new();
        let held = hold(&app.path("a.md"), NOT_EVEN_READ);
        let saving = app.save("a.md", "a1");
        let start = Instant::now();
        {
            let guard = app.vault.lock().unwrap();
            let v = guard.as_ref().unwrap();
            v.save_board("계획.canvas", "{}", None).unwrap();
            v.create_note("", Some("메모"), "메모").unwrap();
            crate::workspace::save_config(v, &crate::workspace::load_config(v).unwrap()).unwrap();
        }
        assert!(start.elapsed() < ms(1000), "{:?}", start.elapsed());
        drop(held);
        assert!(saving.join().unwrap().unwrap().conflict.is_none());
        assert_eq!(app.names(), ["a.md", "b.md", "계획.canvas", "메모.md"]);
        assert_eq!(app.text("a.md"), "a1");
    }

    /// A linking note that is held: the rename waits with the vault free and nothing changed.
    #[test]
    fn the_window_is_free_while_a_rename_waits_for_a_linking_note() {
        let app = App::new();
        save(&app.turns, &app.vault, "b.md", "[[a]]", true).unwrap();
        let held = hold(&app.path("b.md"), NOT_REPLACED);
        let renaming = app.start(|t, v| in_turn(t, v, Scope::All, |v| v.rename("a.md", "c", true)));
        let longest = app.longest_wait_of_the_window(ms(1000));
        assert_eq!(app.names(), ["a.md", "b.md"], "nothing moved yet");
        drop(held);
        renaming.join().unwrap().unwrap();
        assert!(longest < ms(800), "the window waited {longest:?}");
        assert_eq!(app.text("b.md"), "[[c]]");
    }

    /// A board that shows the note is held: the note is renamed, and the board follows later.
    #[test]
    fn the_window_is_free_while_a_rename_waits_for_a_board() {
        let app = App::new();
        let board = r#"{"nodes":[{"id":"1","type":"file","file":"a.md"}],"edges":[]}"#;
        app.vault.lock().unwrap().as_ref().unwrap().save_board("계획.canvas", board, None).unwrap();
        let held = hold(&app.path("계획.canvas"), NOT_REPLACED);
        let renaming = app.start(|t, v| relocate(t, v, "a.md", true, |v| v.rename_notes("a.md", "c", true)));
        let longest = app.longest_wait_of_the_window(ms(1000));
        drop(held);
        assert_eq!(renaming.join().unwrap().unwrap(), "c.md");
        assert!(longest < ms(800), "the window waited {longest:?}");
        assert!(app.text("계획.canvas").contains("c.md"));
        assert_eq!(app.names(), ["b.md", "c.md", "계획.canvas"]);
    }

    #[test]
    fn a_rename_gives_up_on_a_held_linking_note_with_nothing_changed() {
        let app = App::new();
        save(&app.turns, &app.vault, "b.md", "[[a]]", true).unwrap();
        let held = hold(&app.path("b.md"), NOT_REPLACED);
        let start = Instant::now();
        let msg = in_turn(&app.turns, &app.vault, Scope::All, |v| v.rename("a.md", "c", true)).unwrap_err().to_string();
        assert!(start.elapsed() < ms(5900), "{:?}", start.elapsed());
        drop(held);
        assert!(msg.contains("b.md"), "{msg}");
        assert_eq!(app.names(), ["a.md", "b.md"]);
        assert_eq!(app.text("b.md"), "[[a]]");
    }

    #[test]
    fn only_commands_about_the_same_note_wait_for_each_other() {
        let meets = |a: Scope, b: Scope| (a.meets(&b), b.meets(&a));
        let changed = |p: &str| Scope::Changed(vec![p.into()]);
        assert_eq!(meets(Scope::note("폴더/A.md"), Scope::note("폴더\\a.md")), (true, true));
        assert_eq!(meets(Scope::note("a.md"), Scope::note("b.md")), (false, false));
        assert_eq!(meets(Scope::New, Scope::note("a.md")), (false, false));
        assert_eq!(meets(Scope::New, Scope::All), (true, true));
        assert_eq!(meets(Scope::note("f/a.md"), changed("f")), (true, true));
        assert_eq!(meets(Scope::note("fa.md"), changed("f")), (false, false));
        assert_eq!(meets(changed("a.md"), Scope::All), (true, true));
    }
}
