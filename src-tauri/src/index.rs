//! Search/link index in `.app/index-v<schema>.db` (DR-02). It is a cache: deleting it or
//! finding it corrupt just means it is rebuilt from the .md files (NFR-REL-03).

use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::Serialize;

use crate::drive::is_online_only;
use crate::error::AppResult;
use crate::parse::{self, LinkKind, ValueType};
use crate::paths::{APP_DIR, is_hidden, is_note, name_key, parent_rel, resolve_rel, to_rel};

/// Bump when the schema or what `parse` extracts changes: an index built by an
/// older version is thrown away and rebuilt from the files.
const SCHEMA_VERSION: i64 = 7;

const SCHEMA: &str = "
CREATE TABLE notes (
  id       INTEGER PRIMARY KEY,
  path     TEXT NOT NULL UNIQUE,
  name_key TEXT NOT NULL,           -- lowercase NFC file name without .md, for link resolution
  path_key TEXT NOT NULL,           -- lowercase NFC vault path without .md
  title    TEXT NOT NULL,
  ctime    INTEGER NOT NULL,
  mtime    INTEGER NOT NULL,
  size     INTEGER NOT NULL,
  fm_error TEXT,
  fm_lines INTEGER NOT NULL DEFAULT 0  -- lines before the body (frontmatter incl. delimiters)
);
CREATE INDEX notes_name_key ON notes(name_key);
CREATE INDEX notes_path_key ON notes(path_key);
CREATE TABLE links (
  src_id     INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  target     TEXT NOT NULL,
  target_key TEXT NOT NULL,         -- lowercase NFC target without .md; markdown links resolved to a vault path
  anchor     TEXT,
  alias      TEXT,
  kind       TEXT NOT NULL,
  line       INTEGER NOT NULL
);
CREATE INDEX links_src ON links(src_id);
CREATE INDEX links_target_key ON links(target_key);
CREATE TABLE tags (
  note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag     TEXT NOT NULL,
  tag_key TEXT NOT NULL
);
CREATE INDEX tags_key ON tags(tag_key);
CREATE INDEX tags_note ON tags(note_id);
CREATE TABLE properties (
  note_id    INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  value_type TEXT NOT NULL
);
CREATE INDEX properties_kv ON properties(key, value);
CREATE INDEX properties_note ON properties(note_id);
CREATE TABLE tasks (
  note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  line    INTEGER NOT NULL,
  done    INTEGER NOT NULL,
  text    TEXT NOT NULL,
  due     TEXT                      -- YYYY-MM-DD or NULL
);
CREATE INDEX tasks_note ON tasks(note_id);
CREATE VIRTUAL TABLE notes_fts USING fts5(title, body, tokenize = 'trigram');
";

pub struct Index {
    conn: Connection,
}

#[derive(Debug, Clone, Serialize)]
pub struct NoteRef {
    pub path: String,
    pub title: String,
    /// Other names from the `aliases` property, as written (left out when none).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
}

/// Property keys whose values are a note's other names: `aliases: [KYWA, 청소년활동진흥원]`.
const ALIAS_KEYS: [&str; 4] = ["aliases", "alias", "Aliases", "Alias"];

/// Whether an alias can stand as a bare `[[target]]`: not empty, no folder, anchor or link marks,
/// and on one line (`aliases: ["AA\n한글"]` can't be written inside `[[ ]]`; no control characters).
pub fn usable_alias(s: &str) -> bool {
    let t = s.trim();
    !t.is_empty() && !t.contains(['/', '[', ']', '|', '#']) && !t.chars().any(char::is_control)
}

/// Order among notes a bare name fits (FR-LNK-06): shallowest folder, then shortest path, then path.
/// The same as [`Index::resolve`]'s SQL: SQLite `length()` counts characters, not bytes, and
/// compares text by bytes, which for UTF-8 is code point order (`&str` `Ord` is the same).
pub(crate) fn rank(path: &str) -> (usize, usize, &str) {
    (path.matches('/').count(), path.chars().count(), path)
}

/// A task box in some note (FR-PRS-09).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TaskRef {
    pub path: String,
    pub title: String,
    pub line: u32,
    pub done: bool,
    pub text: String,
    pub due: Option<String>,
    /// The note's last modified time, ms since epoch.
    pub mtime: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct LinkRef {
    /// The note containing the link.
    pub path: String,
    pub title: String,
    pub line: u32,
}

/// Key a link is stored under. Wiki/embed targets keep their own form (a name, or
/// a vault path when they contain `/`); markdown destinations are resolved
/// against the source note's folder to a vault path.
fn stored_target_key(src: &str, target: &str, kind: &LinkKind) -> String {
    match kind {
        LinkKind::Markdown => resolve_rel(parent_rel(src), target).map(|p| link_key(&p)).unwrap_or_default(),
        _ => link_key(target),
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ScanStats {
    pub indexed: usize,
    pub unchanged: usize,
    pub removed: usize,
}

/// Lowercase NFC link key: "폴더/회의록.md" → "폴더/회의록".
pub fn link_key(target: &str) -> String {
    let k = name_key(target.trim());
    k.strip_suffix(".md").map(str::to_string).unwrap_or(k)
}

/// The size recorded for a note listed without reading it. No file has this size, so
/// the next scan sees a change as soon as the note can be read.
const NOT_READ: i64 = -1;

fn title_of(rel: &str) -> String {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if is_note(name) { name[..name.len() - 3].to_string() } else { name.to_string() }
}

fn kind_str(k: &LinkKind) -> &'static str {
    match k {
        LinkKind::Wiki => "wiki",
        LinkKind::Embed => "embed",
        LinkKind::Markdown => "markdown",
    }
}

fn value_type_str(v: &ValueType) -> &'static str {
    match v {
        ValueType::Text => "text",
        ValueType::Number => "number",
        ValueType::Bool => "bool",
        ValueType::Date => "date",
        ValueType::Url => "url",
        ValueType::List => "list",
    }
}

