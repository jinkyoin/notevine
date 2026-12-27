//! PDF 본문 검색 (FR-SRC-08): the text of the vault's PDFs, page by page, and searching it.
//!
//! The PDF engine of the UI (pdfjs) reads the text; this module says which files still need
//! reading, keeps their text in `pdf-text-v<schema>.db` next to the note index, and searches
//! it. Like the index it is a cache: deleting it only means the PDFs are read again. The PDF
//! files themselves are only ever read.

use std::collections::{HashMap, HashSet};
use std::fs::{self, Metadata};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

use rusqlite::{Connection, params, params_from_iter};
use serde::Serialize;
use unicode_normalization::UnicodeNormalization;

use crate::drive;
use crate::error::AppResult;
use crate::paths::{is_hidden, name_key, to_rel};
use crate::search::{SnippetPart, fold, push_part};

const SCHEMA_VERSION: i64 = 1;

const SCHEMA: &str = "
CREATE TABLE pdfs (
  id    INTEGER PRIMARY KEY,
  path  TEXT NOT NULL UNIQUE,
  mtime INTEGER NOT NULL,
  size  INTEGER NOT NULL
);
CREATE TABLE pages (
  pdf_id INTEGER NOT NULL REFERENCES pdfs(id) ON DELETE CASCADE,
  page   INTEGER NOT NULL,          -- 1-based
  text   TEXT NOT NULL,             -- as read, NFC
  flat   TEXT NOT NULL,             -- lower case without spaces, for finding
  PRIMARY KEY (pdf_id, page)
);
";

/// Pages returned at most; `total` counts them all.
const MAX_PAGES: usize = 200;
/// Sentences shown of one page at most.
const PER_PAGE: usize = 3;
/// Characters shown on each side of a match when the sentence doesn't end before.
const BEFORE: usize = 100;
const AFTER: usize = 160;
const ELLIPSIS: &str = "…";

pub fn file_in(store: &Path) -> PathBuf {
    store.join(format!("pdf-text-v{SCHEMA_VERSION}.db"))
}

/// Removes the kept text (best effort); the PDFs are read again at the next PDF search.
pub fn remove_in(store: &Path) {
    remove(&file_in(store));
}

fn remove(file: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let _ = fs::remove_file(format!("{}{suffix}", file.display()));
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PdfFile {
    pub path: String,
    pub mtime: i64,
    pub size: i64,
}

#[derive(Debug, Default, Serialize)]
pub struct PdfScan {
    /// PDFs in the vault.
    pub total: usize,
    /// New or changed since their text was read.
    pub pending: Vec<PdfFile>,
    /// Read, but without any text (scans, pictures).
    pub empty: Vec<String>,
    /// Not on this PC (OneDrive): reading one would download it.
    pub online_only: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PdfHit {
    pub path: String,
    /// 1-based.
    pub page: u32,
    /// The sentence around the match, on one line.
    pub parts: Vec<SnippetPart>,
}

#[derive(Debug, Default, Serialize)]
pub struct PdfSearchResult {
    pub hits: Vec<PdfHit>,
    /// Pages that match, ignoring the limit.
    pub total: u32,
    /// Pages the hits come from.
    pub shown: u32,
    pub took_ms: u32,
}

fn stamp(meta: &Metadata) -> (i64, i64) {
    let mtime = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok());
    (mtime.map_or(0, |d| d.as_millis() as i64), i64::try_from(meta.len()).unwrap_or(i64::MAX))
}

/// Every PDF under `dir`, with whether it is online only. A folder that can't be read is
/// passed over, so it doesn't keep the others from being searched.
fn find_pdfs(root: &Path, dir: &Path, out: &mut Vec<(PdfFile, bool)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Ok(meta) = entry.metadata() else { continue };
        if is_hidden(&name) {
            continue;
        }
        if meta.is_dir() {
            find_pdfs(root, &entry.path(), out);
        } else if meta.is_file()
            && name.to_lowercase().ends_with(".pdf")
            && let Some(path) = to_rel(root, &entry.path())
        {
            let (mtime, size) = stamp(&meta);
            out.push((PdfFile { path, mtime, size }, drive::is_online_only(&meta)));
        }
    }
}

