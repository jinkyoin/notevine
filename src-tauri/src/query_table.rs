//! Condition table inside a note (FR-PRP-07): the notes matching folder, tag, text and property
//! conditions, sorted and cut to a limit, read from the search index with the search's own rules
//! (tags include nested tags, 3+ character terms go through FTS5 and shorter ones through LIKE,
//! keys and values compare ignoring case and normalization).
//!
//! The `` ```query `` block's text is parsed in TypeScript (`src/lib/queryBlock.ts`); this side
//! gets the parsed request. Nothing here writes to a note.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::time::Instant;

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter};
use serde::{Deserialize, Serialize};
use unicode_normalization::UnicodeNormalization;

use crate::error::AppResult;
use crate::index::{Index, like_prefix};
use crate::paths::name_key;
use crate::search::{TableRow, date_ms, fts_phrase, like_contains};

/// The note's title, its modified time (ms) and its folder, named like the folder table's columns.
pub const TITLE: &str = "\u{0}title";
pub const MODIFIED: &str = "\u{0}mtime";
pub const FOLDER: &str = "\u{0}folder";
/// Rows sent at most, whatever the block asks.
pub const MAX_LIMIT: u32 = 500;
const DEFAULT_LIMIT: u32 = 100;

#[derive(Debug, Default, Clone, Deserialize)]
#[serde(default)]
pub struct TableQuery {
    /// Words and phrases in the title or body; AND.
    pub text: Vec<String>,
    /// Without '#'; AND; a tag also matches tags nested under it.
    pub tags: Vec<String>,
    /// Folders (with their subfolders); OR. Empty: the whole vault.
    pub folders: Vec<String>,
    /// Folders left out (the template folder).
    pub exclude: Vec<String>,
    /// AND.
    pub conds: Vec<Cond>,
    pub sort: Vec<SortKey>,
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Cond {
    pub key: String,
    pub op: CondOp,
    #[serde(default)]
    pub value: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CondOp {
    Eq,
    Ne,
    Contains,
    Empty,
    Filled,
    Gt,
    Ge,
    Lt,
    Le,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SortKey {
    pub key: String,
    #[serde(default)]
    pub desc: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct TableResult {
    pub rows: Vec<TableRow>,
    /// All matches, ignoring the limit.
    pub total: u32,
    pub took_ms: u32,
}

struct Note {
    id: i64,
    path: String,
    title: String,
    mtime: i64,
}

fn nfc(s: &str) -> String {
    s.nfc().collect()
}

fn folder_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

/// A value read once for comparing: trimmed, as a date, as a number and as a case-folded key.
#[derive(Debug, Clone)]
struct Val {
    raw: String,
    key: String,
    date: Option<i64>,
    num: Option<f64>,
}

impl Val {
    fn new(s: &str) -> Self {
        let raw = s.trim().to_string();
        Val { key: name_key(&raw), date: date_ms(&raw), num: raw.parse::<f64>().ok().filter(|n| n.is_finite()), raw }
    }
    fn is_empty(&self) -> bool {
        self.raw.is_empty()
    }
}

/// One value against a condition's value: as dates when both are `YYYY-MM-DD…`, as numbers when
/// both are numbers, otherwise as text ignoring case and normalization. Only for conditions: a sort
/// compares many values with each other and uses one mode per column (`sort_mode`).
fn compare_vals(a: &Val, b: &Val) -> Ordering {
    if let (Some(x), Some(y)) = (a.date, b.date) {
        // Same day: a time after the date orders within it.
        return x.cmp(&y).then_with(|| a.raw.cmp(&b.raw));
    }
    if let (Some(x), Some(y)) = (a.num, b.num) {
        return x.partial_cmp(&y).unwrap_or(Ordering::Equal);
    }
    a.key.cmp(&b.key)
}

/// How a sort column compares, chosen once from all its values so that every comparison in one
/// sort is the same total order (mixing pairwise rules made `2`, `10`, `1x` go round in a circle).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SortMode {
    Date,
    Number,
    Text,
}

/// Dates when every filled value is a date, numbers when every one is a number, otherwise text.
fn sort_mode<'a>(vals: impl Iterator<Item = &'a Val>) -> SortMode {
    let (mut dates, mut nums) = (true, true);
    for v in vals.filter(|v| !v.is_empty()) {
        dates &= v.date.is_some();
        nums &= v.num.is_some();
        if !dates && !nums {
            break;
        }
    }
    if dates {
        SortMode::Date
    } else if nums {
        SortMode::Number
    } else {
        SortMode::Text
    }
}

/// A total order for one mode (the raw text breaks ties, so equal-looking values keep a fixed order).
fn compare_in(mode: SortMode, a: &Val, b: &Val) -> Ordering {
    let o = match mode {
        SortMode::Date => a.date.cmp(&b.date),
        // Finite numbers only (see Val::new), so total_cmp agrees with the usual order.
        SortMode::Number => match (a.num, b.num) {
            (Some(x), Some(y)) => x.total_cmp(&y),
            (x, y) => x.is_some().cmp(&y.is_some()).reverse(),
        },
        SortMode::Text => a.key.cmp(&b.key),
    };
    o.then_with(|| a.raw.cmp(&b.raw))
}

fn value_matches(op: CondOp, v: &Val, want: &Val) -> bool {
    match op {
        CondOp::Eq => v.key == want.key,
        CondOp::Contains => v.key.contains(&want.key),
        CondOp::Gt => compare_vals(v, want) == Ordering::Greater,
        CondOp::Ge => compare_vals(v, want) != Ordering::Less,
        CondOp::Lt => compare_vals(v, want) == Ordering::Less,
        CondOp::Le => compare_vals(v, want) != Ordering::Greater,
        // Handled over all the values of a note.
        CondOp::Ne | CondOp::Empty | CondOp::Filled => false,
    }
}

/// Whether a note with these values of a key (several for a list property) passes.
fn values_pass(op: CondOp, values: &[Val], want: &Val) -> bool {
    match op {
        CondOp::Ne => !values.iter().any(|v| value_matches(CondOp::Eq, v, want)),
        CondOp::Empty => values.iter().all(Val::is_empty),
        CondOp::Filled => values.iter().any(|v| !v.is_empty()),
        // Comparisons skip empty values: an empty date is not "before" any day.
        _ => values.iter().filter(|v| !v.is_empty() || op == CondOp::Eq).any(|v| value_matches(op, v, want)),
    }
}

fn mtime_pass(op: CondOp, mtime: i64, want: &str) -> bool {
    let Ok(w) = want.trim().parse::<i64>() else { return true };
    match op {
        CondOp::Gt => mtime > w,
        CondOp::Ge => mtime >= w,
        CondOp::Lt => mtime < w,
        CondOp::Le => mtime <= w,
        CondOp::Eq => mtime == w,
        CondOp::Ne => mtime != w,
        _ => true,
    }
}

/// Key (case-folded) → the property's values.
type Props = HashMap<String, Vec<Val>>;

const NONE: &[Val] = &[];

fn prop_values<'a>(props: Option<&'a Props>, key: &str) -> &'a [Val] {
    props.and_then(|p| p.get(key)).map_or(NONE, Vec::as_slice)
}

