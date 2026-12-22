//! Vault = a user folder of .md files. The files are the only source of truth
//! (DR-01); everything under `.app/` is app data.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::drive::{self, DriveConflict, DriveKind, DriveRoot, Placement};
use crate::error::{AppError, AppResult};
use crate::history::{History, MovedHistory, Origin};
use crate::index::{Index, LinkRef};
use crate::paths::{
    self, APP_DIR, check_rel, file_name, is_hidden, is_note, join_rel, name_key, normalize_rel, parent_rel,
    validate_name,
};
use crate::rewrite::{Move, rebase_own_links, rewrite_links};

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Folder,
    Note,
    File,
}

#[derive(Debug, Clone, Serialize)]
pub struct TreeNode {
    /// Vault-relative path (`/` separators, NFC).
    pub path: String,
    pub name: String,
    pub kind: EntryKind,
    /// Last modified time, ms since epoch.
    pub mtime: u64,
    /// Present only for folders.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<TreeNode>>,
}

#[derive(Debug, Clone, Default, Serialize, serde::Deserialize)]
pub struct Workspace {
    pub open_path: Option<String>,
    /// Open tabs in order (FR-EDT-07). Missing in files written before tabs.
    #[serde(default)]
    pub tabs: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VaultInfo {
    pub root: String,
    pub name: String,
    pub drive: Option<DriveKind>,
    /// The folder holding this vault's history and search index.
    pub store_dir: String,
    /// Kept on this PC, not in the note folder's `.app`.
    pub store_on_this_pc: bool,
    /// The earlier history could not be moved off the drive (it is still in `.app`).
    pub store_warning: Option<String>,
}

pub const UNTITLED: &str = "제목 없음";

/// Result of saving from the editor.
#[derive(Debug, Clone, Default, Serialize)]
pub struct SaveOutcome {
    /// The note was saved but its history snapshot or index update failed.
    pub warning: Option<String>,
    /// Another program changed the file since the editor loaded it. The disk
    /// version was kept and the editor's text went to this new file (NFR-REL-02).
    pub conflict: Option<String>,
    /// The note was renamed or moved to this path while this save waited. The editor's
    /// text then went to a conflict copy beside it (`conflict`), not over it.
    pub moved: Option<String>,
}

/// One note whose links a rename/move rewrites.
struct LinkUpdate {
    /// Where the note is before the move.
    before_path: String,
    /// Where the note is after the move (differs from `before_path` for notes moved along).
    path: String,
    /// Its text as read when the plan was made.
    before: String,
    /// Its text with the links changed.
    text: String,
    count: usize,
}

/// A note whose links a rename/move would rewrite (SCR-15).
#[derive(Debug, Clone, Serialize)]
pub struct LinkChange {
    /// Path of the note after the move.
    pub path: String,
    pub title: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Backlink {
    pub path: String,
    pub title: String,
    pub line: u32,
    /// The linking line, trimmed.
    pub context: String,
}

pub struct Vault {
    root: PathBuf,
    /// Where the databases and open tabs live: `.app`, or this PC for a drive vault.
    store: PathBuf,
    drive: Option<DriveKind>,
    store_warning: Option<String>,
    history: History,
    index: Index,
    /// Content hash of each note as the app last read or wrote it. A different
    /// hash on disk means someone else changed the file.
    known: Mutex<HashMap<String, String>>,
    /// Files the app moved this session: old path → where it went. An editor save for the
    /// old path that arrives late (it waited on the vault while a rename ran) never writes the
    /// old file back nor over the moved one: it goes to a conflict copy beside the moved file.
    moved_away: Mutex<HashMap<String, String>>,
    /// Runs once between writing a note's temp file and putting it in place: tests use it
    /// to play another program writing the note at that moment.
    #[cfg(test)]
    before_replace: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

/// Where a board save went ([`Vault::save_board`]).
#[derive(Debug, Clone, Serialize)]
pub struct BoardSaved {
    /// The path written: the board's own, or a conflict copy.
    pub path: String,
    /// `path` is a copy: the board was renamed or moved while the save waited, or it changed on
    /// disk since the page took it in.
    pub conflict: bool,
    /// The conflict is a rename or move; the copy is beside the board's new path.
    pub moved: bool,
}

/// What has to be on disk for [`Vault::replace_note`] to put a new text there. Looked at again
/// before every try, since another program can write while the app waits for a lock.
#[derive(Clone, Copy)]
enum Expect<'a> {
    /// Anything: the caller decided already.
    Any,
    /// A file with this hash, or none: an editor save writes a deleted note again, or the
    /// text open in the editor would be lost.
    Unchanged(&'a str),
    /// A file with this hash. A note deleted outside stays deleted (link fixes, undo).
    Exactly(&'a str),
    /// No file: the app is making a new one.
    Absent,
}

impl Expect<'_> {
    fn holds(self, p: &Path) -> std::io::Result<bool> {
        Ok(match self {
            Expect::Any => true,
            Expect::Unchanged(hash) => disk_hash(p)?.is_none_or(|h| h == hash),
            Expect::Exactly(hash) => disk_hash(p)?.is_some_and(|h| h == hash),
            Expect::Absent => !p.try_exists()?,
        })
    }
}

/// What an editor save started from: the note folder, and the note's hash as the app knew it
/// then. Kept over the tries of one save ([`Vault::save_note_since`]), during which the vault
/// is let go: a hash read later could be that of an outside change, and the save would
/// overwrite it.
#[derive(Default)]
pub struct SaveBase(Option<(PathBuf, Option<String>)>);

/// `p` is `dir` or inside it.
pub(crate) fn under(p: &str, dir: &str) -> bool {
    p == dir || p.strip_prefix(dir).is_some_and(|r| r.starts_with('/'))
}

pub fn content_hash(content: &str) -> String {
    blake3::hash(content.as_bytes()).to_hex().to_string()
}

impl Vault {
    /// Opens an existing folder as a vault and makes sure `.app/` exists.
    #[cfg(test)]
    pub fn open(root: &Path) -> AppResult<Self> {
        let root = canonical_root(root)?;
        let dir = root.join(APP_DIR);
        Self::open_at(root, Placement { dir, warning: None }, None)
    }

    /// Opens a folder, keeping its databases off the drive if it is in one.
    pub fn open_placed(root: &Path, local_base: &Path, drives: &[DriveRoot]) -> AppResult<Self> {
        let root = canonical_root(root)?;
        let drive = drive::kind_of(&root, drives);
        let placement = drive::place(&root, local_base, drive);
        Self::open_at(root, placement, drive)
    }

    fn open_at(root: PathBuf, placement: Placement, drive: Option<DriveKind>) -> AppResult<Self> {
        fs::create_dir_all(root.join(APP_DIR))?;
        fs::create_dir_all(&placement.dir)?;
        let history = History::open(&placement.dir.join("history.db"))?;
        let index = Index::open_in(&placement.dir)?;
        Ok(Self {
            root,
            store: placement.dir,
            drive,
            store_warning: placement.warning,
            history,
            index,
            known: Mutex::new(HashMap::new()),
            moved_away: Mutex::new(HashMap::new()),
            #[cfg(test)]
            before_replace: Mutex::new(None),
        })
    }

    pub fn store_dir(&self) -> PathBuf {
        self.store.clone()
    }

    /// In a drive vault a note may have to come down from the network first. That read
    /// has to happen without holding the vault, or the whole app waits for the network.
    pub fn fetch_target(&self, rel: &str) -> AppResult<Option<PathBuf>> {
        if self.drive.is_none() {
            return Ok(None);
        }
        self.existing(rel).map(Some)
    }

    /// Copies the drive's app made when two PCs changed a note at once.
    pub fn drive_conflicts(&self) -> AppResult<Vec<DriveConflict>> {
        let Some(kind) = self.drive else { return Ok(Vec::new()) };
        fn notes_in(nodes: Vec<TreeNode>, out: &mut Vec<String>) {
            for n in nodes {
                match n.children {
                    Some(children) => notes_in(children, out),
                    None if n.kind == EntryKind::Note => out.push(n.path),
                    None => {}
                }
            }
        }
        let mut notes = Vec::new();
        notes_in(self.tree()?, &mut notes);
        let computer = std::env::var("COMPUTERNAME").unwrap_or_default();
        Ok(drive::conflict_copies(kind, &notes, &computer))
    }

    pub fn is_online_only(&self, rel: &str) -> bool {
        self.abs(rel).ok().and_then(|p| fs::metadata(p).ok()).is_some_and(|m| drive::is_online_only(&m))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Note open when the vault was last used (FR-VLT-02), from `.app/workspace.json`.
    pub fn workspace(&self) -> Workspace {
        fs::read_to_string(self.store.join("workspace.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn set_workspace(&self, ws: &Workspace) -> AppResult<()> {
        fs::write(self.store.join("workspace.json"), serde_json::to_string_pretty(ws)?)?;
        Ok(())
    }

    pub fn info(&self) -> VaultInfo {
        VaultInfo {
            root: self.root.display().to_string(),
            name: self
                .root
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| self.root.display().to_string()),
            drive: self.drive,
            store_dir: self.store.display().to_string(),
            store_on_this_pc: self.store != self.root.join(APP_DIR),
            store_warning: self.store_warning.clone(),
        }
    }

    /// Absolute path for a vault-relative path, refusing anything outside the vault.
    pub fn abs(&self, rel: &str) -> AppResult<PathBuf> {
        let rel = normalize_rel(rel);
        check_rel(&rel)?;
        if rel.split('/').next() == Some(APP_DIR) {
            return Err(AppError::OutsideVault(rel));
        }
        Ok(if rel.is_empty() { self.root.clone() } else { self.root.join(rel) })
    }

    fn existing(&self, rel: &str) -> AppResult<PathBuf> {
        let p = self.abs(rel)?;
        if !p.exists() {
            return Err(AppError::NotFound(rel.to_string()));
        }
        Ok(p)
    }

    /// Whole file tree, hiding `.app/` and every dot-entry (FR-VLT-05).
    /// Folders come first, then entries sorted by case-insensitive name.
    pub fn tree(&self) -> AppResult<Vec<TreeNode>> {
        read_tree(&self.root)
    }

    fn read_dir_rec(root: &Path, dir: &Path) -> AppResult<Vec<TreeNode>> {
        let mut out = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_hidden(&name) {
                continue;
            }
            let path = entry.path();
            let Some(rel) = paths::to_rel(root, &path) else {
                continue;
            };
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue, // vanished or unreadable; skip rather than fail the tree
            };
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let name = file_name(&rel).to_string();
            if meta.is_dir() {
                out.push(TreeNode {
                    children: Some(Self::read_dir_rec(root, &path)?),
                    path: rel,
                    name,
                    kind: EntryKind::Folder,
                    mtime,
                });
            } else {
                let kind = if is_note(&name) { EntryKind::Note } else { EntryKind::File };
                out.push(TreeNode { path: rel, name, kind, mtime, children: None });
            }
        }
        // The key (NFC, lower case) is built once per entry, not once per comparison.
        out.sort_by_cached_key(|n| (n.kind != EntryKind::Folder, name_key(&n.name)));
        Ok(out)
    }

    pub fn read_note(&self, rel: &str) -> AppResult<String> {
        let p = self.existing(rel)?;
        let content = fs::read_to_string(p)?;
        let rel = normalize_rel(rel);
        self.known().insert(rel.clone(), content_hash(&content));
        // A note made before the vault was opened (or by another program) gets its
        // current text as the first version, so the first edit can be undone (FR-HIS-05).
        if is_note(&rel) && !self.history.has_versions(&rel).unwrap_or(true) {
            let _ = self.history.record(&rel, &content, Origin::External, true);
        }
        Ok(content)
    }

    fn known(&self) -> std::sync::MutexGuard<'_, HashMap<String, String>> {
        self.known.lock().expect("known-hash lock poisoned")
    }

    fn moved_away(&self) -> std::sync::MutexGuard<'_, HashMap<String, String>> {
        self.moved_away.lock().expect("moved-path lock poisoned")
    }

    /// Where a late save for `rel` was moved to, while `rel` itself is gone and the moved
    /// file is still there. Such a save is never written over the moved file: whether that
    /// file is still the one the editor opened can't be told for sure, so it goes to a
    /// conflict copy beside it.
    fn moved_target(&self, rel: &str) -> AppResult<Option<String>> {
        let Some(to) = self.moved_away().get(rel).cloned() else {
            return Ok(None);
        };
        Ok((!self.abs(rel)?.exists() && self.abs(&to)?.is_file()).then_some(to))
    }