/// White space and characters that take no room, which PDFs put anywhere (also inside a word
/// at the end of a line): left out when comparing.
fn is_gap(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{ad}' | '\u{200b}'..='\u{200d}' | '\u{2060}' | '\u{feff}')
}

/// Letters of scripts that put spaces between words (Latin, Greek, Cyrillic...) and digits.
fn is_spaced(c: char) -> bool {
    c < '\u{1100}' && c.is_alphanumeric()
}

fn flatten(text: &str) -> String {
    text.chars().filter(|c| !is_gap(*c)).map(fold).collect()
}

/// One search term: its characters, and whether a space came before each.
struct Term {
    chars: Vec<char>,
    spaced: Vec<bool>,
}

impl Term {
    fn new(text: &str) -> Option<Self> {
        let (mut chars, mut spaced, mut gap) = (Vec::new(), Vec::new(), false);
        for c in text.nfc() {
            if is_gap(c) {
                gap = true;
            } else {
                chars.push(fold(c));
                spaced.push(gap);
                gap = false;
            }
        }
        (!chars.is_empty()).then_some(Self { chars, spaced })
    }

    fn flat(&self) -> String {
        self.chars.iter().collect()
    }

    /// Where the term is in a page (character ranges). Spaces don't count, except between two
    /// letters of a spaced script: "the rapist" is not "therapist", but "사업관\n리" is "사업관리".
    fn find(&self, page: &Page) -> Vec<(usize, usize)> {
        let n = self.chars.len();
        let mut out = Vec::new();
        let mut i = 0;
        while i + n <= page.flat.len() {
            let fits = page.flat[i..i + n] == self.chars[..]
                && (1..n).all(|k| {
                    self.spaced[k]
                        || page.at[i + k] == page.at[i + k - 1] + 1
                        || !(is_spaced(self.chars[k - 1]) && is_spaced(self.chars[k]))
                });
            if fits {
                out.push((page.at[i], page.at[i + n - 1] + 1));
                i += n;
            } else {
                i += 1;
            }
        }
        out
    }
}

/// A page's characters, and the same without gaps with each one's place in the page.
struct Page {
    chars: Vec<char>,
    flat: Vec<char>,
    at: Vec<usize>,
}

impl Page {
    fn new(text: &str) -> Self {
        let chars: Vec<char> = text.chars().collect();
        let (at, flat) = chars.iter().enumerate().filter(|(_, c)| !is_gap(**c)).map(|(i, c)| (i, fold(*c))).unzip();
        Self { chars, flat, at }
    }

    /// Whether a sentence ends right before `i`.
    fn ends_before(&self, i: usize) -> bool {
        i > 1 && self.chars[i - 1].is_whitespace() && matches!(self.chars[i - 2], '.' | '!' | '?' | '。')
    }

    /// The sentence around a match, cut at a space when it is long.
    fn sentence(&self, (s, e): (usize, usize)) -> (usize, usize) {
        let low = s.saturating_sub(BEFORE);
        let mut from = s;
        while from > low && !self.ends_before(from) {
            from -= 1;
        }
        if from == low && low > 0 && !self.ends_before(from) {
            from = (low..s).find(|&i| self.chars[i].is_whitespace()).unwrap_or(low);
        }
        let high = (e + AFTER).min(self.chars.len());
        let mut to = e;
        while to < high && !self.ends_before(to + 1) {
            to += 1;
        }
        if to == high && high < self.chars.len() && !self.ends_before(to + 1) {
            to = (e..high).rev().find(|&i| self.chars[i].is_whitespace()).unwrap_or(high);
        }
        (from, to)
    }

