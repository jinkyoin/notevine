//! Note version history in `.app/history.db` (FR-HIS-01·02, DR-03).
//!
//! Snapshot rules:
//! - identical content to the latest version is never stored again;
//! - app saves of the same note within 5 minutes of a bundle's start update that
//!   bundle instead of adding a row, so 30 minutes of typing leaves ~6 versions;
//! - a pause of a minute or more ends the bundle: coming back to edit later
//!   always keeps what was there before (usability test, 2026-10-28);
//! - a forced save (Ctrl+S, leaving the note, app exit, creating a note) always
//!   lands in a version and closes the bundle, so the next edit starts a new one.

use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Serialize;

use crate::error::AppResult;

pub const BUNDLE_MS: i64 = 5 * 60 * 1000;
/// Saves further apart than this are separate edits, not one burst of typing.
pub const IDLE_MS: i64 = 60 * 1000;
const ZSTD_LEVEL: i32 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    /// Saved from the editor.
    App,
    /// Changed by another program (recorded by the watcher, day 3).
    External,
    /// Written by a restore.
    Restore,
    /// Written by an AI tool through the MCP server (`mcp.rs`).
    Mcp,
}

impl Origin {
    fn as_str(self) -> &'static str {
        match self {
            Origin::App => "app",
            Origin::External => "external",
            Origin::Restore => "restore",
            Origin::Mcp => "mcp",
        }
    }

    fn parse(s: &str) -> Origin {
        match s {
            "external" => Origin::External,
            "restore" => Origin::Restore,
            "mcp" => Origin::Mcp,
            _ => Origin::App,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Recorded {
    Skipped,
    Created(i64),
    Updated(i64),
}

#[derive(Debug, Clone, Serialize)]
pub struct VersionMeta {
    pub id: i64,
    pub path: String,
    pub started_at: i64,
    pub saved_at: i64,
    pub size: i64,
    pub origin: Origin,
}

/// How much history there is (FR-HIS-08).
#[derive(Debug, Clone, Serialize)]
pub struct HistoryStats {
    pub versions: i64,
    pub notes: i64,
    /// Compressed note text stored.
    pub stored_bytes: i64,
    /// `history.db` on disk (with its write-ahead log).
    pub file_bytes: i64,
    pub oldest: Option<i64>,
}

/// What [`History::rename_path`] moved, for [`History::undo_rename`].
pub struct MovedHistory {
    /// The versions that moved.
    ids: Vec<i64>,
    /// The newest id at that time: a version with a higher one was recorded after the move.
    last_id: i64,
}

pub struct History {
    conn: Connection,
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl History {
    pub fn open(file: &Path) -> AppResult<Self> {
        let conn = Connection::open(file)?;
        // The app and the MCP server write this file at the same time: wait for the other
        // writer like the search index does, instead of dropping the version (P7). rusqlite
        // already defaults to 5 s; this keeps it so whatever the library's default becomes.
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             CREATE TABLE IF NOT EXISTS versions (
               id           INTEGER PRIMARY KEY,
               path         TEXT    NOT NULL,
               started_at   INTEGER NOT NULL,
               saved_at     INTEGER NOT NULL,
               hash         TEXT    NOT NULL,
               size         INTEGER NOT NULL,
               content_zstd BLOB    NOT NULL,
               origin       TEXT    NOT NULL,
               sealed       INTEGER NOT NULL DEFAULT 0
             );
             CREATE INDEX IF NOT EXISTS versions_path_saved ON versions(path, saved_at);",
        )?;
        Ok(Self { conn })
    }

    /// Adds the versions of another history file that aren't here yet.
    pub fn merge_from(&self, file: &Path) -> AppResult<()> {
        self.conn.execute("ATTACH DATABASE ?1 AS other", [file.to_string_lossy()])?;
        let merged = self.conn.execute_batch(
            "INSERT INTO main.versions (path, started_at, saved_at, hash, size, content_zstd, origin, sealed)
             SELECT o.path, o.started_at, o.saved_at, o.hash, o.size, o.content_zstd, o.origin, o.sealed
             FROM other.versions o
             WHERE NOT EXISTS (SELECT 1 FROM main.versions v
                               WHERE v.path = o.path AND v.saved_at = o.saved_at AND v.hash = o.hash)
             ORDER BY o.id;",
        );
        self.conn.execute_batch("DETACH DATABASE other")?;
        Ok(merged?)
    }

    pub fn record(&self, path: &str, content: &str, origin: Origin, force: bool) -> AppResult<Recorded> {
        self.record_at(path, content, origin, force, now_ms())
    }

    pub fn record_at(&self, path: &str, content: &str, origin: Origin, force: bool, now: i64) -> AppResult<Recorded> {
        let hash = blake3::hash(content.as_bytes()).to_hex().to_string();
        let last: Option<(i64, i64, String, String, bool, i64)> = self
            .conn
            .query_row(
                "SELECT id, started_at, hash, origin, sealed, saved_at FROM versions
                 WHERE path = ?1 ORDER BY saved_at DESC, id DESC LIMIT 1",
                params![path],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .optional()?;

        if let Some((id, _, last_hash, _, _, _)) = &last
            && *last_hash == hash
        {
            if force {
                self.conn.execute("UPDATE versions SET sealed = 1 WHERE id = ?1", params![id])?;
            }
            return Ok(Recorded::Skipped);
        }

        let blob = zstd::encode_all(content.as_bytes(), ZSTD_LEVEL)?;
        let size = content.len() as i64;

        let open_bundle = last.filter(|(_, started, _, last_origin, sealed, saved)| {
            origin == Origin::App
                && Origin::parse(last_origin) == Origin::App
                && !sealed
                && now.saturating_sub(*started) < BUNDLE_MS
                && now.saturating_sub(*saved) < IDLE_MS
        });

        if let Some((id, ..)) = open_bundle {
            self.conn.execute(
                "UPDATE versions SET saved_at = ?2, hash = ?3, size = ?4, content_zstd = ?5, sealed = ?6
                 WHERE id = ?1",
                params![id, now, hash, size, blob, force],
            )?;
            return Ok(Recorded::Updated(id));
        }

        self.conn.execute(
            "INSERT INTO versions (path, started_at, saved_at, hash, size, content_zstd, origin, sealed)
             VALUES (?1, ?2, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![path, now, hash, size, blob, origin.as_str(), force],
        )?;
        Ok(Recorded::Created(self.conn.last_insert_rowid()))
    }

    /// Moves history from a note or folder path to its new path (FR-HIS-07).
    ///
    /// The new path may already have history, left by a note deleted there. It is closed, so
    /// the next save of the moved note never goes into (and over) the other note's version.
    pub fn rename_path(&self, from: &str, to: &str) -> AppResult<MovedHistory> {
        // All or nothing, and the write lock comes first so another writer is waited for.
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE versions SET sealed = 1
             WHERE sealed = 0 AND (path = ?1 OR substr(path, 1, length(?1) + 1) = ?1 || '/')",
            params![to],
        )?;
        let ids = tx
            .prepare(
                "UPDATE versions SET path = ?2 || substr(path, length(?1) + 1)
                 WHERE path = ?1 OR substr(path, 1, length(?1) + 1) = ?1 || '/' RETURNING id",
            )?
            .query_map(params![from, to], |r| r.get(0))?
            .collect::<Result<Vec<i64>, _>>()?;
        let last_id = tx.query_row("SELECT COALESCE(MAX(id), 0) FROM versions", [], |r| r.get(0))?;
        tx.commit()?;
        Ok(MovedHistory { ids, last_id })
    }

    /// Takes back `rename_path(from, to)`: the versions it moved and those recorded for the
    /// note at `to` since. What was at `to` before belongs to another note and stays.
    pub fn undo_rename(&self, from: &str, to: &str, moved: &MovedHistory) -> AppResult<()> {
        let tx = Transaction::new_unchecked(&self.conn, TransactionBehavior::Immediate)?;
        let back = |which: &str, id: i64| {
            tx.prepare_cached(&format!(
                "UPDATE versions SET path = ?1 || substr(path, length(?2) + 1)
                 WHERE {which} AND (path = ?2 OR substr(path, 1, length(?2) + 1) = ?2 || '/')"
            ))?
            .execute(params![from, to, id])
        };
        for id in &moved.ids {
            back("id = ?3", *id)?;
        }
        back("id > ?3", moved.last_id)?;
        tx.commit()?;
        Ok(())
    }

    /// True when `path` has at least one version.
    pub fn has_versions(&self, path: &str) -> AppResult<bool> {
        Ok(self.conn.query_row("SELECT EXISTS(SELECT 1 FROM versions WHERE path = ?1)", params![path], |r| r.get(0))?)
    }

    /// Versions of one note, newest first.
    pub fn list(&self, path: &str) -> AppResult<Vec<VersionMeta>> {
        let mut st = self.conn.prepare(
            "SELECT id, path, started_at, saved_at, size, origin FROM versions
             WHERE path = ?1 ORDER BY saved_at DESC, id DESC",
        )?;
        let rows = st.query_map(params![path], |r| {
            Ok(VersionMeta {
                id: r.get(0)?,
                path: r.get(1)?,
                started_at: r.get(2)?,
                saved_at: r.get(3)?,
                size: r.get(4)?,
                origin: Origin::parse(&r.get::<_, String>(5)?),
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Every path that has history: (path, newest saved_at, version count), newest first.
    pub(crate) fn paths(&self) -> AppResult<Vec<(String, i64, u32)>> {
        let mut st = self.conn.prepare(
            "SELECT path, MAX(saved_at) AS last, COUNT(*) FROM versions GROUP BY path ORDER BY last DESC, path",
        )?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Version and note counts, compressed bytes stored, and the oldest version time.
    pub fn stats(&self) -> AppResult<HistoryStats> {
        Ok(self.conn.query_row(
            "SELECT COUNT(*), COUNT(DISTINCT path), COALESCE(SUM(length(content_zstd)), 0), MIN(saved_at) FROM versions",
            [],
            |r| Ok(HistoryStats { versions: r.get(0)?, notes: r.get(1)?, stored_bytes: r.get(2)?, oldest: r.get(3)?, file_bytes: 0 }),
        )?)
    }

    /// Applies the retention policy (FR-HIS-08) and returns how many versions it
    /// removes; `dry_run` only counts them. Versions older than `thin_days` keep one
    /// per note per day (that day's last); versions older than `delete_days` go.
    /// 0 turns a rule off. Each note's newest version always stays, so a deleted
    /// note can still be brought back.
    pub fn prune(&self, thin_days: u32, delete_days: u32, now: i64, dry_run: bool) -> AppResult<u32> {
        const DAY: i64 = 24 * 60 * 60 * 1000;
        let doomed = "SELECT id FROM (
               SELECT id, saved_at,
                 ROW_NUMBER() OVER (PARTITION BY path ORDER BY saved_at DESC, id DESC) AS newest,
                 ROW_NUMBER() OVER (PARTITION BY path, date(saved_at / 1000, 'unixepoch', 'localtime')
                                    ORDER BY saved_at DESC, id DESC) AS in_day
               FROM versions)
             WHERE newest > 1 AND ((?1 > 0 AND saved_at < ?2 AND in_day > 1) OR (?3 > 0 AND saved_at < ?4))";
        let args = params![thin_days, now - thin_days as i64 * DAY, delete_days, now - delete_days as i64 * DAY];
        if dry_run {
            return Ok(self.conn.query_row(&format!("SELECT COUNT(*) FROM ({doomed})"), args, |r| r.get(0))?);
        }
        Ok(self.conn.execute(&format!("DELETE FROM versions WHERE id IN ({doomed})"), args)? as u32)
    }

    /// Gives the space freed by [`prune`](Self::prune) back to the disk.
    pub fn compact(&self) -> AppResult<()> {
        self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); VACUUM;")?;
        Ok(())
    }

    pub fn content(&self, id: i64) -> AppResult<String> {
        let blob: Vec<u8> =
            self.conn.query_row("SELECT content_zstd FROM versions WHERE id = ?1", params![id], |r| r.get(0))?;
        let bytes = zstd::decode_all(blob.as_slice())?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIN: i64 = 60 * 1000;

    fn history() -> (tempfile::TempDir, History) {
        let dir = tempfile::tempdir().unwrap();
        let h = History::open(&dir.path().join("history.db")).unwrap();
        (dir, h)
    }

    #[test]
    fn skips_identical_content() {
        let (_d, h) = history();
        assert!(matches!(h.record_at("a.md", "x", Origin::App, false, 0).unwrap(), Recorded::Created(_)));
        assert_eq!(h.record_at("a.md", "x", Origin::App, false, 10 * MIN).unwrap(), Recorded::Skipped);
        assert_eq!(h.list("a.md").unwrap().len(), 1);
    }

    #[test]
    fn bundles_saves_within_five_minutes() {
        let (_d, h) = history();
        // 30 minutes of edits every 10 seconds
        for i in 0..180i64 {
            h.record_at("a.md", &format!("v{i}"), Origin::App, false, i * 10_000).unwrap();
        }
        let n = h.list("a.md").unwrap().len();
        assert_eq!(n, 6, "expected ~6 bundles, got {n}");
        // newest bundle holds the latest text
        let newest = h.list("a.md").unwrap()[0].id;
        assert_eq!(h.content(newest).unwrap(), "v179");
    }

    #[test]
    fn forced_save_closes_the_bundle() {
        let (_d, h) = history();
        h.record_at("a.md", "1", Origin::App, false, 0).unwrap();
        // saves 10 s apart: one burst of typing, so only forcing splits it
        assert!(matches!(h.record_at("a.md", "2", Origin::App, true, 10_000).unwrap(), Recorded::Updated(_)));
        assert!(matches!(h.record_at("a.md", "3", Origin::App, false, 20_000).unwrap(), Recorded::Created(_)));
        // forcing with unchanged text seals without adding a row
        assert_eq!(h.record_at("a.md", "3", Origin::App, true, 30_000).unwrap(), Recorded::Skipped);
        assert!(matches!(h.record_at("a.md", "4", Origin::App, false, 40_000).unwrap(), Recorded::Created(_)));
        assert_eq!(h.list("a.md").unwrap().len(), 3);
    }

    #[test]
    fn a_pause_starts_a_new_version() {
        let (_d, h) = history();
        h.record_at("a.md", "김, 이, 박", Origin::App, false, 0).unwrap();
        h.record_at("a.md", "김, 이, 박!", Origin::App, false, 30_000).unwrap(); // still typing
        // two minutes later the user comes back and edits
        h.record_at("a.md", "김, 이, 박, 최", Origin::App, false, 150_000).unwrap();
        let v = h.list("a.md").unwrap();
        assert_eq!(v.len(), 2);
        assert_eq!(h.content(v[1].id).unwrap(), "김, 이, 박!");
    }

    #[test]
    fn other_origins_never_join_an_app_bundle() {
        let (_d, h) = history();
        h.record_at("a.md", "1", Origin::App, false, 0).unwrap();
        h.record_at("a.md", "2", Origin::External, false, MIN).unwrap();
        h.record_at("a.md", "3", Origin::App, false, 2 * MIN).unwrap();
        let origins: Vec<_> = h.list("a.md").unwrap().iter().map(|v| v.origin).collect();
        assert_eq!(origins, [Origin::App, Origin::External, Origin::App]);
    }

    #[test]
    fn rename_path_moves_notes_and_folder_contents_only() {
        let (_d, h) = history();
        for p in ["f/a.md", "f/sub/b.md", "fx.md", "f.md"] {
            h.record_at(p, p, Origin::App, false, 0).unwrap();
        }
        h.rename_path("f", "g").unwrap();
        assert_eq!(h.list("g/a.md").unwrap().len(), 1);
        assert_eq!(h.list("g/sub/b.md").unwrap().len(), 1);
        assert_eq!(h.list("fx.md").unwrap().len(), 1);
        assert_eq!(h.list("f.md").unwrap().len(), 1);
    }

    #[test]
    fn undo_rename_takes_back_what_moved_and_what_was_recorded_since() {
        let (_d, h) = history();
        h.record_at("g/a.md", "other", Origin::App, false, 0).unwrap();
        h.record_at("f/a.md", "mine", Origin::App, true, 1).unwrap();
        let moved = h.rename_path("f", "g").unwrap();
        h.record_at("g/a.md", "mine 2", Origin::App, true, 2).unwrap();
        h.record_at("z.md", "unrelated", Origin::App, true, 3).unwrap();
        h.undo_rename("f", "g", &moved).unwrap();
        let texts = |p: &str| -> Vec<String> { h.list(p).unwrap().iter().map(|v| h.content(v.id).unwrap()).collect() };
        assert_eq!(texts("f/a.md"), ["mine 2", "mine"]);
        assert_eq!(texts("g/a.md"), ["other"]);
        assert_eq!(texts("z.md"), ["unrelated"]);
    }

    #[test]
    fn a_moved_note_never_saves_into_a_version_another_note_left() {
        let (_d, h) = history();
        h.record_at("a.md", "mine", Origin::App, true, 0).unwrap();
        h.record_at("c.md", "other", Origin::App, false, 1_000).unwrap(); // still open
        h.rename_path("a.md", "c.md").unwrap();
        assert!(matches!(h.record_at("c.md", "mine 2", Origin::App, false, 2_000).unwrap(), Recorded::Created(_)));
        assert_eq!(h.list("c.md").unwrap().len(), 3);
    }

    #[test]
    fn notes_are_tracked_separately_and_content_roundtrips() {
        let (_d, h) = history();
        let text = "# 한글 제목\n\n본문 ".repeat(200);
        h.record_at("a.md", &text, Origin::App, false, 0).unwrap();
        h.record_at("b.md", "b", Origin::App, false, 0).unwrap();
        let a = h.list("a.md").unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].size, text.len() as i64);
        assert_eq!(h.content(a[0].id).unwrap(), text);
    }

    #[test]
    fn prune_thins_old_days_deletes_older_and_keeps_each_newest() {
        const DAY: i64 = 24 * 60 * MIN;
        let (_d, h) = history();
        // Noon UTC: minutes apart stay on the same local day in any time zone used here.
        let noon = |d: i64| 20_000 * DAY + d * DAY + 12 * 60 * MIN;
        // a.md: three versions 100 days ago, three 40 days ago, two today.
        for (d, n) in [(-100, 3), (-40, 3), (0, 2)] {
            for i in 0..n {
                h.record_at("a.md", &format!("{d} {i}"), Origin::External, false, noon(d) + i * 10 * MIN).unwrap();
            }
        }
        // gone.md: a deleted note whose only versions are old.
        h.record_at("gone.md", "1", Origin::External, false, noon(-200)).unwrap();
        h.record_at("gone.md", "2", Origin::External, false, noon(-200) + MIN).unwrap();
        let now = noon(0) + 60 * MIN;
        assert_eq!(h.stats().unwrap().versions, 10);

        // Off: nothing goes.
        assert_eq!(h.prune(0, 0, now, false).unwrap(), 0);
        // Thin after 30 days: -100 and -40 keep one each (4 go), gone.md keeps its last (1 goes).
        assert_eq!(h.prune(30, 0, now, true).unwrap(), 5);
        assert_eq!(h.stats().unwrap().versions, 10, "a dry run changes nothing");
        assert_eq!(h.prune(30, 0, now, false).unwrap(), 5);
        let a: Vec<String> = h.list("a.md").unwrap().iter().map(|v| h.content(v.id).unwrap()).collect();
        assert_eq!(a, ["0 1", "0 0", "-40 2", "-100 2"]);
        // Delete after 90 days: a.md's -100 goes; gone.md keeps its newest.
        assert_eq!(h.prune(30, 90, now, false).unwrap(), 1);
        assert_eq!(h.list("a.md").unwrap().len(), 3);
        assert_eq!(h.content(h.list("gone.md").unwrap()[0].id).unwrap(), "2");
        h.compact().unwrap();
        let s = h.stats().unwrap();
        assert_eq!((s.versions, s.notes), (4, 2));
        assert!(s.stored_bytes > 0);
    }
    #[test]
    fn a_save_waits_while_another_process_writes_history() {
        // The app and the MCP server write the same history.db. A version must not be
        // dropped just because the other one held the write lock for a moment (P7).
        let (dir, h) = history();
        let other = Connection::open(dir.path().join("history.db")).unwrap();
        other.execute_batch("BEGIN IMMEDIATE").unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(300));
            other.execute_batch("COMMIT").unwrap();
        });
        let recorded = h.record("a.md", "x", Origin::App, true);
        release.join().unwrap();
        assert!(recorded.is_ok(), "{recorded:?}");
        assert_eq!(h.list("a.md").unwrap().len(), 1);
    }
}