    /// `rel` (a file or folder) is gone: a late save must not follow anything into it, even
    /// once a file of the same name is made there again.
    fn forget_moved_into(&self, rel: &str) {
        self.moved_away().retain(|_, to| !under(to, rel));
    }

    /// Remembers what a rename/move of `from` to `to` took along, before it happens.
    fn remember_move(&self, from: &str, to: &str) {
        let rebase = |p: &str| format!("{to}{}", &p[from.len()..]);
        let mut moved = self.moved_away();
        // Whatever is now at `to` is new: a late save for those paths is not for it.
        moved.retain(|k, _| !under(k, to));
        // Earlier moves into `from` now end at `to`.
        for t in moved.values_mut() {
            if under(t, from) {
                *t = rebase(t);
            }
        }
        // Only files the app read or wrote can have an editor that saves late.
        for k in self.known().keys() {
            if under(k, from) {
                moved.insert(k.clone(), rebase(k));
            }
        }
    }

    /// Writes through a temp file and rename so a crash never leaves a half-written
    /// note (NFR-REL-01).
    pub fn write_note(&self, rel: &str, content: &str) -> AppResult<()> {
        self.replace_note(rel, content, Expect::Any).map(|_| ())
    }

    /// [`Self::write_note`]. The file on disk is checked right before the new text takes its
    /// place, at every try, and left alone (returning false) if it is not as `expect` says:
    /// another program wrote, made or deleted it meanwhile (P14).
    fn replace_note(&self, rel: &str, content: &str, expect: Expect) -> AppResult<bool> {
        drive::wait_together(|| self.replace_note_now(rel, content, expect))
    }

    fn replace_note_now(&self, rel: &str, content: &str, expect: Expect) -> AppResult<bool> {
        let p = self.abs(rel)?;
        let dir = p.parent().ok_or_else(|| AppError::OutsideVault(rel.to_string()))?;
        drive::give_up_if_held(&p)?;
        if !matches!(expect, Expect::Exactly(_)) {
            fs::create_dir_all(dir)?;
        }
        // Its own temp file, so the app and the MCP server saving the same note never share
        // one, and nothing left at a temp name blocks the save (P14).
        let tmp = dir.join(temp_name(file_name(&normalize_rel(rel))));
        // The text reaches the disk before the rename makes it the note, so a power cut
        // right after a save leaves the old or the new text, never an empty file (P8).
        if let Err(e) = drive::retry_locked(|| write_synced(&tmp, content.as_bytes())) {
            let _ = fs::remove_file(&tmp);
            return Err(e.into());
        }
        #[cfg(test)]
        if let Some(f) = self.before_replace.lock().unwrap().take() {
            f();
        }
        let placed = drive::retry_locked(|| {
            if !expect.holds(&p)? {
                return Ok(false);
            }
            fs::rename(&tmp, &p).map(|()| true)
        });
        if !matches!(placed, Ok(true)) {
            let _ = fs::remove_file(&tmp);
            return placed.map_err(Into::into);
        }
        // A file now at a path something was moved from is a new one, not the moved one.
        self.moved_away().remove(&normalize_rel(rel));
        Ok(true)
    }

    /// Saves a board from its page. `base` is the text the page's board was made from (as it read
    /// or last saved it); without it, the text the app last knew counts. A file that holds
    /// anything else was changed by another program: it stays, and the page's board goes to a
    /// conflict copy beside it (NFR-REL-02). The app's known text alone is not enough, since any
    /// read of the file moves it on while the page still shows the board from before.
    ///
    /// A save that waited while the board was renamed or moved goes to a conflict copy beside
    /// the board's new path; it never brings the old file back nor writes over the moved one.
    /// Returns where it went.
    pub fn save_board(&self, rel: &str, content: &str, base: Option<&str>) -> AppResult<BoardSaved> {
        let rel = normalize_rel(rel);
        if let Some(to) = self.moved_target(&rel)? {
            return Ok(BoardSaved { path: self.board_copy(&to, content)?, conflict: true, moved: true });
        }
        let abs = self.abs(&rel)?;
        let base = base.map(content_hash).or_else(|| self.known().get(&rel).cloned());
        // A board the app knows nothing of may only be made, not replaced.
        let expect = base.as_deref().map_or(Expect::Absent, Expect::Unchanged);
        drive::wait_together(|| {
            // Checked before writing and again right before every try to replace the file, as
            // for a note ([`Self::save_over`]).
            if drive::retry_locked(|| expect.holds(&abs))? && self.replace_note(&rel, content, expect)? {
                self.known().insert(rel.clone(), content_hash(content));
                return Ok(BoardSaved { path: rel.clone(), conflict: false, moved: false });
            }
            Ok(BoardSaved { path: self.board_copy(&rel, content)?, conflict: true, moved: false })
        })
    }

    /// Writes `content` next to the board `rel` as "이름 (충돌 2026-10-28 1432).canvas".
    fn board_copy(&self, rel: &str, content: &str) -> AppResult<String> {
        let dir = parent_rel(rel).to_string();
        let stem = file_name(rel).trim_end_matches(".canvas").to_string();
        let stamp = chrono::Local::now().format("%Y-%m-%d %H%M");
        loop {
            let copy = join_rel(&dir, &self.unique_name(&dir, &format!("{stem} (충돌 {stamp})"), ".canvas")?);
            // Another program may take the name first: then the next free one.
            if self.replace_note(&copy, content, Expect::Absent)? {
                self.known().insert(copy.clone(), content_hash(content));
                return Ok(copy);
            }
        }
    }

    /// Saves a text file the app edits that is not a note (a `.canvas` board):
    /// written atomically like a note, without history or search index.
    pub fn save_text(&self, rel: &str, content: &str) -> AppResult<()> {
        let rel = normalize_rel(rel);
        self.write_note(&rel, content)?;
        self.known().insert(rel, content_hash(content));
        Ok(())
    }

    /// Saves a note from the editor and records a history snapshot (FR-HIS-01·02).
    /// The file write is what matters: if only the snapshot fails, the save still
    /// succeeds and the snapshot error comes back as a warning.
    ///
    /// The editor saves by the path it opened. A save that waited while that note was
    /// renamed or moved goes to a conflict copy beside the note's new path (given in
    /// `conflict`, the new path in `moved`); it never brings the old file back nor writes
    /// over the moved note.
    #[cfg(test)]
    pub fn save_note(&self, rel: &str, content: &str, force: bool) -> AppResult<SaveOutcome> {
        self.save_note_since(rel, content, force, &mut SaveBase::default())
    }

    /// [`Self::save_note`], which can be tried again after letting the vault go while another
    /// program holds the file ([`drive::retry_released`]). Every try looks again at whether the
    /// same folder is open, the note was moved and its file is unchanged since `base`, which the
    /// first try fills in.
    pub fn save_note_since(
        &self,
        rel: &str,
        content: &str,
        force: bool,
        base: &mut SaveBase,
    ) -> AppResult<SaveOutcome> {
        let rel = normalize_rel(rel);
        let (root, expected) = base.0.get_or_insert_with(|| (self.root.clone(), self.known().get(&rel).cloned()));
        if *root != self.root {
            return Err(AppError::NoVault); // the note's folder was closed: never write into this one
        }
        let Some(to) = self.moved_target(&rel)? else {
            // The app itself made, restored or read a note here between two tries of a save that
            // knew of none: that one stays.
            if expected.is_none() && self.known().contains_key(&rel) {
                let conflict = self.conflict_copy(&rel, content)?;
                return Ok(SaveOutcome { warning: None, conflict: Some(conflict), moved: None });
            }
            return self.save_over(&rel, content, force, Origin::App, expected.as_deref());
        };
        let conflict = self.conflict_copy(&to, content)?;
        Ok(SaveOutcome { warning: None, conflict: Some(conflict), moved: Some(to) })
    }

    /// [`Self::save_note`], recording who wrote it.
    pub fn save_note_from(&self, rel: &str, content: &str, force: bool, origin: Origin) -> AppResult<SaveOutcome> {
        let rel = normalize_rel(rel);
        let expected = self.known().get(&rel).cloned();
        self.save_over(&rel, content, force, origin, expected.as_deref())
    }

    /// Saves over the text with the hash `expected` (`None`: whatever is there). Anything else
    /// on disk stays, and the new text goes to a conflict copy. The waits for a held file are
    /// one [`drive::retry_locked`] long in all, also when it is first held for reading and then
    /// only for replacing.
    fn save_over(
        &self,
        rel: &str,
        content: &str,
        force: bool,
        origin: Origin,
        expected: Option<&str>,
    ) -> AppResult<SaveOutcome> {
        let abs = self.abs(rel)?;
        let expect = expected.map_or(Expect::Any, Expect::Unchanged);
        drive::wait_together(|| {
            // Checked once before writing and again right before the new text takes the file's
            // place (`replace_note`), so an outside change in between is kept too.
            if drive::retry_locked(|| expect.holds(&abs))?
                && let Some(saved) = self.write_recorded(rel, content, force, origin, expect)?
            {
                return Ok(saved);
            }
            let conflict = self.conflict_copy(rel, content)?;
            Ok(SaveOutcome { warning: None, conflict: Some(conflict), moved: None })
        })
    }

    /// Writes a note and its history snapshot and index rows. `None` when the file on disk was
    /// not as `expect` says: nothing was written.
    fn write_recorded(
        &self,
        rel: &str,
        content: &str,
        force: bool,
        origin: Origin,
        expect: Expect,
    ) -> AppResult<Option<SaveOutcome>> {
        if !self.replace_note(rel, content, expect)? {
            return Ok(None);
        }
        self.known().insert(rel.to_string(), content_hash(content));
        let mut warnings = Vec::new();
        if let Err(e) = self.history.record(rel, content, origin, force) {
            warnings.push(e.to_string());
        }
        if let Err(e) = self.index.upsert_file(&self.root, rel) {
            warnings.push(format!("검색 인덱스: {e}"));
        }
        let warning = (!warnings.is_empty()).then(|| warnings.join("; "));
        Ok(Some(SaveOutcome { warning, conflict: None, moved: None }))
    }

    /// Writes `content` next to `rel` as "이름 (충돌 2026-10-28 1432).md".
    fn conflict_copy(&self, rel: &str, content: &str) -> AppResult<String> {
        let dir = parent_rel(rel).to_string();
        let name = file_name(rel);
        let stem = if is_note(name) { &name[..name.len() - 3] } else { name };
        let stamp = chrono::Local::now().format("%Y-%m-%d %H%M");
        loop {
            let new_name = self.unique_name(&dir, &format!("{stem} (충돌 {stamp})"), ".md")?;
            let conflict = join_rel(&dir, &new_name);
            // Another program may take the name first: then the next free one.
            if self.write_recorded(&conflict, content, true, Origin::App, Expect::Absent)?.is_some() {
                return Ok(conflict);
            }
        }
    }

    /// Handles a note changed on disk by another program (FR-VLT-04, FR-HIS-03).
    /// Returns false when the change is the app's own save.
    pub fn on_external_change(&self, rel: &str) -> AppResult<bool> {
        let rel = normalize_rel(rel);
        if self.is_online_only(&rel) {
            return Ok(false); // its text isn't here, and reading it would download it
        }
        let content = fs::read_to_string(self.abs(&rel)?)?;
        if self.known().get(&rel) == Some(&content_hash(&content)) {
            return Ok(false);
        }
        self.history.record(&rel, &content, Origin::External, false)?;
        self.index.upsert_file(&self.root, &rel)?;
        Ok(true)
    }

    /// Handles a note or folder removed by another program.
    pub fn on_external_remove(&self, rel: &str) -> AppResult<()> {
        let rel = normalize_rel(rel);
        self.forget_known(&rel);
        self.forget_moved_into(&rel);
        self.index.remove(&rel)
    }

    fn forget_known(&self, rel: &str) {
        let prefix = format!("{rel}/");
        self.known().retain(|k, _| k != rel && !k.starts_with(&prefix));
    }

    /// Keeps history, index and known hashes attached to a moved note or folder (FR-HIS-07).
    /// `history` gets what moved in the history, also when a later step fails, for
    /// [`Self::undo_after_move`].
    fn after_move(&self, from: &str, to: &str, history: &mut Option<MovedHistory>) -> AppResult<()> {
        self.move_known(from, to);
        *history = Some(self.history.rename_path(from, to)?);
        self.move_index(from, to)
    }