    /// `from..to` on one line, with the matches marked.
    fn parts(&self, (from, to): (usize, usize), marks: &[(usize, usize)]) -> Vec<SnippetPart> {
        let mut parts = Vec::new();
        if from > 0 && !self.ends_before(from) {
            push_part(&mut parts, ELLIPSIS, false);
        }
        let mut space = false;
        let mut any = false;
        for (i, &c) in self.chars.iter().enumerate().take(to).skip(from) {
            if is_gap(c) {
                space |= c.is_whitespace();
                continue;
            }
            let hit = |i: usize| marks.iter().any(|&(s, e)| s <= i && i < e);
            if space && any {
                push_part(&mut parts, " ", hit(i) && hit(i - 1));
            }
            space = false;
            any = true;
            push_part(&mut parts, c.encode_utf8(&mut [0; 4]), hit(i));
        }
        if self.chars[to..].iter().any(|c| !is_gap(*c)) && !self.ends_before(to + 1) {
            push_part(&mut parts, ELLIPSIS, false);
        }
        parts
    }
}

/// The sentences of a page to show, or None when a term isn't on it. Sentences with the most
/// different terms come first.
fn page_hits(text: &str, terms: &[Term]) -> Option<Vec<Vec<SnippetPart>>> {
    let page = Page::new(text);
    let found: Vec<Vec<(usize, usize)>> = terms.iter().map(|t| t.find(&page)).collect();
    if found.iter().any(Vec::is_empty) {
        return None;
    }
    let mut marks: Vec<(usize, usize)> = found.iter().flatten().copied().collect();
    marks.sort_unstable();
    let mut spans: Vec<((usize, usize), usize)> = Vec::new();
    for &m in &marks {
        if spans.last().is_some_and(|((_, to), _)| m.0 < *to) {
            continue; // in the sentence already taken
        }
        let span = page.sentence(m);
        let terms = found.iter().filter(|f| f.iter().any(|&(s, e)| s >= span.0 && e <= span.1)).count();
        spans.push((span, terms));
    }
    let best = spans.iter().map(|(_, n)| *n).max().unwrap_or(0);
    let shown = spans.iter().filter(|(_, n)| *n == best).take(PER_PAGE);
    Some(shown.map(|(span, _)| page.parts(*span, &marks)).collect())
}

pub struct PdfTexts {
    conn: Connection,
}

impl PdfTexts {
    /// Opens the kept text, starting over when the file is unreadable.
    pub fn open(store: &Path) -> AppResult<Self> {
        let file = file_in(store);
        Self::try_open(&file).or_else(|e| {
            // Another command writing to it is no reason to throw it away.
            if matches!(e.sqlite_error_code(), Some(rusqlite::ErrorCode::DatabaseBusy)) {
                return Err(e.into());
            }
            remove(&file);
            Ok(Self::try_open(&file)?)
        })
    }