/// The value a cell sorts by; list items joined like the cell shows them.
fn sort_value(n: &Note, props: Option<&Props>, key: &str) -> Val {
    match key {
        TITLE => Val::new(&n.title),
        FOLDER => Val::new(folder_of(&n.path)),
        _ => match prop_values(props, key) {
            [one] => one.clone(),
            many => Val::new(&many.iter().map(|v| v.raw.as_str()).collect::<Vec<_>>().join(", ")),
        },
    }
}

/// Runs a condition table query. Every user string is bound as a parameter.
pub fn query_table(ix: &Index, q: &TableQuery) -> AppResult<TableResult> {
    let started = Instant::now();
    let conn = ix.conn();

    let terms: Vec<String> = q.text.iter().map(|t| nfc(t.trim())).filter(|t| !t.is_empty()).collect();
    let (long, short): (Vec<&String>, Vec<&String>) = terms.iter().partition(|t| t.chars().count() >= 3);

    let mut sql = String::from("SELECT n.id, n.path, n.title, n.mtime FROM notes n");
    let mut wh: Vec<String> = Vec::new();
    let mut args: Vec<Value> = Vec::new();
    if !terms.is_empty() {
        sql.push_str(" JOIN notes_fts ON notes_fts.rowid = n.id");
    }
    if !long.is_empty() {
        wh.push("notes_fts MATCH ?".into());
        args.push(Value::Text(long.iter().map(|t| fts_phrase(t)).collect::<Vec<_>>().join(" AND ")));
    }
    for t in &short {
        wh.push("(n.title LIKE ? ESCAPE '\\' OR notes_fts.body LIKE ? ESCAPE '\\')".into());
        let pat = like_contains(t);
        args.push(Value::Text(pat.clone()));
        args.push(Value::Text(pat));
    }
    for tag in &q.tags {
        let key = name_key(tag.trim().trim_start_matches('#').trim_end_matches('/'));
        if key.is_empty() {
            continue;
        }
        wh.push(
            "EXISTS (SELECT 1 FROM tags t WHERE t.note_id = n.id AND (t.tag_key = ? OR t.tag_key LIKE ? ESCAPE '\\'))"
                .into(),
        );
        args.push(Value::Text(key.clone()));
        args.push(Value::Text(like_prefix(&key)));
    }
    let folders: Vec<String> =
        q.folders.iter().map(|f| nfc(f.trim().trim_matches('/'))).filter(|f| !f.is_empty()).collect();
    if !folders.is_empty() {
        wh.push(format!("({})", vec!["n.path LIKE ? ESCAPE '\\'"; folders.len()].join(" OR ")));
        args.extend(folders.iter().map(|f| Value::Text(like_prefix(f))));
    }
    for f in q.exclude.iter().map(|f| nfc(f.trim().trim_matches('/'))).filter(|f| !f.is_empty()) {
        // Unless a folder asked for lies inside it (a table of the templates themselves).
        if folders.iter().any(|w| name_key(w) == name_key(&f) || name_key(w).starts_with(&(name_key(&f) + "/"))) {
            continue;
        }
        wh.push("n.path NOT LIKE ? ESCAPE '\\'".into());
        args.push(Value::Text(like_prefix(&f)));
    }
    if !wh.is_empty() {
        sql.push_str(" WHERE ");
        sql.push_str(&wh.join(" AND "));
    }

    let mut notes: Vec<Note> = {
        let mut st = conn.prepare(&sql)?;
        let rows = st.query_map(params_from_iter(args), |r| {
            Ok(Note { id: r.get(0)?, path: r.get(1)?, title: r.get(2)?, mtime: r.get(3)? })
        })?;
        rows.collect::<Result<_, _>>()?
    };

    // Every property of every note, keyed the way conditions compare keys. One pass over the
    // table is cheaper than a query per candidate, also for thousands of notes.
    // The properties the conditions and the sort look at, keyed the way they compare keys, read in
    // one pass over the table: cheaper than a query per note, also for thousands of notes.
    let builtin = |k: &str| matches!(k, TITLE | MODIFIED | FOLDER);
    let needed: HashSet<String> = q
        .conds
        .iter()
        .map(|c| &c.key)
        .chain(q.sort.iter().map(|k| &k.key))
        .filter(|k| !builtin(k))
        .map(|k| name_key(k.trim()))
        .collect();
    let mut props: HashMap<i64, Props> = HashMap::new();
    if !notes.is_empty() && !needed.is_empty() {
        let mut folded: HashMap<String, Option<String>> = HashMap::new();
        let mut st = conn.prepare_cached("SELECT note_id, key, value FROM properties ORDER BY note_id, rowid")?;
        let mut rows = st.query([])?;
        while let Some(r) = rows.next()? {
            let key: String = r.get(1)?;
            let k = folded.entry(key).or_insert_with_key(|k| Some(name_key(k)).filter(|f| needed.contains(f)));
            let Some(k) = k else { continue };
            let value: String = r.get(2)?;
            props.entry(r.get(0)?).or_default().entry(k.clone()).or_default().push(Val::new(&value));
        }
    }

    for c in &q.conds {
        let want = Val::new(&c.value);
        let key = name_key(c.key.trim());
        notes.retain(|n| match c.key.as_str() {
            MODIFIED => mtime_pass(c.op, n.mtime, &c.value),
            TITLE => values_pass(c.op, &[Val::new(&n.title)], &want),
            FOLDER => values_pass(c.op, &[Val::new(folder_of(&n.path))], &want),
            _ => values_pass(c.op, prop_values(props.get(&n.id), &key), &want),
        });
    }

    let sort: Vec<SortKey> =
        if q.sort.is_empty() { vec![SortKey { key: MODIFIED.into(), desc: true }] } else { q.sort.clone() };
    let sort: Vec<(String, bool)> = sort
        .into_iter()
        .map(|k| {
            (if matches!(k.key.as_str(), TITLE | MODIFIED | FOLDER) { k.key } else { name_key(k.key.trim()) }, k.desc)
        })
        .collect();
    // Each note's sort values, read once (not at every comparison).
    let mut keyed: Vec<(Note, Vec<Val>, String)> = notes
        .into_iter()
        .map(|n| {
            let vals =
                sort.iter().filter(|(k, _)| k != MODIFIED).map(|(k, _)| sort_value(&n, props.get(&n.id), k)).collect();
            let title = name_key(&n.title);
            (n, vals, title)
        })
        .collect();
    let modes: Vec<SortMode> = (0..sort.iter().filter(|(k, _)| k != MODIFIED).count())
        .map(|i| sort_mode(keyed.iter().map(|(_, v, _)| &v[i])))
        .collect();
    keyed.sort_by(|(a, av, at), (b, bv, bt)| {
        let mut i = 0;
        for (k, desc) in &sort {
            let o = if k == MODIFIED {
                a.mtime.cmp(&b.mtime)
            } else {
                let (x, y, mode) = (&av[i], &bv[i], modes[i]);
                i += 1;
                match (x.is_empty(), y.is_empty()) {
                    // Empty cells go last either way.
                    (true, true) => Ordering::Equal,
                    (true, false) => return Ordering::Greater,
                    (false, true) => return Ordering::Less,
                    _ => compare_in(mode, x, y),
                }
            };
            let o = if *desc { o.reverse() } else { o };
            if o != Ordering::Equal {
                return o;
            }
        }
        at.cmp(bt).then_with(|| a.path.cmp(&b.path))
    });
    let mut notes: Vec<Note> = keyed.into_iter().map(|(n, _, _)| n).collect();

    let total = u32::try_from(notes.len()).unwrap_or(u32::MAX);
    let limit = q.limit.unwrap_or(DEFAULT_LIMIT).min(MAX_LIMIT) as usize;
    notes.truncate(limit);
    // Every property of the notes shown, as the folder table shows them (a list's items joined).
    let mut st = conn.prepare_cached("SELECT key, value FROM properties WHERE note_id = ?1 ORDER BY rowid")?;
    let mut rows = Vec::with_capacity(notes.len());
    for n in notes {
        let mut p: HashMap<String, String> = HashMap::new();
        let mut q = st.query(params![n.id])?;
        while let Some(r) = q.next()? {
            let (key, value): (String, String) = (r.get(0)?, r.get(1)?);
            match p.get_mut(&key) {
                Some(v) => {
                    v.push_str(", ");
                    v.push_str(&value);
                }
                None => {
                    p.insert(key, value);
                }
            }
        }
        rows.push(TableRow { path: n.path, title: n.title, mtime: n.mtime, props: p });
    }
    let took_ms = u32::try_from(started.elapsed().as_millis()).unwrap_or(u32::MAX);
    Ok(TableResult { rows, total, took_ms })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::APP_DIR;
    use std::fs;

    fn setup() -> (tempfile::TempDir, Index) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join(APP_DIR)).unwrap();
        let ix = Index::open(&dir.path().join(APP_DIR).join("index.db")).unwrap();
        (dir, ix)
    }

    fn cond(key: &str, op: CondOp, value: &str) -> Cond {
        Cond { key: key.into(), op, value: value.into() }
    }

    fn paths(r: &TableResult) -> Vec<&str> {
        r.rows.iter().map(|r| r.path.as_str()).collect()
    }

    fn meetings() -> (tempfile::TempDir, Index) {
        let (dir, ix) = setup();
        let note = |path: &str, fm: &str, body: &str, mtime: i64| {
            ix.upsert(path, &format!("---\n{fm}\n---\n{body}\n"), 0, mtime, 0).unwrap();
        };
        note("회의/a.md", "type: 회의록\ndate: 2026-12-01\nstatus: 완료", "# 첫 회의\n#LX홀딩스", 10);
        note("회의/b.md", "type: 회의록\ndate: 2026-12-15\nstatus: 진행", "# 둘째 회의\n#LX홀딩스/예산 예산 논의", 20);
        note("기타/c.md", "Type: 회의록\ndate: 2026-11-20", "# 셋째\n#LX홀딩스", 30);
        note("회의/d.md", "type: 회의록\ndate: 2026-12-10", "# 다른 회사\n#다른곳", 40);
        note("회의/e.md", "type: 보고서\ndate: 2026-12-11", "# 보고\n#LX홀딩스", 50);
        note("템플릿/회의록.md", "type: 회의록\ndate: \nstatus: ", "# 템플릿\n#LX홀딩스", 60);
        (dir, ix)
    }

    #[test]
    fn type_and_tag_across_folders_sorted_by_date() {
        let (_d, ix) = meetings();
        let q = TableQuery {
            tags: vec!["LX홀딩스".into()],
            conds: vec![cond("type", CondOp::Eq, "회의록")],
            sort: vec![SortKey { key: "date".into(), desc: true }],
            exclude: vec!["템플릿".into()],
            ..Default::default()
        };
        let r = query_table(&ix, &q).unwrap();
        // Nested tag (#LX홀딩스/예산) counts, key case (Type) doesn't matter, the template is left out.
        assert_eq!(paths(&r), ["회의/b.md", "회의/a.md", "기타/c.md"]);
        assert_eq!(r.total, 3);
        assert_eq!(r.rows[0].props["status"], "진행");
        assert_eq!(r.rows[2].props["Type"], "회의록");
    }

    #[test]
    fn folders_comparisons_and_empty() {
        let (_d, ix) = meetings();
        let run =
            |q: TableQuery| paths(&query_table(&ix, &q).unwrap()).iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let by_title = vec![SortKey { key: TITLE.into(), desc: false }];
        let q = TableQuery {
            folders: vec!["회의".into()],
            conds: vec![cond("date", CondOp::Ge, "2026-12-10"), cond("date", CondOp::Lt, "2026-12-15")],
            sort: by_title.clone(),
            ..Default::default()
        };
        assert_eq!(run(q), ["회의/d.md", "회의/e.md"]);
        let q =
            TableQuery { conds: vec![cond("status", CondOp::Empty, "")], sort: by_title.clone(), ..Default::default() };
        // No status, or an empty one.
        assert_eq!(run(q), ["기타/c.md", "회의/d.md", "회의/e.md", "템플릿/회의록.md"]);
        let q = TableQuery {
            conds: vec![cond("status", CondOp::Ne, "완료")],
            sort: by_title.clone(),
            ..Default::default()
        };
        assert_eq!(run(q).len(), 5);
        let q = TableQuery {
            conds: vec![cond("status", CondOp::Filled, "")],
            sort: by_title.clone(),
            ..Default::default()
        };
        assert_eq!(run(q), ["회의/a.md", "회의/b.md"]);
        // The title is the file name.
        let q =
            TableQuery { conds: vec![cond(TITLE, CondOp::Contains, "회의")], sort: by_title, ..Default::default() };
        assert_eq!(run(q), ["템플릿/회의록.md"]);
        // The template folder is kept when the table asks for it.
        let q =
            TableQuery { folders: vec!["템플릿".into()], exclude: vec!["템플릿".into()], ..Default::default() };
        assert_eq!(run(q), ["템플릿/회의록.md"]);
    }

    #[test]
    fn text_modified_and_limit() {
        let (_d, ix) = meetings();
        let q = TableQuery { text: vec!["예산".into()], ..Default::default() };
        assert_eq!(paths(&query_table(&ix, &q).unwrap()), ["회의/b.md"]);
        let q = TableQuery { text: vec!["예산 논의".into()], ..Default::default() };
        assert_eq!(paths(&query_table(&ix, &q).unwrap()), ["회의/b.md"]);
        let q = TableQuery { conds: vec![cond(MODIFIED, CondOp::Ge, "40")], ..Default::default() };
        assert_eq!(paths(&query_table(&ix, &q).unwrap()), ["템플릿/회의록.md", "회의/e.md", "회의/d.md"]);
        let q = TableQuery { limit: Some(2), ..Default::default() };
        let r = query_table(&ix, &q).unwrap();
        assert_eq!((r.rows.len(), r.total), (2, 6));
        let q = TableQuery { limit: Some(100_000), ..Default::default() };
        assert_eq!(query_table(&ix, &q).unwrap().rows.len(), 6);
    }

    #[test]
    fn odd_input_is_bound_not_spliced() {
        let (_d, ix) = meetings();
        let q = TableQuery {
            text: vec!["\"'%_\\".into(), "a".into()],
            tags: vec!["%".into(), "#".into()],
            folders: vec!["%".into()],
            conds: vec![cond("'; DROP TABLE notes; --", CondOp::Eq, "x")],
            ..Default::default()
        };
        assert_eq!(query_table(&ix, &q).unwrap().total, 0);
        let q: TableQuery = serde_json::from_str("{}").unwrap();
        assert_eq!(query_table(&ix, &q).unwrap().total, 6);
    }

    fn compare_values(a: &str, b: &str) -> Ordering {
        compare_vals(&Val::new(a), &Val::new(b))
    }

    /// `2 < 10` as numbers, `10 < 1x` and `1x < 2` as text: pairwise rules went round in a circle,
    /// which `sort_by` may answer with a panic (and the release app aborts). One mode per column.
    #[test]
    fn mixed_numbers_and_text_sort_in_one_total_order() {
        let (_d, ix) = setup();
        let vals = ["2", "10", "1x", "", "2026-01-05", "-3", "10.0", "B", "a", "1e3", "NaN", "inf"];
        for round in 0..3 {
            for (i, v) in vals.iter().enumerate() {
                let n = (i * 7 + round * 5) % vals.len();
                ix.upsert(&format!("r{round}/n{n}.md"), &format!("---\nscore: {v}\n---\n"), 0, n as i64, 0).unwrap();
            }
        }
        for desc in [false, true] {
            let q = TableQuery {
                sort: vec![SortKey { key: "score".into(), desc }],
                limit: Some(500),
                ..Default::default()
            };
            let r = query_table(&ix, &q).unwrap();
            let got: Vec<&str> = r.rows.iter().map(|r| r.props.get("score").map_or("", String::as_str)).collect();
            assert_eq!(got.len(), 36);
            // Text order (the column mixes kinds), empty values last both ways.
            let filled: Vec<&str> = got.iter().copied().filter(|v| !v.is_empty()).collect();
            let mut want = filled.clone();
            want.sort_by(|a, b| {
                let o = name_key(a).cmp(&name_key(b)).then_with(|| a.cmp(b));
                if desc { o.reverse() } else { o }
            });
            assert_eq!(filled, want, "desc {desc}");
            assert!(got[got.len() - 3..].iter().all(|v| v.is_empty()));
        }
        // Every filled value a number: numeric order (10.0 and 10 are one value, ordered by text).
        let modes = |xs: &[&str]| sort_mode(xs.iter().map(|x| Val::new(x)).collect::<Vec<_>>().iter());
        assert_eq!(modes(&["2", "10", "", "-3.5"]), SortMode::Number);
        assert_eq!(modes(&["2026-01-01", "2026-01-02T10:00", ""]), SortMode::Date);
        assert_eq!(modes(&["2", "1x"]), SortMode::Text);
        let mut nums: Vec<Val> = ["10", "2", "10.0", "-3"].iter().map(|x| Val::new(x)).collect();
        nums.sort_by(|a, b| compare_in(SortMode::Number, a, b));
        assert_eq!(nums.iter().map(|v| v.raw.as_str()).collect::<Vec<_>>(), ["-3", "2", "10", "10.0"]);
    }

    #[test]
    fn compares_dates_numbers_and_text() {
        assert_eq!(compare_values("2026-12-01", "2026-11-30"), Ordering::Greater);
        assert_eq!(compare_values("10", "9"), Ordering::Greater);
        assert_eq!(compare_values("가", "나"), Ordering::Less);
        assert_eq!(compare_values("ABC", "abc"), Ordering::Equal);
    }

    /// Opening a table over 5,000 notes. Run with `--ignored --nocapture` to see the time.
    #[test]
    fn five_thousand_notes_stay_fast() {
        let (_d, ix) = setup();
        for i in 0..5_000 {
            let body = format!(
                "---\ntype: {}\ndate: 2026-{:02}-{:02}\nstatus: {}\ntags: [업무, {}]\n---\n# 노트 {i}\n회의 내용 정리 {i} #LX홀딩스\n",
                if i % 3 == 0 { "회의록" } else { "메모" },
                1 + i % 12,
                1 + i % 28,
                ["진행", "완료", "검토"][i % 3],
                if i % 2 == 0 { "웹" } else { "앱" },
            );
            ix.upsert(&format!("폴더{}/노트{i}.md", i % 40), &body, 0, i as i64, body.len() as i64).unwrap();
        }
        let q = TableQuery {
            tags: vec!["LX홀딩스".into()],
            conds: vec![cond("type", CondOp::Eq, "회의록"), cond("date", CondOp::Ge, "2026-06-01")],
            sort: vec![SortKey { key: "date".into(), desc: true }],
            limit: Some(MAX_LIMIT),
            ..Default::default()
        };
        // The fastest of three runs: other programs on the PC make single runs noisy.
        let timed = |q: &TableQuery| {
            (0..3)
                .map(|_| {
                    let t = Instant::now();
                    let r = query_table(&ix, q).unwrap();
                    (t.elapsed().as_millis(), r)
                })
                .min_by_key(|(ms, _)| *ms)
                .unwrap()
        };
        let (ms, r) = timed(&q);
        println!(
            "5000 notes, type + tag + date, sorted by date: {ms} ms (query {} ms), total {}, rows {}",
            r.took_ms,
            r.total,
            r.rows.len()
        );
        assert!(r.total > 0 && r.rows.len() <= MAX_LIMIT as usize);
        let all = TableQuery { limit: Some(MAX_LIMIT), ..Default::default() };
        let (all_ms, r) = timed(&all);
        println!("5000 notes, no condition: {all_ms} ms, rows {}", r.rows.len());
        assert_eq!((r.total, r.rows.len()), (5_000, 500));
        // Debug builds are several times slower than the release app; this only guards against blowups.
        assert!(ms < 5_000 && all_ms < 5_000, "{ms} ms, {all_ms} ms");
    }
}