    /// Puts back what [`Self::after_move`] did, after the file itself is back at `from`. Only
    /// the history it moved goes back: the rest at `to` is another note's (one deleted
    /// earlier). The files are what matter, so a failure here does not stop the undo.
    fn undo_after_move(&self, from: &str, to: &str, history: Option<&MovedHistory>) {
        self.move_known(to, from);
        if let Some(moved) = history {
            let _ = self.history.undo_rename(from, to, moved);
            // The index was only touched once the history had moved.
            let _ = self.move_index(to, from);
        }
    }

    fn move_known(&self, from: &str, to: &str) {
        let mut known = self.known();
        let moved: Vec<_> = known.keys().filter(|k| under(k, from)).cloned().collect();
        for k in moved {
            if let Some(h) = known.remove(&k) {
                known.insert(format!("{to}{}", &k[from.len()..]), h);
            }
        }
    }

    fn move_index(&self, from: &str, to: &str) -> AppResult<()> {
        self.index.rename(from, to)?;
        // Re-read moved notes: their relative markdown links now resolve from a new
        // folder, and a file renamed to .md only now becomes a note.
        if self.abs(to)?.is_dir() {
            for rel in self.index.notes_under(to)? {
                self.index.upsert_file(&self.root, &rel)?;
            }
        } else if is_note(to) {
            self.index.upsert_file(&self.root, to)?;
        }
        Ok(())
    }

    pub fn history(&self) -> &History {
        &self.history
    }

    pub fn index(&self) -> &Index {
        &self.index
    }