    fn try_open(file: &Path) -> rusqlite::Result<Self> {
        let mut conn = Connection::open(file)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
        let version = |c: &Connection| c.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0));
        if version(&conn)? != SCHEMA_VERSION {
            // Two commands may open a new file at once: the second finds it made.
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if version(&tx)? != SCHEMA_VERSION {
                tx.execute_batch(&format!("{SCHEMA} PRAGMA user_version = {SCHEMA_VERSION};"))?;
            }
            tx.commit()?;
        }
        Ok(Self { conn })
    }

    /// Compares the kept text with the PDFs in the folder, and drops that of files gone.
    pub fn scan(&self, root: &Path) -> AppResult<PdfScan> {
        // An unplugged drive or lost network folder is not a folder without PDFs.
        fs::read_dir(root)?;
        let mut files = Vec::new();
        find_pdfs(root, root, &mut files);
        files.sort_by_cached_key(|(f, _)| name_key(&f.path));

        let mut kept: HashMap<String, (i64, i64, bool)> = HashMap::new();
        let mut st = self.conn.prepare(
            "SELECT path, mtime, size, EXISTS (SELECT 1 FROM pages WHERE pdf_id = pdfs.id AND flat <> '') FROM pdfs",
        )?;
        let rows = st.query_map([], |r| Ok((r.get(0)?, (r.get(1)?, r.get(2)?, r.get(3)?))))?;
        for row in rows {
            let (path, v) = row?;
            kept.insert(path, v);
        }

        let here: HashSet<&str> = files.iter().map(|(f, _)| f.path.as_str()).collect();
        for path in kept.keys().filter(|p| !here.contains(p.as_str())) {
            self.conn.execute("DELETE FROM pdfs WHERE path = ?1", params![path])?;
        }

        let mut out = PdfScan { total: files.len(), ..Default::default() };
        for (f, online_only) in files {
            match kept.get(&f.path) {
                Some(&(mtime, size, has_text)) if (mtime, size) == (f.mtime, f.size) => {
                    if !has_text {
                        out.empty.push(f.path);
                    }
                }
                _ if online_only => out.online_only.push(f.path),
                _ => out.pending.push(f),
            }
        }
        Ok(out)
    }

    /// Keeps the text of a PDF, one entry per page. False (nothing kept) when the file changed
    /// or went away since `file` was listed.
    pub fn put(&mut self, root: &Path, file: &PdfFile, pages: &[String]) -> AppResult<bool> {
        let now = fs::metadata(root.join(&file.path)).ok().map(|m| stamp(&m));
        if now != Some((file.mtime, file.size)) {
            return Ok(false);
        }
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM pdfs WHERE path = ?1", params![file.path])?;
        tx.execute(
            "INSERT INTO pdfs (path, mtime, size) VALUES (?1, ?2, ?3)",
            params![file.path, file.mtime, file.size],
        )?;
        let id = tx.last_insert_rowid();
        {
            let mut st = tx.prepare("INSERT INTO pages (pdf_id, page, text, flat) VALUES (?1, ?2, ?3, ?4)")?;
            for (i, raw) in pages.iter().enumerate() {
                let text: String = raw.nfc().map(|c| if c.is_control() && c != '\n' { ' ' } else { c }).collect();
                let flat = flatten(&text);
                if !flat.is_empty() {
                    st.execute(params![id, i as i64 + 1, text, flat])?;
                }
            }
        }
        tx.commit()?;
        Ok(true)
    }

    /// Pages that have every term, in file and page order.
    pub fn search(&self, terms: &[String]) -> AppResult<PdfSearchResult> {
        let started = Instant::now();
        let terms: Vec<Term> = terms.iter().filter_map(|t| Term::new(t)).collect();
        let mut out = PdfSearchResult::default();
        if terms.is_empty() {
            return Ok(out);
        }
        let wh = vec!["instr(g.flat, ?) > 0"; terms.len()].join(" AND ");
        let mut st = self.conn.prepare(&format!(
            "SELECT f.path, g.page, g.text FROM pages g JOIN pdfs f ON f.id = g.pdf_id WHERE {wh} ORDER BY f.path, g.page"
        ))?;
        let mut rows = st.query(params_from_iter(terms.iter().map(Term::flat)))?;
        while let Some(r) = rows.next()? {
            let text: String = r.get(2)?;
            let Some(found) = page_hits(&text, &terms) else { continue };
            out.total += 1;
            if (out.shown as usize) < MAX_PAGES {
                out.shown += 1;
                let (path, page): (String, u32) = (r.get(0)?, r.get(1)?);
                out.hits.extend(found.into_iter().map(|parts| PdfHit { path: path.clone(), page, parts }));
            }
        }
        out.took_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
        Ok(out)
    }
}

pub mod cmd {
    use tauri::State;

    use super::*;
    use crate::commands::{AppState, with_vault};
    use crate::error::AppError;

    /// The open vault's folder and store, refused when another vault than `root` is open now:
    /// reading PDFs takes long enough for the user to switch meanwhile.
    fn places(state: &State<AppState>, root: &str) -> AppResult<(PathBuf, PathBuf)> {
        with_vault(state, |v| {
            if v.info().root != root {
                return Err(AppError::VaultChanged(root.to_string()));
            }
            Ok((v.root().to_path_buf(), v.store_dir()))
        })
    }

    // All off the main thread, and without holding the vault while they work.

    #[tauri::command(async)]
    pub fn pdf_scan(state: State<AppState>, root: String) -> AppResult<PdfScan> {
        let (dir, store) = places(&state, &root)?;
        PdfTexts::open(&store)?.scan(&dir)
    }