fn ms(t: std::io::Result<std::time::SystemTime>) -> i64 {
    t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Escapes `%`, `_` and `\` for `LIKE ... ESCAPE '\'`.
pub(crate) fn like_prefix(dir: &str) -> String {
    let mut s = String::new();
    for c in dir.chars() {
        if matches!(c, '%' | '_' | '\\') {
            s.push('\\');
        }
        s.push(c);
    }
    s.push_str("/%");
    s
}

/// The index file in a vault's store folder. Its name carries the schema version, so
/// an older and a newer Notevine (or an MCP server started by an older one) never
/// rebuild each other's index: on Windows a file another process holds open can't be
/// deleted, and the rebuild would fail.
pub fn file_in(store: &Path) -> std::path::PathBuf {
    store.join(format!("index-v{SCHEMA_VERSION}.db"))
}

/// Index files of other schema versions (and the unversioned `index.db` of before).
fn other_versions(store: &Path) -> Vec<std::path::PathBuf> {
    let current = format!("index-v{SCHEMA_VERSION}.db");
    let Ok(entries) = fs::read_dir(store) else { return Vec::new() };
    entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
            let base = name.trim_end_matches("-wal").trim_end_matches("-shm");
            base != current && (base == "index.db" || (base.starts_with("index-v") && base.ends_with(".db")))
        })
        .collect()
}

/// Removes every index file in a store folder, whatever its version (best effort).
pub fn remove_all_in(store: &Path) {
    for f in other_versions(store) {
        let _ = fs::remove_file(f);
    }
    for suffix in ["", "-wal", "-shm"] {
        let _ = fs::remove_file(format!("{}{suffix}", file_in(store).display()));
    }
}

impl Index {
    /// Opens the index of a store folder ([`file_in`]). Index files of other versions
    /// are removed when nothing has them open; one still in use stays for its owner.
    pub fn open_in(store: &Path) -> AppResult<Self> {
        for old in other_versions(store) {
            let _ = fs::remove_file(old);
        }
        Self::open(&file_in(store))
    }

    /// Opens the index, rebuilding the file from scratch when it is missing,
    /// from an older schema, or unreadable.
    pub fn open(file: &Path) -> AppResult<Self> {
        match Self::try_open(file) {
            Ok(ix) => Ok(ix),
            Err(_) => {
                for suffix in ["", "-wal", "-shm"] {
                    let _ = fs::remove_file(format!("{}{suffix}", file.display()));
                }
                Self::try_open(file)
            }
        }
    }