    /// True when `dir` already has an entry whose name matches case-insensitively.
    fn sibling_exists(&self, dir_rel: &str, name: &str, except: Option<&str>) -> AppResult<bool> {
        let dir = self.abs(dir_rel)?;
        if !dir.is_dir() {
            return Ok(false);
        }
        let key = name_key(name);
        let except = except.map(name_key);
        for e in fs::read_dir(dir)? {
            let n = name_key(&e?.file_name().to_string_lossy());
            if n == key && Some(&n) != except.as_ref() {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// `base.ext`, `base 1.ext`, `base 2.ext`, ... — first name not taken in `dir`.
    pub fn unique_name(&self, dir_rel: &str, base: &str, ext: &str) -> AppResult<String> {
        let mut n = 0;
        loop {
            let name = if n == 0 { format!("{base}{ext}") } else { format!("{base} {n}{ext}") };
            if !self.sibling_exists(dir_rel, &name, None)? {
                return Ok(name);
            }
            n += 1;
        }
    }

    /// Creates a note in `dir_rel`. Without a name it uses "제목 없음", numbered if taken.
    pub fn create_note(&self, dir_rel: &str, name: Option<&str>, content: &str) -> AppResult<String> {
        self.create_note_from(dir_rel, name, content, Origin::App)
    }

    /// [`Self::create_note`], recording who wrote it.
    pub fn create_note_from(
        &self,
        dir_rel: &str,
        name: Option<&str>,
        content: &str,
        origin: Origin,
    ) -> AppResult<String> {
        let dir_rel = normalize_rel(dir_rel);
        loop {
            let file = match name {
                Some(n) => {
                    let n = with_md(n.trim());
                    validate_name(&n)?;
                    if self.sibling_exists(&dir_rel, &n, None)? {
                        return Err(AppError::AlreadyExists(join_rel(&dir_rel, &n)));
                    }
                    n
                }
                None => self.unique_name(&dir_rel, UNTITLED, ".md")?,
            };
            let rel = join_rel(&dir_rel, &file);
            // Sealed, so the first real edit becomes its own version.
            if self.write_recorded(&rel, content, true, origin, Expect::Absent)?.is_some() {
                return Ok(rel);
            }
            // Another program made a file there just now.
            if name.is_some() {
                return Err(AppError::AlreadyExists(rel));
            }
        }
    }

    pub fn create_folder(&self, parent_rel: &str, name: &str) -> AppResult<String> {
        let parent_rel = normalize_rel(parent_rel);
        let name = name.trim();
        validate_name(name)?;
        if self.sibling_exists(&parent_rel, name, None)? {
            return Err(AppError::AlreadyExists(join_rel(&parent_rel, name)));
        }
        let rel = join_rel(&parent_rel, name);
        fs::create_dir_all(self.abs(&rel)?)?;
        self.moved_away().remove(&rel);
        Ok(rel)
    }

    /// Where a rename would put `rel`. Notes keep the `.md` extension even if the
    /// user drops it; a case-only rename (`a.md` → `A.md`) is allowed.
    pub fn rename_target(&self, rel: &str, new_name: &str) -> AppResult<String> {
        let rel = normalize_rel(rel);
        let src = self.existing(&rel)?;
        let old_name = file_name(&rel).to_string();
        let new_name = new_name.trim();
        let canvas = |n: &str| n.to_lowercase().ends_with(".canvas");
        let new_name = if src.is_file() && is_note(&old_name) {
            with_md(new_name)
        } else if src.is_file() && canvas(&old_name) && !canvas(new_name) {
            format!("{new_name}.canvas") // boards keep their extension like notes
        } else {
            new_name.to_string()
        };
        validate_name(&new_name)?;
        let dir = parent_rel(&rel).to_string();
        if self.sibling_exists(&dir, &new_name, Some(&old_name))? {
            return Err(AppError::AlreadyExists(join_rel(&dir, &new_name)));
        }
        Ok(join_rel(&dir, &new_name))
    }

    /// Where moving `rel` into folder `new_parent_rel` (`""` = vault root) would put it.
    pub fn move_target(&self, rel: &str, new_parent_rel: &str) -> AppResult<String> {
        let rel = normalize_rel(rel);
        let new_parent_rel = normalize_rel(new_parent_rel);
        self.existing(&rel)?;
        if new_parent_rel == rel || new_parent_rel.starts_with(&format!("{rel}/")) {
            return Err(AppError::InvalidName(new_parent_rel));
        }
        if !self.abs(&new_parent_rel)?.is_dir() {
            return Err(AppError::NotFound(new_parent_rel));
        }
        let name = file_name(&rel).to_string();
        let new_rel = join_rel(&new_parent_rel, &name);
        if new_rel != rel && self.sibling_exists(&new_parent_rel, &name, None)? {
            return Err(AppError::AlreadyExists(new_rel));
        }
        Ok(new_rel)
    }

    /// [`Self::rename_notes`] and then the boards.
    #[cfg(test)]
    pub fn rename(&self, rel: &str, new_name: &str, update_links: bool) -> AppResult<String> {
        let to = self.rename_notes(rel, new_name, update_links)?;
        if update_links {
            let _ = self.retarget_boards(&normalize_rel(rel), &to);
        }
        Ok(to)
    }

    /// [`Self::move_notes`] and then the boards.
    #[cfg(test)]
    pub fn move_to(&self, rel: &str, new_parent_rel: &str, update_links: bool) -> AppResult<String> {
        let to = self.move_notes(rel, new_parent_rel, update_links)?;
        if update_links {
            let _ = self.retarget_boards(&normalize_rel(rel), &to);
        }
        Ok(to)
    }

    /// Canvas cards follow a renamed or moved note too. Apart from the rename, which stands
    /// also when a board can't be changed, and can be run again: a board already changed has
    /// nothing left to change.
    pub fn retarget_boards(&self, from: &str, to: &str) -> AppResult<()> {
        if from != to {
            crate::canvas::retarget(self, from, to)?;
        }
        Ok(())
    }

    /// Renames a note, folder or other file, with the links in other notes when asked. The boards
    /// are left to [`Self::retarget_boards`].
    pub fn rename_notes(&self, rel: &str, new_name: &str, update_links: bool) -> AppResult<String> {
        let to = self.rename_target(rel, new_name)?;
        self.relocate(&normalize_rel(rel), &to, update_links)
    }

    /// [`Self::rename_notes`] for a move into another folder.
    pub fn move_notes(&self, rel: &str, new_parent_rel: &str, update_links: bool) -> AppResult<String> {
        let to = self.move_target(rel, new_parent_rel)?;
        self.relocate(&normalize_rel(rel), &to, update_links)
    }

    /// Notes whose links moving `from` to `to` would change, with their new text.
    /// Paths are where those notes live after the move.
    fn plan_link_updates(&self, from: &str, to: &str) -> AppResult<Vec<LinkUpdate>> {
        let mv = Move { from, to };
        let name_unique = is_note(from) && self.index.name_count(&title_of(from))? == 1;
        let moved = self.index.notes_under(from)?;
        let mut sources = self.index.referrers(from)?;
        sources.extend(moved.iter().cloned());
        sources.sort();
        sources.dedup();
        let mut plan = Vec::new();
        for src in sources {
            let Ok(content) = fs::read_to_string(self.abs(&src)?) else {
                continue;
            };
            let (text, count) = if moved.contains(&src) {
                // Re-base its own relative links first, then fix links to other moved notes.
                let new_src = format!("{to}{}", &src[from.len()..]);
                let (a, n1) = rebase_own_links(&content, &src, &new_src, &mv);
                let (b, n2) = rewrite_links(&a, &new_src, &mv, name_unique);
                (b, n1 + n2)
            } else {
                rewrite_links(&content, &src, &mv, name_unique)
            };
            if count > 0 {
                let path = if moved.contains(&src) { format!("{to}{}", &src[from.len()..]) } else { src.clone() };
                plan.push(LinkUpdate { before_path: src, path, before: content, text, count });
            }
        }
        Ok(plan)
    }

    /// What a rename/move would change in other notes (SCR-15). Nothing is written.
    pub fn preview_relocate(&self, from: &str, to: &str) -> AppResult<Vec<LinkChange>> {
        Ok(self
            .plan_link_updates(&normalize_rel(from), &normalize_rel(to))?
            .into_iter()
            .map(|u| LinkChange { title: title_of(&u.path), path: u.path, count: u.count })
            .collect())
    }

    /// Renames/moves `from` to `to` and, when asked, rewrites links that point at it (FR-LNK-05).
    ///
    /// All or nothing (P9): every note whose links change is checked before anything moves,
    /// and if a step still fails the move and the links already rewritten are put back.
    /// Only if putting back fails too does the error list the notes left to fix by hand.
    ///
    /// Under [`drive::retry_released`] it starts over while a file it needs is held. Once the
    /// file has moved it can't, so a note that gets held only after that is waited for on the
    /// spot.
    fn relocate(&self, from: &str, to: &str, update_links: bool) -> AppResult<String> {
        if from == to {
            return Ok(to.to_string());
        }
        let plan = if update_links { self.plan_link_updates(from, to)? } else { Vec::new() };
        self.check_plan(&plan)?;
        let (from_abs, to_abs) = (self.abs(from)?, self.abs(to)?);
        if !rename_to_free(&from_abs, &to_abs, name_key(from) == name_key(to))? {
            return Err(AppError::AlreadyExists(to.to_string()));
        }
        drive::wait_in_place(|| self.finish_relocate(from, to, &plan))
    }

    /// The rest of [`Self::relocate`], once the file or folder itself has moved.
    fn finish_relocate(&self, from: &str, to: &str, plan: &[LinkUpdate]) -> AppResult<String> {
        let moved_before = self.moved_away().clone();
        self.remember_move(from, to);
        let mut history = None;
        if let Err(e) = self.after_move(from, to, &mut history) {
            return Err(self.undo_relocate(from, to, moved_before, history.as_ref(), plan, None, e));
        }
        for (i, u) in plan.iter().enumerate() {
            if let Err(e) = self.write_tracked(&u.path, &u.text, &u.before) {
                return Err(self.undo_relocate(from, to, moved_before, history.as_ref(), plan, Some(i), e));
            }
        }
        Ok(to.to_string())
    }

    /// Every note a rename/move would rewrite is still there, can be written and is not held
    /// by another program.
    fn check_plan(&self, plan: &[LinkUpdate]) -> AppResult<()> {
        for u in plan {
            let p = self.abs(&u.before_path)?;
            let meta = fs::metadata(&p)?;
            if meta.permissions().readonly() {
                return Err(relocate_error(format!(
                    "'{}' 노트가 읽기 전용이라 링크를 고칠 수 없어 이름을 바꾸지 않았습니다",
                    u.before_path
                )));
            }
            drive::retry_locked(|| drive::check_free(&p)).map_err(|e| {
                relocate_error(format!(
                    "'{}' 노트를 다른 프로그램이 쓰고 있어 링크를 고칠 수 없어 이름을 바꾸지 않았습니다({e})",
                    u.before_path
                ))
            })?;
        }
        Ok(())
    }

    /// Puts a failed rename/move back: the file or folder first, then the links already
    /// rewritten. `failed` is the plan entry that failed (the ones before it were written; its
    /// own text may have been too, if only its records failed); `None` when no link was
    /// written yet. `history` is what the move took along in the history, `None` when that
    /// failed. Returns the error to show, naming what is left if putting back fails too.
    #[allow(clippy::too_many_arguments)]
    fn undo_relocate(
        &self,
        from: &str,
        to: &str,
        moved_before: HashMap<String, String>,
        history: Option<&MovedHistory>,
        plan: &[LinkUpdate],
        failed: Option<usize>,
        cause: AppError,
    ) -> AppError {
        let (done, left) = plan.split_at(failed.unwrap_or(0));
        let why = match failed {
            Some(i) => format!("'{}' 노트의 링크를 고치지 못했습니다({cause})", plan[i].path),
            None => format!("이름 바꾼 기록을 옮기지 못했습니다({cause})"),
        };
        let back = self.abs(to).and_then(|t| Ok((t, self.abs(from)?))).and_then(|(t, f)| {
            // Something another program made at the old name meanwhile must stay.
            if !rename_to_free(&t, &f, name_key(from) == name_key(to))? {
                return Err(AppError::AlreadyExists(from.to_string()));
            }
            Ok(())
        });
        if let Err(e) = back {
            // The move stays, so the links already rewritten are right; the rest are not.
            let rest: Vec<&str> = left.iter().map(|u| u.path.as_str()).collect();
            let rest = if rest.is_empty() {
                String::new()
            } else {
                format!(" 링크를 직접 고칠 노트: {}", rest.join(", "))
            };
            return relocate_error(format!("'{to}'(으)로 옮겼지만 {why}. 되돌리지도 못했습니다({e}).{rest}"));
        }
        self.undo_after_move(from, to, history);
        *self.moved_away() = moved_before;
        let half_done = left.first().filter(|u| {
            let on_disk = self.abs(&u.before_path).ok().and_then(|p| disk_hash(&p).ok().flatten());
            failed.is_some() && on_disk == Some(content_hash(&u.text))
        });
        let mut not_restored = Vec::new();
        for u in done.iter().chain(half_done).rev() {
            if self.restore_text(&u.before_path, &u.text, &u.before).is_err() {
                not_restored.push(u.before_path.as_str());
            }
        }
        if not_restored.is_empty() {
            relocate_error(format!("{why}. 이름 변경을 되돌렸습니다"))
        } else {
            relocate_error(format!(
                "{why}. 이름 변경을 되돌렸지만 다음 노트의 링크는 되돌리지 못했습니다: {}",
                not_restored.join(", ")
            ))
        }
    }

    /// Writes `before` back over `rel` if it still holds `written` (what the app wrote).
    /// A note changed or deleted since is left as it is, and an error comes back.
    /// Only the file decides success: its history and index may be what failed to begin with.
    fn restore_text(&self, rel: &str, written: &str, before: &str) -> AppResult<()> {
        if !self.replace_note(rel, before, Expect::Exactly(&content_hash(written)))? {
            return Err(relocate_error(format!("'{rel}' 노트가 그사이 바뀌었거나 지워졌습니다")));
        }
        self.known().insert(rel.to_string(), content_hash(before));
        let _ = self.history.record(rel, before, Origin::App, true);
        let _ = self.index.upsert_file(&self.root, rel);
        Ok(())
    }

    /// Writes a note on the app's behalf (not from the editor) and keeps history,
    /// index and known hashes in step.
    ///
    /// `before` is the text `content` was made from. Like an editor save
    /// ([`Self::save_note_from`]) it never writes over a change it didn't see: if the file
    /// no longer holds `before` or is gone, nothing is written and an error comes back (P10).
    pub(crate) fn write_tracked(&self, rel: &str, content: &str, before: &str) -> AppResult<()> {
        let base = content_hash(before);
        // Changed outside since the app last saw it, and the watcher hasn't recorded it yet:
        // keep that text as a version before it is rewritten (identical text is skipped).
        if self.known().get(rel) != Some(&base) {
            self.history.record(rel, before, Origin::External, false)?;
        }
        if !self.replace_note(rel, content, Expect::Exactly(&base))? {
            return Err(relocate_error("다른 프로그램이 방금 고치거나 지웠습니다".into()));
        }
        self.known().insert(rel.to_string(), content_hash(content));
        self.history.record(rel, content, Origin::App, true)?;
        self.index.upsert_file(&self.root, rel)
    }

    /// Notes linking to `rel`, with the linking line for context (SCR-07).
    pub fn backlinks(&self, rel: &str) -> AppResult<Vec<Backlink>> {
        let rel = normalize_rel(rel);
        let mut out = Vec::new();
        let mut cache: HashMap<String, Vec<String>> = HashMap::new();
        for LinkRef { path, title, line } in self.index.backlinks(&rel)? {
            let lines = cache.entry(path.clone()).or_insert_with(|| {
                self.abs(&path)
                    .ok()
                    .and_then(|p| fs::read_to_string(p).ok())
                    .map(|s| s.lines().map(str::to_string).collect())
                    .unwrap_or_default()
            });
            let context = lines.get(line.saturating_sub(1) as usize).map(|l| l.trim()).unwrap_or("");
            let context: String = context.chars().take(160).collect();
            out.push(Backlink { path, title, line, context });
        }
        Ok(out)
    }

    /// Sends a file or folder to the OS recycle bin.
    pub fn delete(&self, rel: &str) -> AppResult<()> {
        let rel = normalize_rel(rel);
        let p = self.existing(&rel)?;
        trash::delete(&p).map_err(|e| AppError::Trash(e.to_string()))?;
        // History is kept so deleted notes can be restored (FR-HIS-07).
        self.forget_known(&rel);
        self.forget_moved_into(&rel);
        self.index.remove(&rel)
    }
}

fn relocate_error(msg: String) -> AppError {
    AppError::Io(std::io::Error::other(msg))
}

/// Renames `from` to `to` unless something is there, which a plain rename would replace.
/// Looked at again before every try: another program can make a file there while the app waits
/// for a lock. `same` is for a case-only rename, which sees itself at the new name. Returns
/// false, with nothing moved, when the name is taken.
fn rename_to_free(from: &Path, to: &Path, same: bool) -> std::io::Result<bool> {
    drive::retry_locked(|| {
        if !same && to.try_exists()? {
            return Ok(false);
        }
        fs::rename(from, to).map(|()| true)
    })
}

/// Hash of the file at `p` as [`content_hash`] gives it, or `None` when there is no file.
fn disk_hash(p: &Path) -> std::io::Result<Option<String>> {
    if !p.is_file() {
        return Ok(None);
    }
    Ok(Some(blake3::hash(&fs::read(p)?).to_hex().to_string()))
}

/// A temp file name for writing `name` that no other save uses: hidden (dot first), ending
/// in `.notevine-tmp`, with this process's id and a random part.
pub(crate) fn temp_name(name: &str) -> String {
    use std::hash::{BuildHasher, Hasher};
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    // Each RandomState is seeded randomly by the standard library; the counter and the clock
    // make two names in the same process differ even so.
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u64(SEQ.fetch_add(1, Ordering::Relaxed));
    h.write_u128(std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
    format!(".{name}.{}-{:016x}.notevine-tmp", std::process::id(), h.finish())
}

/// Replaces the file at `path` with `bytes` through a flushed temp file and a rename, so a
/// crash leaves the old or the new file, never a cut one. For app files outside the notes.
pub(crate) fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = path.with_file_name(temp_name(&name));
    let written = drive::wait_together(|| {
        drive::retry_locked(|| write_synced(&tmp, bytes)).and_then(|()| drive::retry_locked(|| fs::rename(&tmp, path)))
    });
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// Writes `bytes` to `path` and flushes them to the disk before returning.
fn write_synced(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut f = fs::File::create(path)?;
    f.write_all(bytes)?;
    f.sync_all()
}

/// The file tree of the folder at `root`. Needs no open vault, so a big folder can be read
/// without holding the vault (see `list_tree`).
pub fn read_tree(root: &Path) -> AppResult<Vec<TreeNode>> {
    Vault::read_dir_rec(root, root)
}

fn title_of(rel: &str) -> String {
    let name = file_name(rel);
    if is_note(name) { name[..name.len() - 3].to_string() } else { name.to_string() }
}

fn with_md(name: &str) -> String {
    if is_note(name) { name.to_string() } else { format!("{name}.md") }
}

/// `canonicalize` on Windows returns `\\?\C:\...`; strip it for display and joins.
pub(crate) fn canonical_root(root: &Path) -> AppResult<PathBuf> {
    if !root.is_dir() {
        return Err(AppError::NotADirectory(root.display().to_string()));
    }
    Ok(strip_verbatim(root.canonicalize()?))
}

pub(crate) fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        (dir, v)
    }

    #[test]
    fn open_creates_app_dir_and_rejects_files() {
        let (dir, _v) = vault();
        assert!(dir.path().join(APP_DIR).is_dir());
        let f = dir.path().join("x.md");
        fs::write(&f, "").unwrap();
        assert!(Vault::open(&f).is_err());
    }

    #[test]
    fn workspace_keeps_tabs_and_reads_files_from_before_tabs() {
        let (dir, v) = vault();
        let ws = Workspace { open_path: Some("b.md".into()), tabs: vec!["a.md".into(), "b.md".into()] };
        v.set_workspace(&ws).unwrap();
        let back = v.workspace();
        assert_eq!(back.open_path.as_deref(), Some("b.md"));
        assert_eq!(back.tabs, ["a.md", "b.md"]);
        fs::write(dir.path().join(APP_DIR).join("workspace.json"), r#"{ "open_path": "a.md" }"#).unwrap();
        let old = v.workspace();
        assert_eq!(old.open_path.as_deref(), Some("a.md"));
        assert!(old.tabs.is_empty());
    }

    #[test]
    fn the_tree_can_be_read_without_the_vault_held() {
        // `list_tree` reads a big folder off the main thread and without the vault lock.
        let (dir, v) = vault();
        fs::create_dir(dir.path().join("폴더")).unwrap();
        fs::write(dir.path().join("폴더/안.md"), "").unwrap();
        fs::write(dir.path().join("a.md"), "").unwrap();
        fn paths(nodes: &[TreeNode], out: &mut Vec<String>) {
            for n in nodes {
                out.push(n.path.clone());
                paths(n.children.as_deref().unwrap_or(&[]), out);
            }
        }
        let (mut loose, mut held) = (Vec::new(), Vec::new());
        paths(&read_tree(v.root()).unwrap(), &mut loose);
        paths(&v.tree().unwrap(), &mut held);
        assert_eq!(loose, held);
        assert_eq!(loose, ["폴더", "폴더/안.md", "a.md"]);
    }

    #[test]
    fn tree_hides_dot_entries_and_sorts_folders_first() {
        let (dir, v) = vault();
        fs::create_dir(dir.path().join("b 폴더")).unwrap();
        fs::create_dir(dir.path().join(".git")).unwrap();
        fs::write(dir.path().join("a.md"), "").unwrap();
        fs::write(dir.path().join("B.md"), "").unwrap();
        fs::write(dir.path().join("그림.png"), "").unwrap();
        fs::write(dir.path().join("b 폴더/안.md"), "").unwrap();
        let t = v.tree().unwrap();
        let names: Vec<_> = t.iter().map(|n| n.name.as_str()).collect();
        assert_eq!(names, ["b 폴더", "a.md", "B.md", "그림.png"]);
        assert_eq!(t[0].children.as_ref().unwrap()[0].path, "b 폴더/안.md");
        assert_eq!(t[3].kind, EntryKind::File);
    }

    #[test]
    fn write_and_read_roundtrip_leaves_no_temp_file() {
        let (dir, v) = vault();
        v.write_note("일지/오늘.md", "# 제목\n본문").unwrap();
        assert_eq!(v.read_note("일지/오늘.md").unwrap(), "# 제목\n본문");
        v.write_note("일지/오늘.md", "바뀜").unwrap();
        assert_eq!(v.read_note("일지/오늘.md").unwrap(), "바뀜");
        let left: Vec<_> = fs::read_dir(dir.path().join("일지")).unwrap().collect();
        assert_eq!(left.len(), 1);
    }

    #[test]
    fn a_leftover_temp_entry_does_not_block_saving() {
        // Another process (the MCP server) or an earlier crash may have left something at
        // the temp name: each save takes its own temp file (P14).
        let (dir, v) = vault();
        fs::create_dir(dir.path().join(".a.md.notevine-tmp")).unwrap();
        v.save_note("a.md", "x", false).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "x");
        let left: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".notevine-tmp") && n != ".a.md.notevine-tmp")
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn an_outside_edit_while_saving_is_kept() {
        // Another program writes the note after the conflict check but before the new text
        // is put in place: its text stays and the editor's goes to a conflict copy (P14).
        let (dir, v) = vault();
        v.create_note("", Some("a"), "처음").unwrap();
        v.read_note("a.md").unwrap();
        let file = dir.path().join("a.md");
        *v.before_replace.lock().unwrap() = Some(Box::new(move || fs::write(file, "밖에서 고침").unwrap()));
        let out = v.save_note("a.md", "내 글", false).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "밖에서 고침");
        let copy = out.conflict.expect("conflict copy");
        assert_eq!(fs::read_to_string(dir.path().join(&copy)).unwrap(), "내 글");
    }