    #[tauri::command(async)]
    pub fn pdf_put_text(
        state: State<AppState>,
        root: String,
        path: String,
        mtime: i64,
        size: i64,
        pages: Vec<String>,
    ) -> AppResult<bool> {
        let (dir, store) = places(&state, &root)?;
        with_vault(&state, |v| v.abs(&path))?; // nothing outside the vault
        PdfTexts::open(&store)?.put(&dir, &PdfFile { path, mtime, size }, &pages)
    }

    #[tauri::command(async)]
    pub fn pdf_search(state: State<AppState>, root: String, terms: Vec<String>) -> AppResult<PdfSearchResult> {
        let (_, store) = places(&state, &root)?;
        PdfTexts::open(&store)?.search(&terms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        root: tempfile::TempDir,
        store: tempfile::TempDir,
    }

    impl Fixture {
        fn new() -> Self {
            Self { root: tempfile::tempdir().unwrap(), store: tempfile::tempdir().unwrap() }
        }
        fn file(&self, rel: &str, bytes: &str) {
            let p = self.root.path().join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, bytes).unwrap();
        }
        fn db(&self) -> PdfTexts {
            PdfTexts::open(self.store.path()).unwrap()
        }
        fn scan(&self) -> PdfScan {
            self.db().scan(self.root.path()).unwrap()
        }
        /// Keeps `pages` as the text of `rel`.
        fn read(&self, rel: &str, pages: &[&str]) {
            self.file(rel, rel);
            let f = self.scan().pending.into_iter().find(|f| f.path == rel).unwrap();
            let pages: Vec<String> = pages.iter().map(|p| p.to_string()).collect();
            assert!(self.db().put(self.root.path(), &f, &pages).unwrap());
        }
        fn search(&self, terms: &[&str]) -> PdfSearchResult {
            self.db().search(&terms.iter().map(|t| t.to_string()).collect::<Vec<_>>()).unwrap()
        }
        fn found(&self, terms: &[&str]) -> Vec<(String, u32)> {
            self.search(terms).hits.into_iter().map(|h| (h.path, h.page)).collect()
        }
    }

    fn text(parts: &[SnippetPart]) -> String {
        parts.iter().map(|p| if p.hit { format!("[{}]", p.text) } else { p.text.clone() }).collect()
    }

    fn at(path: &str, page: u32) -> (String, u32) {
        (path.to_string(), page)
    }

    #[test]
    fn finds_korean_and_english_with_the_page() {
        let f = Fixture::new();
        f.read("자료/계획서.pdf", &["표지", "본 사업의 업무개선 목표를 정한다. 다음 문장이다."]);
        f.read("b.pdf", &["Annual Budget Review"]);
        assert_eq!(f.found(&["무개"]), [at("자료/계획서.pdf", 2)]);
        assert_eq!(f.found(&["budget"]), [at("b.pdf", 1)]);
        assert_eq!(f.found(&["없는말"]), []);
        assert_eq!(text(&f.search(&["무개"]).hits[0].parts), "본 사업의 업[무개]선 목표를 정한다.");
    }

    #[test]
    fn a_word_broken_over_lines_is_found() {
        let f = Fixture::new();
        f.read("a.pdf", &["이번 사업관\n리 계획은 machine\nlearning 을 쓴다", "the rapist"]);
        assert_eq!(f.found(&["사업관리"]), [at("a.pdf", 1)]);
        assert_eq!(f.found(&["machine learning"]), [at("a.pdf", 1)]);
        assert_eq!(f.found(&["therapist"]), [], "English words don't join over a space");
        assert_eq!(text(&f.search(&["사업관리"]).hits[0].parts), "이번 [사업관 리] 계획은 machine learning 을 쓴다");
    }

    #[test]
    fn every_term_has_to_be_on_the_page_and_the_closest_sentence_shows() {
        let f = Fixture::new();
        f.read("a.pdf", &["예산은 많다. 일정은 짧다. 예산과 일정을 함께 본다.", "예산만 있다."]);
        let r = f.search(&["예산", "일정"]);
        assert_eq!((r.total, r.hits.len()), (1, 1));
        assert_eq!(text(&r.hits[0].parts), "[예산]과 [일정]을 함께 본다.");
    }