    fn try_open(file: &Path) -> AppResult<Self> {
        let conn = Connection::open(file)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version != SCHEMA_VERSION {
            let tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get(0))?;
            if tables > 0 {
                return Err(rusqlite::Error::InvalidQuery.into()); // stale schema → caller rebuilds
            }
            conn.execute_batch(&format!("BEGIN; {SCHEMA} PRAGMA user_version = {SCHEMA_VERSION}; COMMIT;"))?;
        }
        // Touch every table so a damaged file fails here instead of later.
        conn.query_row("SELECT (SELECT count(*) FROM notes) + (SELECT count(*) FROM notes_fts)", [], |r| {
            r.get::<_, i64>(0)
        })?;
        Ok(Self { conn })
    }

    /// Indexes one note from its text.
    pub fn upsert(&self, rel: &str, content: &str, ctime: i64, mtime: i64, size: i64) -> AppResult<()> {
        let tx = self.conn.unchecked_transaction()?;
        upsert_in(&tx, rel, content, ctime, mtime, size)?;
        tx.commit()?;
        Ok(())
    }

    /// Indexes a note file from disk.
    pub fn upsert_file(&self, root: &Path, rel: &str) -> AppResult<()> {
        let abs = root.join(rel);
        let meta = fs::metadata(&abs)?;
        if is_online_only(&meta) {
            let listed: bool =
                self.conn
                    .query_row("SELECT EXISTS(SELECT 1 FROM notes WHERE path = ?1)", params![rel], |r| r.get(0))?;
            return if listed {
                Ok(())
            } else {
                self.upsert(rel, "", ms(meta.created()), ms(meta.modified()), NOT_READ)
            };
        }
        let content = fs::read_to_string(&abs)?;
        self.upsert(rel, &content, ms(meta.created()), ms(meta.modified()), meta.len() as i64)
    }

    /// Removes a note, or every note under a folder.
    pub fn remove(&self, rel: &str) -> AppResult<()> {
        let tx = self.conn.unchecked_transaction()?;
        delete_note(&tx, rel)?;
        let ids: Vec<i64> = {
            let mut st = tx.prepare("SELECT id FROM notes WHERE path LIKE ?1 ESCAPE '\\'")?;
            st.query_map(params![like_prefix(rel)], |r| r.get(0))?.collect::<Result<_, _>>()?
        };
        for id in ids {
            tx.execute("DELETE FROM notes_fts WHERE rowid = ?1", params![id])?;
            tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Re-keys a renamed/moved note or folder without re-reading files.
    pub fn rename(&self, from: &str, to: &str) -> AppResult<()> {
        let tx = self.conn.unchecked_transaction()?;
        let rows: Vec<(i64, String)> = {
            let mut st = tx.prepare("SELECT id, path FROM notes WHERE path = ?1 OR path LIKE ?2 ESCAPE '\\'")?;
            st.query_map(params![from, like_prefix(from)], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<Result<_, _>>()?
        };
        for (id, path) in rows {
            let new_path = format!("{to}{}", &path[from.len()..]);
            let title = title_of(&new_path);
            if !is_note(&new_path) {
                // renamed away from .md: no longer a note
                tx.execute("DELETE FROM notes_fts WHERE rowid = ?1", params![id])?;
                tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
                continue;
            }
            delete_note(&tx, &new_path)?; // a stale row could hold the target path
            tx.execute(
                "UPDATE notes SET path = ?2, name_key = ?3, path_key = ?4, title = ?5 WHERE id = ?1",
                params![id, new_path, link_key(&title), link_key(&new_path), title],
            )?;
            tx.execute("UPDATE notes_fts SET title = ?2 WHERE rowid = ?1", params![id, title])?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Brings the index in line with the .md files on disk, re-reading only files
    /// whose mtime or size changed since they were indexed.
    pub fn scan(&self, root: &Path) -> AppResult<ScanStats> {
        let mut known: HashMap<String, (i64, i64)> = {
            let mut st = self.conn.prepare("SELECT path, mtime, size FROM notes")?;
            st.query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?))))?.collect::<Result<_, _>>()?
        };
        let mut stats = ScanStats::default();
        let mut changed: Vec<(String, std::path::PathBuf, i64, i64, i64)> = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if is_hidden(&name) || name == APP_DIR {
                    continue;
                }
                let path = entry.path();
                let Ok(meta) = entry.metadata() else { continue };
                if meta.is_dir() {
                    stack.push(path);
                    continue;
                }
                if !is_note(&name) {
                    continue;
                }
                let Some(rel) = to_rel(root, &path) else {
                    continue;
                };
                // Reading it would download it. Keep what is known, or list it by name so
                // links to it still resolve; NOT_READ gets it read once it is on this PC.
                if is_online_only(&meta) {
                    if known.remove(&rel).is_none() {
                        self.upsert(&rel, "", ms(meta.created()), ms(meta.modified()), NOT_READ)?;
                    }
                    stats.unchanged += 1;
                    continue;
                }
                let stamp = (ms(meta.modified()), meta.len() as i64);
                if known.remove(&rel) == Some(stamp) {
                    stats.unchanged += 1;
                    continue;
                }
                changed.push((rel, path, ms(meta.created()), stamp.0, stamp.1));
            }
        }

        // Read and parse in parallel: on a first scan most of the time goes to file
        // reads (antivirus checks each new file) and parsing, not to SQLite.
        let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8);
        let mut done = 0;
        for chunk in changed.chunks(SCAN_BATCH) {
            let per = chunk.len().div_ceil(workers);
            let prepared: Vec<Prepared> = std::thread::scope(|sc| {
                let handles: Vec<_> = chunk
                    .chunks(per.max(1))
                    .map(|part| {
                        sc.spawn(move || {
                            part.iter()
                                // Unreadable files (locked, not UTF-8) are skipped, not fatal.
                                .filter_map(|(rel, path, ctime, mtime, size)| {
                                    let content = fs::read_to_string(path).ok()?;
                                    Some(Prepared::new(rel.clone(), &content, *ctime, *mtime, *size))
                                })
                                .collect::<Vec<_>>()
                        })
                    })
                    .collect();
                handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
            });
            // One transaction per batch: committing per note made a 10k-note first scan take minutes.
            let tx = self.conn.unchecked_transaction()?;
            for p in &prepared {
                write_prepared(&tx, p)?;
            }
            tx.commit()?;
            done += prepared.len();
        }
        stats.indexed = done;
        for gone in known.keys() {
            self.remove(gone)?;
            stats.removed += 1;
        }
        Ok(stats)
    }

    #[cfg(test)]
    pub fn note_count(&self) -> AppResult<i64> {
        Ok(self.conn.query_row("SELECT count(*) FROM notes", [], |r| r.get(0))?)
    }

    /// Drops every row so the next scan re-reads all notes (settings → 인덱스 다시 만들기).
    pub fn clear(&self) -> AppResult<()> {
        self.conn.execute_batch("BEGIN; DELETE FROM notes_fts; DELETE FROM notes; COMMIT;")?;
        Ok(())
    }

    /// Rebuilds the index on a connection of its own, so the vault stays usable meanwhile.
    /// Returns the note count.
    pub fn rebuild(file: &Path, root: &Path) -> AppResult<usize> {
        let ix = Self::open(file)?;
        ix.clear()?;
        let s = ix.scan(root)?;
        Ok(s.indexed + s.unchanged)
    }

    /// Every note, for quick open and `[[` completion.
    pub fn notes(&self) -> AppResult<Vec<NoteRef>> {
        let mut aliases: HashMap<String, Vec<String>> = HashMap::new();
        for (path, alias) in self.alias_rows(None)? {
            aliases.entry(path).or_default().push(alias);
        }
        let mut st = self.conn.prepare("SELECT path, title FROM notes ORDER BY title, path")?;
        let rows = st.query_map([], |r| Ok(NoteRef { path: r.get(0)?, title: r.get(1)?, aliases: Vec::new() }))?;
        let mut notes: Vec<NoteRef> = rows.collect::<Result<_, _>>()?;
        for n in &mut notes {
            if let Some(a) = aliases.remove(&n.path) {
                let own = link_key(&n.title);
                n.aliases = a.into_iter().filter(|a| link_key(a) != own).collect();
            }
        }
        Ok(notes)
    }

    /// Other names (`aliases` property) of every note, or of the note `only`, as
    /// `(path, alias)` in path and written order; unusable and repeated ones left out.
    pub fn alias_rows(&self, only: Option<&str>) -> AppResult<Vec<(String, String)>> {
        let mut st = self.conn.prepare_cached(
            "SELECT n.path, p.value FROM properties p JOIN notes n ON n.id = p.note_id
             WHERE p.key IN (?1, ?2, ?3, ?4) AND (?5 IS NULL OR n.path = ?5)
             ORDER BY n.path, p.rowid",
        )?;
        let rows = st.query_map(params![ALIAS_KEYS[0], ALIAS_KEYS[1], ALIAS_KEYS[2], ALIAS_KEYS[3], only], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut out: Vec<(String, String)> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for row in rows {
            let (path, value) = row?;
            let value = value.trim().to_string();
            if usable_alias(&value) && seen.insert((path.clone(), link_key(&value))) {
                out.push((path, value));
            }
        }
        Ok(out)
    }

    /// The note whose other name is `key` (a [`link_key`]); when several have it, the one
    /// FR-LNK-06 puts first.
    fn resolve_alias(&self, key: &str) -> AppResult<Option<String>> {
        Ok(self
            .alias_rows(None)?
            .into_iter()
            .filter(|(_, a)| link_key(a) == key)
            .map(|(p, _)| p)
            .min_by(|a, b| rank(a).cmp(&rank(b))))
    }

    /// Note a wiki target points at (FR-LNK-06): a vault path when it contains `/`,
    /// otherwise the note with that file name, shallowest folder first, then shortest path.
    /// With no such file name, the note that has it as another name (`aliases`), in the same
    /// order: a file name always wins over an alias.
    pub fn resolve(&self, target: &str) -> AppResult<Option<String>> {
        let key = link_key(target);
        let sql = if key.contains('/') {
            "SELECT path FROM notes WHERE path_key = ?1 LIMIT 1"
        } else {
            "SELECT path FROM notes WHERE name_key = ?1
             ORDER BY length(path) - length(replace(path, '/', '')), length(path), path LIMIT 1"
        };
        let found = self.conn.query_row(sql, params![key], |r| r.get(0)).optional()?;
        if found.is_some() || key.contains('/') || key.is_empty() {
            return Ok(found);
        }
        self.resolve_alias(&key)
    }

    /// Bare link keys (`[[key]]`) that open `rel`: its file name when that wins resolution,
    /// and each of its other names that does.
    pub fn bare_keys(&self, rel: &str) -> AppResult<Vec<String>> {
        let mut keys = Vec::new();
        let name = link_key(&title_of(rel));
        if self.resolve(&name)?.as_deref() == Some(rel) {
            keys.push(name);
        }
        for (_, alias) in self.alias_rows(Some(rel))? {
            let k = link_key(&alias);
            if !keys.contains(&k) && self.resolve(&k)?.as_deref() == Some(rel) {
                keys.push(k);
            }
        }
        Ok(keys)
    }

    /// Number of notes whose file name (without .md) is `name`.
    pub fn name_count(&self, name: &str) -> AppResult<i64> {
        Ok(self
            .conn
            .query_row("SELECT count(*) FROM notes WHERE name_key = ?1", params![link_key(name)], |r| r.get(0))?)
    }

    /// Links in other notes that point at `rel` (FR-LNK-03·04).
    pub fn backlinks(&self, rel: &str) -> AppResult<Vec<LinkRef>> {
        // A bare [[name]] or [[alias]] means this note only if it wins resolution.
        let keys = self.bare_keys(rel)?;
        let marks = (0..keys.len()).map(|i| format!("?{}", i + 3)).collect::<Vec<_>>().join(", ");
        let sql = format!(
            "SELECT n.path, n.title, l.line FROM links l JOIN notes n ON n.id = l.src_id
             WHERE n.path != ?1
               AND (l.target_key = ?2 OR (l.kind != 'markdown' AND l.target_key IN ({marks})))
             ORDER BY n.title, n.path, l.line"
        );
        let mut args: Vec<String> = vec![rel.to_string(), link_key(rel)];
        args.extend(keys);
        let mut st = self.conn.prepare(&sql)?;
        let rows = st.query_map(rusqlite::params_from_iter(args), |r| {
            Ok(LinkRef { path: r.get(0)?, title: r.get(1)?, line: r.get(2)? })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Task boxes of all notes, open ones first; `with_done` adds the finished ones.
    /// Within each: by due date (none last), then the newest note first, then line.
    pub fn tasks(&self, with_done: bool) -> AppResult<Vec<TaskRef>> {
        let mut st = self.conn.prepare(
            "SELECT n.path, n.title, t.line, t.done, t.text, t.due, n.mtime
             FROM tasks t JOIN notes n ON n.id = t.note_id
             WHERE ?1 OR t.done = 0
             ORDER BY t.done, t.due IS NULL, t.due, n.mtime DESC, n.path, t.line",
        )?;
        let rows = st.query_map(params![with_done], |r| {
            Ok(TaskRef {
                path: r.get(0)?,
                title: r.get(1)?,
                line: r.get(2)?,
                done: r.get(3)?,
                text: r.get(4)?,
                due: r.get(5)?,
                mtime: r.get(6)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Notes that may hold links to `rel` or to anything under it (a folder):
    /// the candidates to rewrite on rename/move.
    pub fn referrers(&self, rel: &str) -> AppResult<Vec<String>> {
        let key = link_key(rel);
        let name = link_key(&title_of(rel));
        let mut st = self.conn.prepare(
            "SELECT DISTINCT n.path FROM links l JOIN notes n ON n.id = l.src_id
             WHERE l.target_key = ?1 OR l.target_key LIKE ?2 ESCAPE '\\'
                OR (?3 AND l.kind != 'markdown' AND l.target_key = ?4)
             ORDER BY n.path",
        )?;
        let rows = st.query_map(params![key, like_prefix(&key), is_note(rel), name], |r| r.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Notes at `rel` or under it.
    pub fn notes_under(&self, rel: &str) -> AppResult<Vec<String>> {
        let mut st =
            self.conn.prepare("SELECT path FROM notes WHERE path = ?1 OR path LIKE ?2 ESCAPE '\\' ORDER BY path")?;
        let rows = st.query_map(params![rel, like_prefix(rel)], |r| r.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    #[cfg(test)]
    pub fn has(&self, rel: &str) -> AppResult<bool> {
        Ok(self.conn.query_row("SELECT 1 FROM notes WHERE path = ?1", params![rel], |_| Ok(())).optional()?.is_some())
    }

    /// The underlying connection, for read queries in other modules (search).
    pub(crate) fn conn(&self) -> &Connection {
        &self.conn
    }
}

/// Number of lines before the body (frontmatter incl. delimiters): the count of
/// '\n' in the part of `content` (BOM stripped as `parse` does) that precedes `body`.
fn fm_lines(content: &str, body: &str) -> i64 {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    if !content.ends_with(body) {
        return 0;
    }
    content[..content.len() - body.len()].bytes().filter(|&b| b == b'\n').count() as i64
}

const SCAN_BATCH: usize = 500;

/// Writes one note's rows inside an open transaction.
fn upsert_in(tx: &Transaction, rel: &str, content: &str, ctime: i64, mtime: i64, size: i64) -> AppResult<()> {
    write_prepared(tx, &Prepared::new(rel.to_string(), content, ctime, mtime, size))
}

/// A note parsed off the database thread, ready to be written.
struct Prepared {
    rel: String,
    parsed: parse::Parsed,
    fm_lines: i64,
    ctime: i64,
    mtime: i64,
    size: i64,
}

impl Prepared {
    fn new(rel: String, content: &str, ctime: i64, mtime: i64, size: i64) -> Self {
        let parsed = parse::parse(content);
        let fm_lines = fm_lines(content, &parsed.body);
        Self { rel, parsed, fm_lines, ctime, mtime, size }
    }
}

fn write_prepared(tx: &Transaction, p: &Prepared) -> AppResult<()> {
    let Prepared { rel, parsed, fm_lines, ctime, mtime, size } = p;
    let rel = rel.as_str();
    delete_note(tx, rel)?;
    tx.execute(
        "INSERT INTO notes (path, name_key, path_key, title, ctime, mtime, size, fm_error, fm_lines)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            rel,
            link_key(&title_of(rel)),
            link_key(rel),
            title_of(rel),
            ctime,
            mtime,
            size,
            parsed.frontmatter_error,
            fm_lines
        ],
    )?;
    let id = tx.last_insert_rowid();
    {
        let mut st = tx.prepare_cached(
            "INSERT INTO links (src_id, target, target_key, anchor, alias, kind, line) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        )?;
        for l in &parsed.links {
            let key = stored_target_key(rel, &l.target, &l.kind);
            st.execute(params![id, l.target, key, l.anchor, l.alias, kind_str(&l.kind), l.line])?;
        }
        let mut st = tx.prepare_cached("INSERT INTO tags (note_id, tag, tag_key) VALUES (?1, ?2, ?3)")?;
        for t in &parsed.tags {
            st.execute(params![id, t, name_key(t)])?;
        }
        let mut st =
            tx.prepare_cached("INSERT INTO properties (note_id, key, value, value_type) VALUES (?1, ?2, ?3, ?4)")?;
        for p in &parsed.properties {
            st.execute(params![id, p.key, p.value, value_type_str(&p.value_type)])?;
        }
        let mut st =
            tx.prepare_cached("INSERT INTO tasks (note_id, line, done, text, due) VALUES (?1, ?2, ?3, ?4, ?5)")?;
        for t in &parsed.tasks {
            st.execute(params![id, t.line, t.done, t.text, t.due])?;
        }
    }
    tx.execute(
        "INSERT INTO notes_fts (rowid, title, body) VALUES (?1, ?2, ?3)",
        params![id, title_of(rel), parsed.body],
    )?;
    Ok(())
}

fn delete_note(tx: &Transaction, rel: &str) -> rusqlite::Result<()> {
    if let Some(id) =
        tx.query_row("SELECT id FROM notes WHERE path = ?1", params![rel], |r| r.get::<_, i64>(0)).optional()?
    {
        tx.execute("DELETE FROM notes_fts WHERE rowid = ?1", params![id])?;
        tx.execute("DELETE FROM notes WHERE id = ?1", params![id])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, Index) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join(APP_DIR)).unwrap();
        let ix = Index::open(&dir.path().join(APP_DIR).join("index.db")).unwrap();
        (dir, ix)
    }

    #[test]
    fn rebuild_rereads_a_file_a_scan_would_skip_while_the_vault_stays_open() {
        let (dir, ix) = setup();
        let note = dir.path().join("a.md");
        let tag = || ix.conn.query_row("SELECT tag FROM tags", [], |r| r.get::<_, String>(0)).unwrap();
        fs::write(&note, "#one\n").unwrap();
        ix.scan(dir.path()).unwrap();
        // Same size and same time: a normal scan sees nothing to do.
        let stamp = fs::metadata(&note).unwrap().modified().unwrap();
        fs::write(&note, "#two\n").unwrap();
        fs::File::options().write(true).open(&note).unwrap().set_modified(stamp).unwrap();
        ix.scan(dir.path()).unwrap();
        assert_eq!(tag(), "one");

        let count = Index::rebuild(&dir.path().join(APP_DIR).join("index.db"), dir.path()).unwrap();

        assert_eq!(count, 1);
        assert_eq!(tag(), "two");
    }

    fn count(ix: &Index, sql: &str) -> i64 {
        ix.conn().query_row(sql, [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn fts_trigram_finds_korean_substrings() {
        let (_d, ix) = setup();
        ix.upsert("a.md", "오늘은 업무개선 회의를 했다", 0, 0, 0).unwrap();
        let hits = count(&ix, "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '\"업무개\"'");
        assert_eq!(hits, 1);
    }

    #[test]
    fn stores_parsed_properties_tags_and_links() {
        let (_d, ix) = setup();
        let note = "---\ntype: idea\nstatus: 검토\ntags: [업무개선]\n---\n본문 #자동화 [[회의록|어제 회의]] [자료](폴더/자료%20A.md)\n";
        ix.upsert("a.md", note, 0, 0, 0).unwrap();
        let props: Vec<(String, String)> = {
            let mut st = ix.conn().prepare("SELECT key, value FROM properties ORDER BY key").unwrap();
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
        };
        assert!(props.contains(&("status".into(), "검토".into())));
        assert!(props.contains(&("type".into(), "idea".into())));
        let tags: Vec<String> = {
            let mut st = ix.conn().prepare("SELECT tag FROM tags ORDER BY tag").unwrap();
            st.query_map([], |r| r.get(0)).unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(tags, ["업무개선", "자동화"]);
        let links: Vec<(String, String)> = {
            let mut st = ix.conn().prepare("SELECT target_key, kind FROM links ORDER BY line, kind").unwrap();
            st.query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(Result::unwrap).collect()
        };
        assert_eq!(links, [("폴더/자료 a".into(), "markdown".into()), ("회의록".into(), "wiki".into())]);
        // frontmatter is not part of the searchable body
        assert_eq!(count(&ix, "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '\"status\"'"), 0);
    }

    #[test]
    fn tasks_open_first_by_due_and_follow_the_note() {
        let (_d, ix) = setup();
        ix.upsert(
            "a.md",
            "- [ ] 나중 📅 2026-12-01
- [x] 끝남
- [ ] 기한 없음
",
            0,
            10,
            0,
        )
        .unwrap();
        ix.upsert(
            "b.md",
            "---
x: 1
---
- [ ] 먼저 📅 2026-11-12
",
            0,
            20,
            0,
        )
        .unwrap();
        let open: Vec<(String, u32, String)> =
            ix.tasks(false).unwrap().into_iter().map(|t| (t.path, t.line, t.text)).collect();
        assert_eq!(
            open,
            [
                ("b.md".into(), 4, "먼저 📅 2026-11-12".into()),
                ("a.md".into(), 1, "나중 📅 2026-12-01".into()),
                ("a.md".into(), 3, "기한 없음".into()),
            ]
        );
        let all = ix.tasks(true).unwrap();
        assert_eq!(all.len(), 4);
        assert!(all[3].done && all[3].text == "끝남");
        ix.upsert(
            "a.md",
            "- [x] 나중
",
            0,
            30,
            0,
        )
        .unwrap();
        assert_eq!(ix.tasks(false).unwrap().len(), 1, "a note's old tasks are replaced");
        ix.remove("b.md").unwrap();
        assert!(ix.tasks(false).unwrap().is_empty());
    }

    #[test]
    fn upsert_replaces_previous_rows() {
        let (_d, ix) = setup();
        ix.upsert("a.md", "one", 0, 0, 0).unwrap();
        ix.upsert("a.md", "two", 0, 1, 3).unwrap();
        assert_eq!(ix.note_count().unwrap(), 1);
        assert_eq!(count(&ix, "SELECT count(*) FROM notes_fts"), 1);
    }

    #[test]
    fn rename_and_remove_folder_prefix_only() {
        let (_d, ix) = setup();
        for p in ["f/a.md", "f/sub/b.md", "f_x/c.md", "fx.md"] {
            ix.upsert(p, "x", 0, 0, 0).unwrap();
        }
        ix.rename("f", "g").unwrap();
        assert!(ix.has("g/a.md").unwrap() && ix.has("g/sub/b.md").unwrap());
        assert!(ix.has("f_x/c.md").unwrap(), "LIKE wildcard must not match f_x");
        ix.remove("g").unwrap();
        assert_eq!(ix.note_count().unwrap(), 2);
        let title: String =
            ix.conn().query_row("SELECT title FROM notes WHERE path='fx.md'", [], |r| r.get(0)).unwrap();
        assert_eq!(title, "fx");
    }

    #[test]
    fn scan_is_incremental_and_skips_hidden() {
        let (dir, ix) = setup();
        let root = dir.path();
        fs::create_dir(root.join("일지")).unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        fs::write(root.join("일지/a.md"), "a").unwrap();
        fs::write(root.join("b.md"), "b").unwrap();
        fs::write(root.join("c.png"), "").unwrap();
        fs::write(root.join(".git/x.md"), "").unwrap();
        assert_eq!(ix.scan(root).unwrap(), ScanStats { indexed: 2, unchanged: 0, removed: 0 });
        assert_eq!(ix.scan(root).unwrap(), ScanStats { indexed: 0, unchanged: 2, removed: 0 });
        fs::remove_file(root.join("b.md")).unwrap();
        fs::write(root.join("일지/a.md"), "changed").unwrap();
        assert_eq!(ix.scan(root).unwrap(), ScanStats { indexed: 1, unchanged: 0, removed: 1 });
    }

    #[test]
    fn each_schema_has_its_own_file_and_old_ones_go_when_free() {
        let dir = tempfile::tempdir().unwrap();
        let store = dir.path();
        assert_eq!(file_in(store), store.join(format!("index-v{SCHEMA_VERSION}.db")));
        // An older Notevine (or its MCP server) still has the old index open.
        let legacy = store.join("index.db");
        let old = Connection::open(&legacy).unwrap();
        old.execute_batch("CREATE TABLE notes (id INTEGER); PRAGMA user_version = 5;").unwrap();
        let ix = Index::open_in(store).unwrap();
        ix.upsert("a.md", "- [ ] 일", 0, 0, 0).unwrap();
        assert_eq!(ix.tasks(false).unwrap().len(), 1);
        let v: i64 = old.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, 5, "the other version's index is left alone");
        drop(old);
        drop(ix);
        // Once nothing holds it, the next open clears it away.
        let _ix = Index::open_in(store).unwrap();
        assert!(!legacy.exists());
        assert!(file_in(store).exists());
    }

    #[test]
    fn rebuilds_a_corrupt_file() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("index.db");
        fs::write(&file, "this is not a sqlite database at all, just garbage bytes").unwrap();
        let ix = Index::open(&file).unwrap();
        ix.upsert("a.md", "x", 0, 0, 0).unwrap();
        assert_eq!(ix.note_count().unwrap(), 1);
    }

    #[test]
    fn rebuilds_an_index_from_an_older_version() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("index.db");
        {
            let ix = Index::open(&file).unwrap();
            ix.upsert("a.md", "x", 0, 0, 0).unwrap();
            ix.conn().execute_batch("PRAGMA user_version = 1").unwrap();
        }
        let ix = Index::open(&file).unwrap();
        assert_eq!(ix.note_count().unwrap(), 0, "stale rows must be gone");
    }

    #[test]
    fn resolves_names_and_finds_backlinks() {
        let (_d, ix) = setup();
        ix.upsert("30 조사자료/회의록.md", "", 0, 0, 0).unwrap();
        ix.upsert("보관/old/회의록.md", "", 0, 0, 0).unwrap();
        ix.upsert("일지/a.md", "[[회의록]] 그리고 [자료](../30%20조사자료/회의록.md)", 0, 0, 0).unwrap();
        ix.upsert("b.md", "[[보관/old/회의록|옛 회의록]]", 0, 0, 0).unwrap();
        // shortest path wins for a bare name
        assert_eq!(ix.resolve("회의록").unwrap().as_deref(), Some("30 조사자료/회의록.md"));
        assert_eq!(ix.resolve("보관/OLD/회의록").unwrap().as_deref(), Some("보관/old/회의록.md"));
        assert_eq!(ix.resolve("없는 노트").unwrap(), None);
        let main: Vec<_> = ix.backlinks("30 조사자료/회의록.md").unwrap().into_iter().map(|b| b.path).collect();
        assert_eq!(main, ["일지/a.md", "일지/a.md"]);
        let old: Vec<_> = ix.backlinks("보관/old/회의록.md").unwrap().into_iter().map(|b| b.path).collect();
        assert_eq!(old, ["b.md"]);
        assert_eq!(ix.name_count("회의록").unwrap(), 2);
        assert_eq!(ix.referrers("보관").unwrap(), ["b.md"]);
        assert_eq!(ix.notes_under("보관").unwrap(), ["보관/old/회의록.md"]);
    }

    #[test]
    fn aliases_resolve_after_file_names_and_count_as_backlinks() {
        let (_d, ix) = setup();
        ix.upsert("기관/한국청소년활동진흥원.md", "---\naliases: [KYWA, 진흥원, \"a/b\", \"C#\"]\n---\n", 0, 0, 0)
            .unwrap();
        ix.upsert("x.md", "[[kywa]] [[진흥원#연혁|여기]] [[청소년]]", 0, 0, 0).unwrap();
        // The alias opens the note, ignoring case; unusable values are left out.
        assert_eq!(ix.resolve("KYWA").unwrap().as_deref(), Some("기관/한국청소년활동진흥원.md"));
        assert_eq!(ix.resolve("C#").unwrap(), None);
        let n = ix.notes().unwrap();
        let k = n.iter().find(|n| n.title == "한국청소년활동진흥원").unwrap();
        assert_eq!(k.aliases, ["KYWA", "진흥원"]);
        assert!(n.iter().find(|n| n.path == "x.md").unwrap().aliases.is_empty());
        assert_eq!(ix.backlinks("기관/한국청소년활동진흥원.md").unwrap().len(), 2);

        // A file name wins over an alias.
        ix.upsert("KYWA.md", "", 0, 0, 0).unwrap();
        assert_eq!(ix.resolve("kywa").unwrap().as_deref(), Some("KYWA.md"));
        assert_eq!(ix.backlinks("기관/한국청소년활동진흥원.md").unwrap().len(), 1);
        assert_eq!(ix.backlinks("KYWA.md").unwrap().len(), 1);

        // Two notes with the same alias: the shallower one, as for file names.
        ix.upsert("다른/깊은/진흥.md", "---\naliases:\n  - 진흥원\n---\n", 0, 0, 0).unwrap();
        ix.upsert("얕은.md", "---\nalias: 진흥원\n---\n", 0, 0, 0).unwrap();
        assert_eq!(ix.resolve("진흥원").unwrap().as_deref(), Some("얕은.md"));
        assert_eq!(ix.backlinks("얕은.md").unwrap().len(), 1);
        assert_eq!(ix.backlinks("다른/깊은/진흥.md").unwrap().len(), 0);
    }

    #[test]
    fn stores_frontmatter_line_count() {
        let (_d, ix) = setup();
        ix.upsert("a.md", "\u{feff}---\r\na: 1\r\n---\r\nbody\n", 0, 0, 0).unwrap();
        ix.upsert("b.md", "no frontmatter\n---\nx\n", 0, 0, 0).unwrap();
        let n = |p: &str| -> i64 {
            ix.conn().query_row("SELECT fm_lines FROM notes WHERE path = ?1", params![p], |r| r.get(0)).unwrap()
        };
        assert_eq!(n("a.md"), 3);
        assert_eq!(n("b.md"), 0);
    }

    #[test]
    fn link_keys_ignore_case_and_extension() {
        assert_eq!(link_key("폴더/회의록.MD"), "폴더/회의록");
        assert_eq!(link_key(" Note "), "note");
    }

    const BODY_HITS: &str = "SELECT count(*) FROM notes_fts WHERE notes_fts MATCH '\"업무개선\"'";
    const NOTES: &str = "SELECT count(*) FROM notes";

    #[cfg(windows)]
    #[test]
    fn scan_lists_an_online_only_note_without_reading_it() {
        let (d, ix) = setup();
        let file = d.path().join("a.md");
        fs::write(&file, "업무개선 회의").unwrap();
        crate::drive::mark_online_only(&file);
        ix.scan(d.path()).unwrap();
        assert_eq!(count(&ix, NOTES), 1, "links to it still resolve");
        assert_eq!(count(&ix, BODY_HITS), 0);
        assert_eq!(ix.resolve("a").unwrap().as_deref(), Some("a.md"));
    }

    #[cfg(windows)]
    #[test]
    fn scan_reads_the_note_once_it_is_on_this_pc() {
        let (d, ix) = setup();
        let file = d.path().join("a.md");
        fs::write(&file, "업무개선 회의").unwrap();
        crate::drive::mark_online_only(&file);
        ix.scan(d.path()).unwrap();
        crate::drive::mark_local(&file);
        ix.scan(d.path()).unwrap();
        assert_eq!(count(&ix, BODY_HITS), 1);
    }

    #[cfg(windows)]
    #[test]
    fn freeing_up_space_keeps_what_was_indexed() {
        let (d, ix) = setup();
        let file = d.path().join("a.md");
        fs::write(&file, "업무개선 회의").unwrap();
        ix.scan(d.path()).unwrap();
        crate::drive::mark_online_only(&file);
        ix.scan(d.path()).unwrap();
        ix.upsert_file(d.path(), "a.md").unwrap();
        assert_eq!(count(&ix, NOTES), 1);
        assert_eq!(count(&ix, BODY_HITS), 1);
    }

    #[cfg(windows)]
    #[test]
    fn updating_an_online_only_note_does_not_read_it() {
        let (d, ix) = setup();
        let file = d.path().join("a.md");
        fs::write(&file, "업무개선 회의").unwrap();
        crate::drive::mark_online_only(&file);
        ix.upsert_file(d.path(), "a.md").unwrap();
        assert_eq!(count(&ix, NOTES), 1);
        assert_eq!(count(&ix, BODY_HITS), 0);
    }
}