    #[test]
    fn refuses_paths_outside_vault_and_app_dir() {
        let (_d, v) = vault();
        assert!(matches!(v.write_note("../out.md", ""), Err(AppError::OutsideVault(_))));
        assert!(matches!(v.write_note(".app/config.json", ""), Err(AppError::OutsideVault(_))));
    }

    #[test]
    fn create_note_numbers_untitled() {
        let (_d, v) = vault();
        assert_eq!(v.create_note("", None, "").unwrap(), "제목 없음.md");
        assert_eq!(v.create_note("", None, "").unwrap(), "제목 없음 1.md");
        assert_eq!(v.create_note("", Some("회의록"), "x").unwrap(), "회의록.md");
        assert!(matches!(v.create_note("", Some("회의록.MD"), ""), Err(AppError::AlreadyExists(_))));
    }

    #[test]
    fn rename_keeps_extension_and_detects_conflicts() {
        let (_d, v) = vault();
        v.create_note("", Some("a"), "").unwrap();
        v.create_note("", Some("b"), "").unwrap();
        assert_eq!(v.rename("a.md", "새 이름", true).unwrap(), "새 이름.md");
        assert!(matches!(v.rename("b.md", "새 이름", true), Err(AppError::AlreadyExists(_))));
        // case-only rename is allowed
        assert_eq!(v.rename("b.md", "B", true).unwrap(), "B.md");
        assert!(v.read_note("B.md").is_ok());
        v.save_text("보드.canvas", "{}").unwrap();
        assert_eq!(v.rename("보드.canvas", "계획", true).unwrap(), "계획.canvas");
    }

    #[test]
    fn save_note_records_history() {
        let (_d, v) = vault();
        v.save_note("a.md", "1", false).unwrap();
        v.save_note("a.md", "2", true).unwrap();
        v.save_note("a.md", "3", false).unwrap();
        let versions = v.history().list("a.md").unwrap();
        assert_eq!(versions.len(), 2);
        assert_eq!(v.history().content(versions[0].id).unwrap(), "3");
        assert!(v.index().has("a.md").unwrap());
        assert_eq!(v.read_note("a.md").unwrap(), "3");
    }