    #[test]
    fn separate_sentences_are_separate_hits_and_long_ones_are_cut() {
        let f = Fixture::new();
        f.read("a.pdf", &["예산 하나. 둘째 문장. 예산 셋."]);
        let r = f.search(&["예산"]);
        assert_eq!(r.hits.iter().map(|h| text(&h.parts)).collect::<Vec<_>>(), ["[예산] 하나.", "[예산] 셋."]);
        let long = format!("{}핵심 {}", "앞말 ".repeat(100), "뒷말 ".repeat(100));
        f.read("b.pdf", &[&long]);
        let s = text(&f.search(&["핵심"]).hits[0].parts);
        assert!(s.starts_with("…앞말 ") && s.ends_with(" 뒷말…"), "{s}");
        assert!(s.chars().count() < BEFORE + AFTER + 10);
    }

    #[test]
    fn special_characters_and_decomposed_hangul_are_plain_text() {
        let f = Fixture::new();
        f.read("a.pdf", &["달성률 100%_완료 \"인용\" \u{1112}\u{1161}\u{11ab}글"]);
        for t in ["100%_", "\"인용\"", "한글"] {
            assert_eq!(f.found(&[t]).len(), 1, "{t}");
        }
        assert!(f.found(&["100__"]).is_empty());
        assert!(f.found(&["  "]).is_empty());
        assert!(f.found(&[]).is_empty());
    }

    #[test]
    fn only_new_and_changed_files_are_read_again() {
        let f = Fixture::new();
        f.read("a.pdf", &["하나"]);
        f.read("scan.PDF", &["", "  \n"]);
        f.file("노트.md", "x");
        f.file(".app/x.pdf", "x");
        let s = f.scan();
        assert_eq!((s.total, s.pending.len()), (2, 0));
        assert_eq!(s.empty, ["scan.PDF"]);

        f.file("a.pdf", "a longer file");
        assert_eq!(f.scan().pending.iter().map(|p| p.path.as_str()).collect::<Vec<_>>(), ["a.pdf"]);
        fs::remove_file(f.root.path().join("a.pdf")).unwrap();
        assert_eq!(f.scan().total, 1);
        assert!(f.found(&["하나"]).is_empty(), "text of a deleted file is gone");
    }

    #[test]
    fn text_of_a_file_that_changed_meanwhile_is_not_kept() {
        let f = Fixture::new();
        f.file("a.pdf", "x");
        let listed = f.scan().pending.remove(0);
        f.file("a.pdf", "changed");
        assert!(!f.db().put(f.root.path(), &listed, &["옛 글".into()]).unwrap());
        assert!(f.found(&["옛"]).is_empty());
    }

    #[test]
    fn an_unreachable_folder_keeps_the_text() {
        let f = Fixture::new();
        f.read("a.pdf", &["하나"]);
        assert!(f.db().scan(&f.root.path().join("없음")).is_err());
        assert_eq!(f.found(&["하나"]).len(), 1);
    }

    #[test]
    fn a_broken_file_starts_over() {
        let f = Fixture::new();
        fs::write(file_in(f.store.path()), "not a database, but long enough to look like one".repeat(50)).unwrap();
        f.read("a.pdf", &["하나"]);
        assert_eq!(f.found(&["하나"]).len(), 1);
    }

    #[test]
    fn online_only_files_are_not_read() {
        let f = Fixture::new();
        f.file("a.pdf", "x");
        drive::mark_online_only(&f.root.path().join("a.pdf"));
        let s = f.scan();
        drive::mark_local(&f.root.path().join("a.pdf"));
        assert_eq!((s.pending.len(), s.online_only), (0, vec!["a.pdf".to_string()]));
    }

    #[test]
    fn many_matches_are_counted_but_not_all_returned() {
        let f = Fixture::new();
        f.read("a.pdf", &vec!["예산"; MAX_PAGES + 5]);
        let r = f.search(&["예산"]);
        assert_eq!((r.total as usize, r.shown as usize, r.hits.len()), (MAX_PAGES + 5, MAX_PAGES, MAX_PAGES));
    }
}