    #[test]
    fn conflicting_external_edit_keeps_both_versions() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "original").unwrap();
        assert_eq!(v.read_note("a.md").unwrap(), "original");
        // another program edits the file while the editor still holds "original"
        fs::write(dir.path().join("a.md"), "from outside").unwrap();
        let out = v.save_note("a.md", "my edit", false).unwrap();
        let conflict = out.conflict.expect("conflict copy");
        assert!(conflict.starts_with("a (충돌 ") && conflict.ends_with(".md"), "{conflict}");
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "from outside");
        assert_eq!(v.read_note(&conflict).unwrap(), "my edit");
        // after reloading, saving works normally again
        v.read_note("a.md").unwrap();
        assert!(v.save_note("a.md", "merged", false).unwrap().conflict.is_none());
    }

    #[test]
    fn external_change_is_recorded_once_and_own_saves_are_ignored() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "mine").unwrap();
        assert!(!v.on_external_change("a.md").unwrap(), "own write is not external");
        fs::write(dir.path().join("a.md"), "theirs").unwrap();
        assert!(v.on_external_change("a.md").unwrap());
        let versions = v.history().list("a.md").unwrap();
        assert_eq!(versions.len(), 2);
        assert_eq!(versions[0].origin, Origin::External);
    }

    /// Review P1: `rename_entry` runs off the main thread, so an autosave for the old path
    /// can wait on the vault lock while the rename runs. It must not bring the old file back,
    /// nor write over the renamed note: it goes to a conflict copy beside it.
    #[test]
    fn a_save_waiting_on_a_rename_goes_to_a_copy_beside_the_renamed_note() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "first").unwrap();
        v.read_note("a.md").unwrap();
        let state = std::sync::Arc::new(Mutex::new(Some(v)));
        // The rename holds the lock, as `with_vault` does, while the editor's save comes in.
        let guard = state.lock().unwrap();
        let saver = {
            let state = state.clone();
            std::thread::spawn(move || {
                let guard = state.lock().unwrap();
                guard.as_ref().unwrap().save_note("a.md", "typed during rename", false).unwrap()
            })
        };
        guard.as_ref().unwrap().rename("a.md", "b", true).unwrap();
        drop(guard);
        let out = saver.join().unwrap();
        assert!(!dir.path().join("a.md").exists(), "the old file came back");
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "first", "the renamed note was overwritten");
        assert_eq!(out.moved.as_deref(), Some("b.md"));
        let conflict = out.conflict.expect("conflict copy");
        assert!(conflict.starts_with("b (충돌 ") && conflict.ends_with(".md"), "{conflict}");
        let v = state.lock().unwrap().take().unwrap();
        assert_eq!(v.read_note(&conflict).unwrap(), "typed during rename");
        assert!(v.history().list("a.md").unwrap().is_empty());
    }

    /// Rule: a late save for an old path never writes over the moved file, even right after
    /// the move and with the moved file unchanged; every one goes to a new copy beside it.
    #[test]
    fn a_late_save_never_overwrites_the_moved_note() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "same").unwrap();
        v.read_note("a.md").unwrap();
        v.rename("a.md", "b", true).unwrap();
        let first = v.save_note("a.md", "late 1", false).unwrap().conflict.expect("conflict copy");
        let second = v.save_note("a.md", "late 2", false).unwrap().conflict.expect("conflict copy");
        assert_ne!(first, second);
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "same");
        assert_eq!(v.read_note(&first).unwrap(), "late 1");
        assert_eq!(v.read_note(&second).unwrap(), "late 2");
        assert!(!dir.path().join("a.md").exists());
    }

    #[test]
    fn a_late_save_into_a_moved_folder_goes_beside_the_moved_note() {
        let (dir, v) = vault();
        v.create_folder("", "f").unwrap();
        v.create_folder("", "g").unwrap();
        v.create_note("f", Some("a"), "x").unwrap();
        v.read_note("f/a.md").unwrap();
        assert_eq!(v.move_to("f", "g", true).unwrap(), "g/f");
        v.rename("g/f", "h", true).unwrap();
        let out = v.save_note("f/a.md", "late", false).unwrap();
        assert_eq!(out.moved.as_deref(), Some("g/h/a.md"));
        let conflict = out.conflict.expect("conflict copy");
        assert!(conflict.starts_with("g/h/a (충돌 "), "{conflict}");
        assert!(!dir.path().join("f").exists());
        assert_eq!(fs::read_to_string(dir.path().join("g/h/a.md")).unwrap(), "x");
        assert_eq!(v.read_note(&conflict).unwrap(), "late");
    }

    #[test]
    fn a_late_save_never_overwrites_a_renamed_note_changed_since() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "first").unwrap();
        v.read_note("a.md").unwrap();
        v.rename("a.md", "b", true).unwrap();
        // the note was opened and edited under its new name before the old save arrived
        v.read_note("b.md").unwrap();
        v.save_note("b.md", "newer", false).unwrap();
        let out = v.save_note("a.md", "older editor", false).unwrap();
        let conflict = out.conflict.expect("conflict copy");
        assert!(conflict.starts_with("b (충돌 "), "{conflict}");
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "newer");
        assert_eq!(v.read_note(&conflict).unwrap(), "older editor");
        assert!(!dir.path().join("a.md").exists());
    }

    #[test]
    fn a_new_note_may_take_a_name_that_was_renamed_away() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "old").unwrap();
        v.rename("a.md", "b", true).unwrap();
        assert_eq!(v.create_note("", Some("a"), "new a").unwrap(), "a.md");
        let out = v.save_note("a.md", "new a, edited", false).unwrap();
        assert!(out.moved.is_none() && out.conflict.is_none());
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "new a, edited");
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "old");
        // even after the new one is deleted outside, a save there stays there
        fs::remove_file(dir.path().join("a.md")).unwrap();
        v.on_external_remove("a.md").unwrap();
        v.save_note("a.md", "again", false).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "again");
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "old");
        // a path nothing was moved from saves as a new file, as before
        assert!(v.save_note("새 폴더/c.md", "c", false).unwrap().moved.is_none());
        assert!(dir.path().join("새 폴더/c.md").is_file());
    }

    #[test]
    fn a_late_board_save_goes_to_a_copy_beside_the_renamed_board() {
        let (dir, v) = vault();
        v.save_text("보드.canvas", "{}").unwrap();
        v.rename("보드.canvas", "계획", true).unwrap();
        let saved = v.save_board("보드.canvas", "{\"nodes\":[]}", None).unwrap();
        assert!(saved.conflict, "{saved:?}");
        assert!(saved.path.starts_with("계획 (충돌 ") && saved.path.ends_with(".canvas"), "{saved:?}");
        assert!(!dir.path().join("보드.canvas").exists());
        assert_eq!(fs::read_to_string(dir.path().join("계획.canvas")).unwrap(), "{}");
        assert_eq!(fs::read_to_string(dir.path().join(&saved.path)).unwrap(), "{\"nodes\":[]}");
    }

    /// Re-review P1-2: once the note a save would follow is deleted, a file made again
    /// under its name (even with the same text) is another note and must not be written over.
    #[test]
    fn a_late_save_does_not_follow_into_a_deleted_and_recreated_note() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "same").unwrap();
        v.read_note("a.md").unwrap();
        v.rename("a.md", "b", true).unwrap();
        fs::remove_file(dir.path().join("b.md")).unwrap();
        v.on_external_remove("b.md").unwrap();
        fs::write(dir.path().join("b.md"), "same").unwrap();
        let out = v.save_note("a.md", "late", false).unwrap();
        assert!(out.moved.is_none() && out.conflict.is_none());
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "same");
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "late");
    }

    /// The same before the watcher reports the delete: the file made again is left alone,
    /// the late save goes to a conflict copy beside it.
    #[test]
    fn a_late_save_never_writes_over_a_recreated_note() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "same").unwrap();
        v.read_note("a.md").unwrap();
        v.rename("a.md", "b", true).unwrap();
        fs::remove_file(dir.path().join("b.md")).unwrap();
        fs::write(dir.path().join("b.md"), "same").unwrap();
        let out = v.save_note("a.md", "late", false).unwrap();
        let conflict = out.conflict.expect("conflict copy");
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "same");
        assert_eq!(v.read_note(&conflict).unwrap(), "late");
        assert!(!dir.path().join("a.md").exists());
    }

    #[test]
    fn a_late_board_save_does_not_follow_into_a_removed_board() {
        let (dir, v) = vault();
        v.save_text("보드.canvas", "{}").unwrap();
        v.rename("보드.canvas", "계획", true).unwrap();
        fs::remove_file(dir.path().join("계획.canvas")).unwrap();
        fs::write(dir.path().join("계획.canvas"), "{}").unwrap();
        // before the watcher: a copy beside the board made again
        let saved = v.save_board("보드.canvas", "{\"a\":1}", None).unwrap();
        let copy = saved.path;
        assert!(saved.conflict);
        assert!(copy.starts_with("계획 (충돌 ") && copy.ends_with(".canvas"), "{copy}");
        assert_eq!(fs::read_to_string(dir.path().join("계획.canvas")).unwrap(), "{}");
        // after it: the late save stays on its own path
        v.on_external_remove("계획.canvas").unwrap();
        assert_eq!(v.save_board("보드.canvas", "{\"a\":2}", None).unwrap().path, "보드.canvas");
        assert_eq!(fs::read_to_string(dir.path().join("계획.canvas")).unwrap(), "{}");
    }

    /// Re-review P1-1, not fixed here: after `a` is renamed to `b` and a new note is made as
    /// `a`, the first editor's late save for `a.md` writes over the new note. It happened
    /// before the rename change too (checked on 7c280c9). Both editors save by the same path
    /// with nothing else to tell them apart, so the vault alone cannot know which one is
    /// late; the save needs an editor token (which file it opened) from the front end.
    #[test]
    #[ignore = "needs an editor token from the front end (re-review P1-1)"]
    fn a_late_save_does_not_overwrite_a_new_note_at_the_old_name() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "first").unwrap();
        v.read_note("a.md").unwrap();
        v.rename("a.md", "b", true).unwrap();
        v.create_note("", Some("a"), "brand new a").unwrap();
        let _ = v.save_note("a.md", "old editor", false).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "brand new a");
    }

    #[test]
    fn rename_carries_history_and_index() {
        let (_d, v) = vault();
        v.create_folder("", "f").unwrap();
        v.create_note("f", Some("a"), "x").unwrap();
        v.rename("f", "g", true).unwrap();
        assert_eq!(v.history().list("g/a.md").unwrap().len(), 1);
        assert!(v.index().has("g/a.md").unwrap());
        assert!(!v.index().has("f/a.md").unwrap());
    }

    #[test]
    fn rename_rewrites_links_in_other_notes_after_preview() {
        let (dir, v) = vault();
        v.create_folder("", "30 조사자료").unwrap();
        v.create_note("30 조사자료", Some("회의록"), "본문").unwrap();
        v.create_folder("", "일지").unwrap();
        v.create_note("일지", Some("a"), "[[회의록|어제]] [자료](../30%20조사자료/회의록.md)").unwrap();
        let preview = v.preview_relocate("30 조사자료/회의록.md", "30 조사자료/회의록 1027.md").unwrap();
        assert_eq!(preview.len(), 1);
        assert_eq!((preview[0].path.as_str(), preview[0].count), ("일지/a.md", 2));
        // preview writes nothing
        assert!(fs::read_to_string(dir.path().join("일지/a.md")).unwrap().contains("[[회의록|"));

        v.rename("30 조사자료/회의록.md", "회의록 1027", true).unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("일지/a.md")).unwrap(),
            "[[회의록 1027|어제]] [자료](../30%20조사자료/회의록%201027.md)"
        );
        assert_eq!(v.backlinks("30 조사자료/회의록 1027.md").unwrap().len(), 2);
    }

    fn set_readonly(p: &Path, on: bool) {
        let mut perm = fs::metadata(p).unwrap().permissions();
        perm.set_readonly(on);
        fs::set_permissions(p, perm).unwrap();
    }

    #[test]
    fn a_rename_whose_links_cannot_all_be_fixed_does_not_start() {
        // A note that links to it can't be written: nothing moves and no link changes (P9).
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 비").unwrap();
        v.create_note("", Some("d"), "[[a]] 디").unwrap();
        set_readonly(&dir.path().join("d.md"), true);
        let r = v.rename("a.md", "c", true);
        set_readonly(&dir.path().join("d.md"), false);
        assert!(r.is_err());
        assert!(dir.path().join("a.md").is_file());
        assert!(!dir.path().join("c.md").exists());
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "[[a]] 비");
        assert_eq!(fs::read_to_string(dir.path().join("d.md")).unwrap(), "[[a]] 디");
        assert!(v.index().has("a.md").unwrap());
    }

    #[test]
    fn a_rename_that_fails_halfway_is_undone() {
        // The second link fix fails after the first was written: the rename and the first
        // fix are undone, so no note is left with half its links changed (P9).
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 비").unwrap();
        v.create_note("", Some("d"), "[[a]] 디").unwrap();
        let d = dir.path().join("d.md");
        let d2 = d.clone();
        *v.before_replace.lock().unwrap() = Some(Box::new(move || set_readonly(&d2, true)));
        let r = v.rename("a.md", "c", true);
        set_readonly(&d, false);
        let msg = r.unwrap_err().to_string();
        assert!(msg.contains("d.md"), "{msg}");
        assert!(dir.path().join("a.md").is_file());
        assert!(!dir.path().join("c.md").exists());
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "[[a]] 비");
        assert_eq!(fs::read_to_string(&d).unwrap(), "[[a]] 디");
        assert!(v.index().has("a.md").unwrap());
        assert!(!v.index().has("c.md").unwrap());
        assert_eq!(v.history().list("a.md").unwrap().len(), 1);
        assert_eq!(v.backlinks("a.md").unwrap().len(), 2);
        // Once the problem is gone the rename goes through.
        assert_eq!(v.rename("a.md", "c", true).unwrap(), "c.md");
        assert_eq!(fs::read_to_string(&d).unwrap(), "[[c]] 디");
    }

    #[test]
    fn a_link_fix_never_writes_over_an_outside_edit_made_meanwhile() {
        // Another program edits a linking note while the rename rewrites it: its edit stays
        // and the rename is undone rather than half done (P10).
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 원래").unwrap();
        let b = dir.path().join("b.md");
        let b2 = b.clone();
        *v.before_replace.lock().unwrap() = Some(Box::new(move || fs::write(b2, "[[a]] 밖에서 고침").unwrap()));
        let r = v.rename("a.md", "c", true);
        assert_eq!(fs::read_to_string(&b).unwrap(), "[[a]] 밖에서 고침");
        assert!(r.is_err());
        assert!(dir.path().join("a.md").is_file());
    }

    #[test]
    fn a_link_fix_keeps_an_unseen_outside_edit_in_history() {
        // The note was changed outside before the rename and the app hadn't recorded it yet:
        // that text is kept as a version before its links are rewritten (P10).
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 원래").unwrap();
        fs::write(dir.path().join("b.md"), "[[a]] 밖에서 고침").unwrap();
        v.rename("a.md", "c", true).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "[[c]] 밖에서 고침");
        let versions = v.history().list("b.md").unwrap();
        assert_eq!(versions.len(), 3, "created, outside edit, link fix");
        assert_eq!(versions[1].origin, Origin::External);
    }

    /// Makes recording a version of `path` fail, as a broken or full disk would.
    fn break_history_of(dir: &Path, path: &str) {
        let db = rusqlite::Connection::open(dir.join(APP_DIR).join("history.db")).unwrap();
        db.execute_batch(&format!(
            "CREATE TRIGGER broken BEFORE INSERT ON versions WHEN NEW.path = '{path}'
             BEGIN SELECT RAISE(ABORT, 'broken'); END;"
        ))
        .unwrap();
    }

    #[test]
    fn an_undone_rename_also_restores_the_note_whose_record_failed() {
        // The note's text was written and only its history record failed: undoing the rename
        // has to put that note back too, or its link points at a name that is gone (P9).
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 비").unwrap();
        break_history_of(dir.path(), "b.md");
        let msg = v.rename("a.md", "c", true).unwrap_err().to_string();
        assert!(dir.path().join("a.md").is_file());
        assert_eq!(fs::read_to_string(dir.path().join("b.md")).unwrap(), "[[a]] 비");
        assert!(msg.ends_with("이름 변경을 되돌렸습니다"), "{msg}");
        assert_eq!(v.backlinks("a.md").unwrap().len(), 1);
    }

    #[test]
    fn a_folder_move_that_fails_halfway_puts_its_own_notes_back() {
        let (dir, v) = vault();
        v.create_folder("", "f").unwrap();
        v.create_folder("", "g").unwrap();
        v.create_note("", Some("y"), "").unwrap();
        v.create_note("f", Some("a"), "[y](../y.md)").unwrap();
        v.create_note("", Some("z"), "[a](f/a.md)").unwrap();
        let z = dir.path().join("z.md");
        let z2 = z.clone();
        *v.before_replace.lock().unwrap() = Some(Box::new(move || set_readonly(&z2, true)));
        let r = v.move_to("f", "g", true);
        set_readonly(&z, false);
        assert!(r.is_err());
        assert!(!dir.path().join("g/f").exists());
        assert_eq!(fs::read_to_string(dir.path().join("f/a.md")).unwrap(), "[y](../y.md)");
        assert_eq!(fs::read_to_string(&z).unwrap(), "[a](f/a.md)");
        assert_eq!(v.backlinks("f/a.md").unwrap().len(), 1);
        assert_eq!(v.backlinks("y.md").unwrap().len(), 1);
    }

    #[test]
    fn undoing_a_rename_never_replaces_a_file_made_at_the_old_name() {
        // Another program makes a file at the old name while the links are rewritten: the
        // rename can't be undone over it, and the error says which links are left (P9).
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 비").unwrap();
        let (a, b) = (dir.path().join("a.md"), dir.path().join("b.md"));
        *v.before_replace.lock().unwrap() = Some(Box::new(move || {
            fs::write(a, "새로 만든 글").unwrap();
            fs::write(b, "[[a]] 밖에서 고침").unwrap();
        }));
        let msg = v.rename("a.md", "c", true).unwrap_err().to_string();
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "새로 만든 글");
        assert_eq!(fs::read_to_string(dir.path().join("c.md")).unwrap(), "본문");
        assert!(msg.contains("링크를 직접 고칠 노트: b.md"), "{msg}");
    }

    #[test]
    fn moving_a_note_rebases_its_own_relative_links() {
        let (dir, v) = vault();
        v.create_folder("", "a").unwrap();
        v.create_folder("", "b").unwrap();
        v.create_note("b", Some("y"), "").unwrap();
        v.create_note("a", Some("x"), "[y](../b/y.md)").unwrap();
        v.create_folder("a", "sub").unwrap();
        v.move_to("a/x.md", "a/sub", true).unwrap();
        assert_eq!(fs::read_to_string(dir.path().join("a/sub/x.md")).unwrap(), "[y](../../b/y.md)");
        assert_eq!(v.backlinks("b/y.md").unwrap().len(), 1);
    }

    #[test]
    fn opening_a_note_without_history_records_its_text_first() {
        let (dir, v) = vault();
        fs::write(dir.path().join("old.md"), "원래 내용").unwrap();
        v.read_note("old.md").unwrap();
        v.save_note("old.md", "고친 내용", false).unwrap();
        let versions = v.history().list("old.md").unwrap();
        assert_eq!(versions.len(), 2);
        assert_eq!(v.history().content(versions[1].id).unwrap(), "원래 내용");
        v.read_note("old.md").unwrap();
        assert_eq!(v.history().list("old.md").unwrap().len(), 2, "only once");
    }

    #[test]
    fn move_into_folder_and_refuse_self_nesting() {
        let (_d, v) = vault();
        v.create_folder("", "f").unwrap();
        v.create_folder("f", "g").unwrap();
        v.create_note("", Some("n"), "").unwrap();
        assert_eq!(v.move_to("n.md", "f/g", true).unwrap(), "f/g/n.md");
        assert!(v.move_to("f", "f/g", true).is_err());
        assert_eq!(v.move_to("f/g", "", true).unwrap(), "g");
    }

    struct DriveVault {
        _dir: tempfile::TempDir,
        root: PathBuf,
        base: PathBuf,
        roots: Vec<DriveRoot>,
    }

    fn in_drive() -> DriveVault {
        let dir = tempfile::tempdir().unwrap();
        let top = strip_verbatim(dir.path().canonicalize().unwrap());
        let root = top.join("Drive").join("노트");
        fs::create_dir_all(&root).unwrap();
        let drive = top.join("Drive").display().to_string();
        let roots = vec![DriveRoot { kind: DriveKind::Google, name: String::new(), root: drive.clone(), start: drive }];
        DriveVault { root, base: top.join("local"), roots, _dir: dir }
    }

    #[test]
    fn a_drive_vault_keeps_its_databases_off_the_drive() {
        let d = in_drive();
        let v = Vault::open_placed(&d.root, &d.base, &d.roots).unwrap();
        let app = d.root.join(APP_DIR);
        assert_eq!(v.store_dir(), crate::drive::local_store(&d.base, &d.root));
        assert_eq!(v.info().drive, Some(DriveKind::Google));
        assert!(v.info().store_on_this_pc);
        assert!(v.store_dir().join("history.db").exists());
        assert!(crate::index::file_in(&v.store_dir()).exists());
        assert!(!app.join("history.db").exists());
        assert!(!app.join("index.db").exists());
        assert!(app.is_dir(), "settings still sync through .app");
    }

    #[test]
    fn a_drive_vault_keeps_its_open_tabs_on_this_pc() {
        let d = in_drive();
        let v = Vault::open_placed(&d.root, &d.base, &d.roots).unwrap();
        v.set_workspace(&Workspace { open_path: Some("a.md".into()), tabs: vec![] }).unwrap();
        assert!(v.store_dir().join("workspace.json").exists());
        assert!(!d.root.join(APP_DIR).join("workspace.json").exists());
        assert_eq!(v.workspace().open_path.as_deref(), Some("a.md"));
    }

    #[test]
    fn a_folder_outside_any_drive_stays_as_it_was() {
        let d = in_drive();
        let v = Vault::open_placed(&d.root, &d.base, &[]).unwrap();
        assert_eq!(v.store_dir(), d.root.join(APP_DIR));
        assert_eq!(v.info().drive, None);
        assert!(!v.info().store_on_this_pc);
        assert!(d.root.join(APP_DIR).join("history.db").exists());
    }

    #[test]
    fn a_note_is_fetched_outside_the_lock_only_in_a_drive_vault() {
        let d = in_drive();
        let v = Vault::open_placed(&d.root, &d.base, &d.roots).unwrap();
        v.write_note("a.md", "x").unwrap();
        assert_eq!(v.fetch_target("a.md").unwrap(), Some(d.root.join("a.md")));
        let (_dir, plain) = vault();
        plain.write_note("a.md", "x").unwrap();
        assert_eq!(plain.fetch_target("a.md").unwrap(), None);
    }

    #[test]
    fn drive_conflicts_are_listed_only_in_a_drive_vault() {
        let d = in_drive();
        let v = Vault::open_placed(&d.root, &d.base, &d.roots).unwrap();
        v.write_note("폴더/회의.md", "a").unwrap();
        v.write_note("폴더/회의 (1).md", "b").unwrap();
        let found = v.drive_conflicts().unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].copy, "폴더/회의 (1).md");
        assert_eq!(found[0].original, "폴더/회의.md");
        let (_dir, plain) = vault();
        plain.write_note("회의.md", "a").unwrap();
        plain.write_note("회의 (1).md", "b").unwrap();
        assert!(plain.drive_conflicts().unwrap().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn a_note_held_by_a_sync_app_is_saved_once_it_is_free() {
        use std::os::windows::fs::OpenOptionsExt;
        let (dir, v) = vault();
        let file = dir.path().join("a.md");
        fs::write(&file, "old").unwrap();
        let held = fs::OpenOptions::new().read(true).share_mode(0).open(&file).unwrap();
        let free = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            drop(held);
        });
        v.write_note("a.md", "new").unwrap();
        free.join().unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "new");
    }

    #[cfg(windows)]
    #[test]
    fn a_change_to_an_online_only_note_does_not_download_it() {
        let (dir, v) = vault();
        let file = dir.path().join("a.md");
        fs::write(&file, "드라이브의 본문").unwrap();
        crate::drive::mark_online_only(&file);
        assert!(v.is_online_only("a.md"));
        assert!(!v.on_external_change("a.md").unwrap());
        assert!(v.history().list("a.md").unwrap().is_empty());
    }

    /// Waits until `ready` says so (at most 5 s), as another program watching the folder would.
    fn wait_until(ready: impl Fn() -> bool) {
        let end = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !ready() && std::time::Instant::now() < end {
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
    }

    /// Holds `file` so it can be read and written but not renamed or replaced, as a sync app
    /// does; `meanwhile` runs while the app is waiting to try again, then the file is let go.
    #[cfg(windows)]
    fn held_while(file: &Path, meanwhile: impl FnOnce() + Send + 'static) -> std::thread::JoinHandle<()> {
        use std::os::windows::fs::OpenOptionsExt;
        let held = fs::OpenOptions::new().read(true).share_mode(3).open(file).unwrap();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            meanwhile();
            std::thread::sleep(std::time::Duration::from_millis(100));
            drop(held);
        })
    }

    #[cfg(windows)]
    #[test]
    fn an_outside_edit_while_a_save_waits_for_a_lock_is_kept() {
        // The check passes, the file is held, and it changes before the next try (P14).
        let (dir, v) = vault();
        v.create_note("", Some("a"), "원래").unwrap();
        let a = dir.path().join("a.md");
        let (a2, held) = (a.clone(), std::sync::Arc::new(Mutex::new(None)));
        let held2 = held.clone();
        *v.before_replace.lock().unwrap() = Some(Box::new(move || {
            let a3 = a2.clone();
            *held2.lock().unwrap() = Some(held_while(&a2, move || fs::write(a3, "밖에서 고침").unwrap()));
        }));
        let out = v.save_note("a.md", "편집기 글", true).unwrap();
        held.lock().unwrap().take().unwrap().join().unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), "밖에서 고침");
        let copy = out.conflict.expect("goes to a conflict copy");
        assert_eq!(fs::read_to_string(dir.path().join(copy)).unwrap(), "편집기 글");
    }

    #[cfg(windows)]
    #[test]
    fn a_save_waits_until_the_note_can_be_read_to_check_it() {
        // Held without even reading allowed: the check itself has to wait, not fail the save.
        use std::os::windows::fs::OpenOptionsExt;
        let (dir, v) = vault();
        v.create_note("", Some("a"), "원래").unwrap();
        let a = dir.path().join("a.md");
        let held = fs::OpenOptions::new().read(true).share_mode(0).open(&a).unwrap();
        let free = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(150));
            drop(held);
        });
        let out = v.save_note("a.md", "편집기 글", true);
        free.join().unwrap();
        assert!(out.unwrap().conflict.is_none());
        assert_eq!(fs::read_to_string(&a).unwrap(), "편집기 글");
    }

    #[cfg(windows)]
    #[test]
    fn undoing_a_rename_checks_the_old_name_again_at_every_try() {
        // The old name is free at first; another program takes it while the undo waits (P9).
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 비").unwrap();
        let (a, b, c) = (dir.path().join("a.md"), dir.path().join("b.md"), dir.path().join("c.md"));
        let held = std::sync::Arc::new(Mutex::new(None));
        let (a2, c2, held2) = (a.clone(), c.clone(), held.clone());
        *v.before_replace.lock().unwrap() = Some(Box::new(move || {
            fs::write(b, "[[a]] 밖에서 고침").unwrap(); // makes the link fix fail
            *held2.lock().unwrap() = Some(held_while(&c2, move || fs::write(a2, "새로 만든 글").unwrap()));
        }));
        let msg = v.rename("a.md", "c", true).unwrap_err().to_string();
        held.lock().unwrap().take().unwrap().join().unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), "새로 만든 글");
        assert_eq!(fs::read_to_string(&c).unwrap(), "본문");
        assert!(msg.contains("되돌리지도 못했습니다"), "{msg}");
        assert_eq!(v.history().list("c.md").unwrap().len(), 1, "its history stays with it");
    }

    #[cfg(windows)]
    #[test]
    fn a_rename_never_replaces_a_file_made_at_the_new_name_while_it_waits() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        let (a, c) = (dir.path().join("a.md"), dir.path().join("c.md"));
        let c2 = c.clone();
        let held = held_while(&a, move || fs::write(c2, "밖에서 만든 글").unwrap());
        let r = v.rename("a.md", "c", true);
        held.join().unwrap();
        assert!(matches!(r, Err(AppError::AlreadyExists(_))), "{r:?}");
        assert_eq!(fs::read_to_string(&c).unwrap(), "밖에서 만든 글");
        assert_eq!(fs::read_to_string(&a).unwrap(), "본문");
        assert_eq!(v.history().list("a.md").unwrap().len(), 1);
    }

    /// Plays another program taking the very name the app is about to write in `dir`.
    /// Returns where that name ends up.
    fn take_the_name_being_written(dir: &Path, v: &Vault) -> std::sync::Arc<Mutex<PathBuf>> {
        let taken = std::sync::Arc::new(Mutex::new(PathBuf::new()));
        let (dir, taken2) = (dir.to_path_buf(), taken.clone());
        *v.before_replace.lock().unwrap() = Some(Box::new(move || {
            let tmp = fs::read_dir(&dir)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .find(|n| n.ends_with(".notevine-tmp"))
                .unwrap();
            // ".<name>.<pid>-<random>.notevine-tmp"
            let name = tmp[1..].trim_end_matches(".notevine-tmp").rsplit_once('.').unwrap().0;
            let path = dir.join(name);
            fs::write(&path, "밖에서 만든 글").unwrap();
            *taken2.lock().unwrap() = path;
        }));
        taken
    }

    #[test]
    fn a_conflict_copy_never_replaces_a_file_made_at_its_name() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "원래").unwrap();
        fs::write(dir.path().join("a.md"), "밖에서 고침").unwrap();
        let taken = take_the_name_being_written(dir.path(), &v);
        let copy = v.save_note("a.md", "편집기 글", true).unwrap().conflict.unwrap();
        let taken = taken.lock().unwrap().clone();
        assert!(taken.to_string_lossy().contains("충돌"), "{taken:?}");
        assert_eq!(fs::read_to_string(&taken).unwrap(), "밖에서 만든 글");
        assert_eq!(fs::read_to_string(dir.path().join(&copy)).unwrap(), "편집기 글");
        assert_eq!(v.history().list(&copy).unwrap().len(), 1);
        assert!(v.index().has(&copy).unwrap());
    }

    #[test]
    fn a_board_conflict_copy_never_replaces_a_file_made_at_its_name() {
        let (dir, v) = vault();
        v.save_text("계획.canvas", "{}").unwrap();
        v.rename("계획.canvas", "일정", true).unwrap();
        let taken = take_the_name_being_written(dir.path(), &v);
        let saved = v.save_board("계획.canvas", "{\"nodes\":[]}", None).unwrap();
        let taken = taken.lock().unwrap().clone();
        assert!(saved.conflict);
        assert_eq!(fs::read_to_string(&taken).unwrap(), "밖에서 만든 글");
        assert_eq!(fs::read_to_string(dir.path().join(&saved.path)).unwrap(), "{\"nodes\":[]}");
    }

    /// The board as the page read it, another program's text on disk, and the page's own.
    const BOARD: &str = "{\"nodes\":[]}";
    const BOARD_OUTSIDE: &str = "{\"nodes\":[],\"밖\":1}";
    const BOARD_MINE: &str = "{\"nodes\":[],\"앱\":1}";

    fn assert_board_conflict(dir: &Path, saved: &BoardSaved) {
        assert!(saved.conflict && !saved.moved, "{saved:?}");
        assert!(saved.path.starts_with("보드 (충돌 ") && saved.path.ends_with(".canvas"), "{saved:?}");
        assert_eq!(fs::read_to_string(dir.join("보드.canvas")).unwrap(), BOARD_OUTSIDE);
        assert_eq!(fs::read_to_string(dir.join(&saved.path)).unwrap(), BOARD_MINE);
    }

    #[test]
    fn a_board_save_never_writes_over_an_outside_edit() {
        let (dir, v) = vault();
        v.save_text("보드.canvas", BOARD).unwrap();
        fs::write(dir.path().join("보드.canvas"), BOARD_OUTSIDE).unwrap();
        assert_board_conflict(dir.path(), &v.save_board("보드.canvas", BOARD_MINE, Some(BOARD)).unwrap());
        // Without the page's text, what the app last knew counts.
        let again = v.save_board("보드.canvas", BOARD_MINE, None).unwrap();
        assert_board_conflict(dir.path(), &again);
        assert_eq!(fs::read_dir(dir.path()).unwrap().filter(|e| e.as_ref().unwrap().path().is_file()).count(), 3);
    }

    #[test]
    fn a_board_read_again_elsewhere_does_not_hide_the_outside_edit() {
        // Any read makes the disk text the app's known one; the page still shows the text before.
        let (dir, v) = vault();
        v.save_text("보드.canvas", BOARD).unwrap();
        fs::write(dir.path().join("보드.canvas"), BOARD_OUTSIDE).unwrap();
        v.read_note("보드.canvas").unwrap();
        assert_board_conflict(dir.path(), &v.save_board("보드.canvas", BOARD_MINE, Some(BOARD)).unwrap());
    }

    #[test]
    fn a_board_unknown_to_the_app_is_not_written_over() {
        // Removed and made again by another program: the watcher forgot the old one.
        let (dir, v) = vault();
        v.save_text("보드.canvas", BOARD).unwrap();
        v.on_external_remove("보드.canvas").unwrap();
        fs::write(dir.path().join("보드.canvas"), BOARD_OUTSIDE).unwrap();
        assert_board_conflict(dir.path(), &v.save_board("보드.canvas", BOARD_MINE, None).unwrap());
    }

    #[test]
    fn boards_saved_in_turn_and_a_board_deleted_outside_are_written() {
        let (dir, v) = vault();
        v.save_text("보드.canvas", BOARD).unwrap();
        assert!(!v.save_board("보드.canvas", BOARD_MINE, Some(BOARD)).unwrap().conflict);
        assert!(!v.save_board("보드.canvas", BOARD, Some(BOARD_MINE)).unwrap().conflict);
        fs::remove_file(dir.path().join("보드.canvas")).unwrap();
        assert!(!v.save_board("보드.canvas", BOARD_MINE, Some(BOARD)).unwrap().conflict);
        assert_eq!(fs::read_to_string(dir.path().join("보드.canvas")).unwrap(), BOARD_MINE);
    }

    #[test]
    fn an_outside_edit_right_before_a_board_is_replaced_is_kept() {
        let (dir, v) = vault();
        v.save_text("보드.canvas", BOARD).unwrap();
        let file = dir.path().join("보드.canvas");
        *v.before_replace.lock().unwrap() = Some(Box::new(move || fs::write(file, BOARD_OUTSIDE).unwrap()));
        assert_board_conflict(dir.path(), &v.save_board("보드.canvas", BOARD_MINE, Some(BOARD)).unwrap());
    }

    #[cfg(windows)]
    #[test]
    fn an_outside_edit_while_a_board_save_waits_for_a_lock_is_kept() {
        let (dir, v) = vault();
        v.save_text("보드.canvas", BOARD).unwrap();
        let file = dir.path().join("보드.canvas");
        let held = std::sync::Arc::new(Mutex::new(None));
        let held2 = held.clone();
        *v.before_replace.lock().unwrap() = Some(Box::new(move || {
            let f = file.clone();
            *held2.lock().unwrap() = Some(held_while(&file, move || fs::write(f, BOARD_OUTSIDE).unwrap()));
        }));
        let saved = v.save_board("보드.canvas", BOARD_MINE, Some(BOARD)).unwrap();
        held.lock().unwrap().take().unwrap().join().unwrap();
        assert_board_conflict(dir.path(), &saved);
    }

    #[test]
    fn a_new_note_never_replaces_a_file_made_at_its_name() {
        let (dir, v) = vault();
        take_the_name_being_written(dir.path(), &v);
        assert!(matches!(v.create_note("", Some("a"), "앱"), Err(AppError::AlreadyExists(_))));
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "밖에서 만든 글");
        take_the_name_being_written(dir.path(), &v);
        assert_eq!(v.create_note("", None, "앱").unwrap(), "제목 없음 1.md");
        assert_eq!(fs::read_to_string(dir.path().join("제목 없음.md")).unwrap(), "밖에서 만든 글");
    }

    #[test]
    fn a_link_fix_never_brings_back_a_note_deleted_outside() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 비").unwrap();
        let b = dir.path().join("b.md");
        let b2 = b.clone();
        *v.before_replace.lock().unwrap() = Some(Box::new(move || fs::remove_file(b2).unwrap()));
        let r = v.rename("a.md", "c", true);
        assert!(!b.exists(), "the deleted note must stay deleted");
        let msg = r.unwrap_err().to_string();
        assert!(msg.contains("b.md"), "{msg}");
        assert!(dir.path().join("a.md").is_file());
        assert!(!dir.path().join("c.md").exists());
    }

    #[test]
    fn undoing_a_rename_never_brings_back_a_note_deleted_outside() {
        // b's link is rewritten, then b is deleted while the app is stuck on d (read-only):
        // the undo must not write b again.
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 비").unwrap();
        v.create_note("", Some("d"), "[[a]] 디").unwrap();
        let (b, d) = (dir.path().join("b.md"), dir.path().join("d.md"));
        let (b2, d2) = (b.clone(), d.clone());
        let (tx, rx) = std::sync::mpsc::channel();
        *v.before_replace.lock().unwrap() = Some(Box::new(move || {
            set_readonly(&d2, true);
            let t = std::thread::spawn(move || {
                wait_until(|| fs::read_to_string(&b2).is_ok_and(|s| s.contains("[[c]]")));
                std::thread::sleep(std::time::Duration::from_millis(300));
                fs::remove_file(&b2).unwrap();
            });
            tx.send(t).unwrap();
        }));
        let r = v.rename("a.md", "c", true);
        rx.recv().unwrap().join().unwrap();
        set_readonly(&d, false);
        assert!(!b.exists(), "the deleted note must stay deleted");
        let msg = r.unwrap_err().to_string();
        assert!(msg.contains("b.md"), "{msg}");
        assert!(dir.path().join("a.md").is_file());
        assert_eq!(fs::read_to_string(&d).unwrap(), "[[a]] 디");
    }

    #[test]
    fn link_fixes_and_undo_do_not_remake_a_deleted_folder() {
        let (dir, v) = vault();
        assert!(v.write_tracked("f/b.md", "[[c]]", "[[a]]").is_err());
        assert!(v.restore_text("f/b.md", "[[c]]", "[[a]]").is_err());
        assert!(!dir.path().join("f").exists());
    }

    #[test]
    fn an_editor_save_still_writes_a_note_deleted_outside() {
        // Unlike link fixes: the text open in the editor would be lost otherwise.
        let (dir, v) = vault();
        v.create_note("", Some("a"), "원래").unwrap();
        fs::remove_file(dir.path().join("a.md")).unwrap();
        let out = v.save_note("a.md", "편집기 글", true).unwrap();
        assert!(out.conflict.is_none());
        assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "편집기 글");
    }

    /// Versions of `path`, newest first, as text.
    fn texts(v: &Vault, path: &str) -> Vec<String> {
        v.history().list(path).unwrap().iter().map(|m| v.history().content(m.id).unwrap()).collect()
    }

    #[test]
    fn a_rename_whose_history_could_not_move_leaves_the_other_notes_history() {
        // A deleted note left history at the new name. Moving a's history there fails, so
        // the undo has none to bring back: what is at the new name is the other note's.
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.history().record("c.md", "지운 노트", Origin::App, true).unwrap();
        rusqlite::Connection::open(dir.path().join(APP_DIR).join("history.db"))
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER broken BEFORE UPDATE ON versions WHEN OLD.path = 'a.md'
                 BEGIN SELECT RAISE(ABORT, 'broken'); END;",
            )
            .unwrap();
        assert!(v.rename("a.md", "c", true).is_err());
        assert!(dir.path().join("a.md").is_file());
        assert_eq!(texts(&v, "a.md"), ["본문"]);
        assert_eq!(texts(&v, "c.md"), ["지운 노트"]);
        assert!(v.index().has("a.md").unwrap());
    }

    #[test]
    fn undoing_a_rename_moves_back_only_the_history_it_moved() {
        let (dir, v) = vault();
        v.create_note("", Some("a"), "본문").unwrap();
        v.create_note("", Some("b"), "[[a]] 비").unwrap();
        v.history().record("c.md", "지운 노트", Origin::App, true).unwrap();
        let b = dir.path().join("b.md");
        *v.before_replace.lock().unwrap() = Some(Box::new(move || fs::write(b, "[[a]] 밖에서 고침").unwrap()));
        assert!(v.rename("a.md", "c", true).is_err());
        assert!(dir.path().join("a.md").is_file());
        assert_eq!(texts(&v, "a.md"), ["본문"]);
        assert_eq!(texts(&v, "c.md"), ["지운 노트"]);
    }

    #[test]
    fn undoing_a_folder_move_keeps_both_histories_apart() {
        // The moved note's own link is rewritten first, which records a version at the new
        // path. The undo takes that one back too, and leaves (and never rewrites) the
        // history another note left there, even one still open for bundling.
        let (dir, v) = vault();
        v.create_folder("", "f").unwrap();
        v.create_folder("", "g").unwrap();
        v.create_note("", Some("y"), "").unwrap();
        v.create_note("f", Some("a"), "[y](../y.md)").unwrap();
        v.create_note("", Some("z"), "[a](f/a.md)").unwrap();
        v.history().record("g/f/a.md", "지운 노트", Origin::App, false).unwrap();
        v.history().record("g/f/b.md", "지운 노트 2", Origin::App, false).unwrap();
        let z = dir.path().join("z.md");
        let z2 = z.clone();
        *v.before_replace.lock().unwrap() = Some(Box::new(move || set_readonly(&z2, true)));
        let r = v.move_to("f", "g", true);
        set_readonly(&z, false);
        assert!(r.is_err());
        assert_eq!(texts(&v, "g/f/a.md"), ["지운 노트"]);
        assert_eq!(texts(&v, "g/f/b.md"), ["지운 노트 2"]);
        assert_eq!(texts(&v, "f/a.md"), ["[y](../y.md)", "[y](../../y.md)", "[y](../y.md)"]);
        assert!(texts(&v, "f/b.md").is_empty());
    }

    /// One save, held for reading first and from 2.5 s on only for replacing: its waits are one
    /// wait long in all.
    #[cfg(windows)]
    #[test]
    fn the_waits_of_one_save_add_up_to_about_three_seconds() {
        use std::os::windows::fs::OpenOptionsExt;
        let (dir, v) = vault();
        v.create_note("", Some("a"), "원래").unwrap();
        let a = dir.path().join("a.md");
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let first = fs::OpenOptions::new().read(true).share_mode(0).open(&a).unwrap();
        let holder = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(2500));
            drop(first);
            let second = fs::OpenOptions::new().read(true).share_mode(3).open(&a).unwrap();
            let _ = rx.recv();
            drop(second);
        });
        let start = std::time::Instant::now();
        let out = v.save_note("a.md", "편집기 글", false);
        let took = start.elapsed();
        tx.send(()).unwrap();
        holder.join().unwrap();
        eprintln!("MEASURE vault save given up after {took:?}");
        assert!(out.is_err());
        // Two waits one after the other would take 6 s at least; the rest is disk and load.
        assert!(took < std::time::Duration::from_millis(5900), "{took:?}");
        assert!(took > std::time::Duration::from_millis(2900), "{took:?}");
    }

    /// Between two tries of a save the vault is free. Whatever happens then, the next try goes
    /// by what the save started from.
    #[cfg(windows)]
    #[test]
    fn the_next_try_of_a_save_checks_everything_again() {
        use std::os::windows::fs::OpenOptionsExt;
        // One try against a held a.md: it gives up with nothing changed.
        let held_once = || {
            let (dir, v) = vault();
            v.create_note("", Some("a"), "원래").unwrap();
            let a = dir.path().join("a.md");
            let mut base = SaveBase::default();
            let held = fs::OpenOptions::new().read(true).share_mode(0).open(&a).unwrap();
            let mut tries = 0;
            let _ = crate::drive::retry_released(|| {
                tries += 1;
                if tries > 1 {
                    return Err(AppError::NoVault); // only the first try
                }
                v.save_note_since("a.md", "편집기 글", false, &mut base)
            });
            drop(held);
            assert_eq!(fs::read_to_string(&a).unwrap(), "원래");
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2, "no temp file is left");
            (dir, v, a, base)
        };

        // Changed outside, and read by the app since: still a conflict.
        let (dir, v, a, mut base) = held_once();
        fs::write(&a, "밖에서 고침").unwrap();
        v.read_note("a.md").unwrap();
        let copy = v.save_note_since("a.md", "편집기 글", false, &mut base).unwrap().conflict.expect("conflict copy");
        assert_eq!(fs::read_to_string(&a).unwrap(), "밖에서 고침");
        assert_eq!(fs::read_to_string(dir.path().join(copy)).unwrap(), "편집기 글");

        // Renamed: a copy beside the new place.
        let (dir, v, a, mut base) = held_once();
        v.rename("a.md", "c", true).unwrap();
        let out = v.save_note_since("a.md", "편집기 글", false, &mut base).unwrap();
        assert_eq!(out.moved.as_deref(), Some("c.md"));
        assert!(!a.exists());
        assert_eq!(fs::read_to_string(dir.path().join("c.md")).unwrap(), "원래");

        // Another folder is open: nothing is written into it.
        let (_dir, _v, _a, mut base) = held_once();
        let (dir, other) = vault();
        assert!(matches!(other.save_note_since("a.md", "편집기 글", false, &mut base), Err(AppError::NoVault)));
        assert!(!dir.path().join("a.md").exists());

        // Nothing happened: saved.
        let (_dir, v, a, mut base) = held_once();
        assert!(v.save_note_since("a.md", "편집기 글", false, &mut base).unwrap().conflict.is_none());
        assert_eq!(fs::read_to_string(&a).unwrap(), "편집기 글");
    }
}
