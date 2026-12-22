//! Canvas boards: `.canvas` files in the JSON Canvas format (cards of text, notes
//! and links placed freely and joined by lines). The app only creates and saves
//! them here; reading goes through `read_note` and the layout lives in the page.

use std::fs;
use std::path::Path;

use serde_json::Value;
use tauri::State;

use crate::commands::{AppState, with_vault};
use crate::error::{AppError, AppResult};
use crate::paths::{file_name, is_hidden, join_rel, normalize_rel, to_rel, validate_name};
use crate::vault::{BoardSaved, Vault};

const EXT: &str = ".canvas";
const UNTITLED: &str = "제목 없는 캔버스";
const EMPTY: &str = "{\n  \"nodes\": [],\n  \"edges\": []\n}\n";

fn is_canvas(rel: &str) -> bool {
    file_name(rel).to_lowercase().ends_with(EXT)
}

/// Makes a board in `dir_rel` ("제목 없는 캔버스", numbered if taken) or with `name`: empty, or
/// holding `content` from the start, so a board made for kept changes is never left empty
/// (FR-VLT-07). Only valid JSON is written, as for [`save_in`].
pub fn create_in(v: &Vault, dir_rel: &str, name: Option<&str>, content: Option<&str>) -> AppResult<String> {
    if let Some(c) = content {
        serde_json::from_str::<serde_json::Value>(c)?;
    }
    let dir_rel = normalize_rel(dir_rel);
    let name = match name.map(str::trim).filter(|n| !n.is_empty()) {
        Some(n) => {
            let n = if is_canvas(n) { n.to_string() } else { format!("{n}{EXT}") };
            validate_name(&n)?;
            if v.abs(&join_rel(&dir_rel, &n))?.exists() {
                return Err(AppError::AlreadyExists(join_rel(&dir_rel, &n)));
            }
            n
        }
        None => v.unique_name(&dir_rel, UNTITLED, EXT)?,
    };
    let rel = join_rel(&dir_rel, &name);
    v.save_text(&rel, content.unwrap_or(EMPTY))?;
    Ok(rel)
}

/// Saves a board. Only `.canvas` files, and only valid JSON, so a bug in the page
/// can never write over a note or leave a board the next open can't read.
/// Returns where it went: the board itself, or a conflict copy when it was renamed, or
/// changed by another program since the page took in `base` ([`Vault::save_board`]).
pub fn save_in(v: &Vault, rel: &str, content: &str, base: Option<&str>) -> AppResult<BoardSaved> {
    if !is_canvas(rel) {
        return Err(AppError::InvalidName(rel.to_string()));
    }
    serde_json::from_str::<serde_json::Value>(content)?;
    v.save_board(rel, content, base)
}

/// Points cards at `to` where they showed `from` (a note, or anything inside a moved
/// folder), in every board of the vault. Returns how many boards changed.
pub fn retarget(v: &Vault, from: &str, to: &str) -> AppResult<usize> {
    let mut boards = Vec::new();
    collect(v.root(), &mut boards);
    let prefix = format!("{from}/");
    let mut changed = 0;
    for abs in boards {
        let Some(rel) = to_rel(v.root(), &abs) else { continue };
        let Ok(text) = fs::read_to_string(&abs) else { continue };
        let Ok(mut doc) = serde_json::from_str::<Value>(&text) else { continue };
        let mut hit = false;
        for node in doc.get_mut("nodes").and_then(Value::as_array_mut).into_iter().flatten() {
            let Some(file) = node.get("file").and_then(Value::as_str) else { continue };
            let file = normalize_rel(file);
            let new = if file == from {
                to.to_string()
            } else if let Some(rest) = file.strip_prefix(&prefix) {
                format!("{to}/{rest}")
            } else {
                continue;
            };
            node["file"] = Value::String(new);
            hit = true;
        }
        if hit {
            v.save_text(&rel, &(serde_json::to_string_pretty(&doc)? + "\n"))?;
            changed += 1;
        }
    }
    Ok(changed)
}

/// Every `.canvas` under `dir`, skipping hidden folders like `.app`.
///
/// The type comes from the directory listing itself (`DirEntry::file_type`), so a plain file
/// or folder costs no extra file-system call; asking `Path::is_dir` of every entry made a big
/// vault take seconds, and a rename waited for it. Only a link (a symbolic link, or on Windows
/// also a junction) is followed with `is_dir`, so links to folders are still walked as before.
fn collect(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if is_hidden(&name) {
            continue;
        }
        let p = e.path();
        let is_dir = match e.file_type() {
            Ok(t) if t.is_symlink() => p.is_dir(),
            Ok(t) => t.is_dir(),
            Err(_) => p.is_dir(),
        };
        if is_dir {
            collect(&p, out);
        } else if is_canvas(&name) {
            out.push(p);
        }
    }
}

#[tauri::command]
pub fn create_canvas(
    state: State<AppState>,
    dir: String,
    name: Option<String>,
    content: Option<String>,
) -> AppResult<String> {
    with_vault(&state, |v| create_in(v, &dir, name.as_deref(), content.as_deref()))
}

#[tauri::command]
pub fn save_canvas(
    state: State<AppState>,
    path: String,
    content: String,
    base: Option<String>,
) -> AppResult<BoardSaved> {
    with_vault(&state, |v| save_in(v, &path, &content, base.as_deref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn creates_numbered_boards_and_saves_only_canvas_json() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        assert_eq!(create_in(&v, "", None, None).unwrap(), "제목 없는 캔버스.canvas");
        assert_eq!(create_in(&v, "", None, None).unwrap(), "제목 없는 캔버스 1.canvas");
        assert_eq!(create_in(&v, "보드", Some("계획"), None).unwrap(), "보드/계획.canvas");
        assert!(matches!(create_in(&v, "보드", Some("계획.canvas"), None), Err(AppError::AlreadyExists(_))));
        assert_eq!(v.read_note("보드/계획.canvas").unwrap(), EMPTY);

        save_in(&v, "보드/계획.canvas", r#"{"nodes":[{"id":"a"}],"edges":[]}"#, None).unwrap();
        assert!(v.read_note("보드/계획.canvas").unwrap().contains("\"a\""));
        assert!(matches!(save_in(&v, "노트.md", "{}", None), Err(AppError::InvalidName(_))));
        assert!(matches!(save_in(&v, "보드/계획.canvas", "{깨짐", None), Err(AppError::Json(_))));
        assert!(save_in(&v, "../밖.canvas", "{}", None).is_err());
    }

    #[test]
    fn creates_a_board_with_its_content_in_one_write() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        let text = r#"{"nodes":[{"id":"a"}],"edges":[]}"#;
        assert_eq!(create_in(&v, "", Some("사본"), Some(text)).unwrap(), "사본.canvas");
        assert_eq!(v.read_note("사본.canvas").unwrap(), text);
        // Not JSON: no board is made at all, not even an empty one.
        assert!(matches!(create_in(&v, "", Some("깨짐"), Some("{깨짐")), Err(AppError::Json(_))));
        assert!(!dir.path().join("깨짐.canvas").exists());
        // A taken name is refused and the board there is left as it was.
        assert!(matches!(create_in(&v, "", Some("사본"), Some("{}")), Err(AppError::AlreadyExists(_))));
        assert_eq!(v.read_note("사본.canvas").unwrap(), text);
    }

    /// How `collect` decided before it read the type from the listing: `Path::is_dir` on
    /// every entry, which follows links. The fast version must find exactly the same boards.
    fn collect_by_stat(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if is_hidden(&name) {
                continue;
            }
            let p = e.path();
            if p.is_dir() {
                collect_by_stat(&p, out);
            } else if is_canvas(&name) {
                out.push(p);
            }
        }
    }

    fn boards(root: &Path, by_stat: bool) -> Vec<std::path::PathBuf> {
        let mut out = Vec::new();
        if by_stat {
            collect_by_stat(root, &mut out)
        } else {
            collect(root, &mut out)
        }
        out.sort();
        out
    }

    /// A folder link: a symbolic link, or on Windows a junction when symbolic links need rights
    /// this account lacks. None when neither can be made here.
    fn link_dir(target: &Path, link: &Path) -> Option<&'static str> {
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_dir(target, link).is_ok() {
                return Some("symlink");
            }
            let ok = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .is_ok_and(|o| o.status.success());
            ok.then_some("junction")
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).ok().map(|_| "symlink")
        }
    }

    #[test]
    fn collect_finds_the_same_boards_as_asking_each_path() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for d in ["a/b/c", "a/빈 폴더", ".app/x", "a/.숨김", "폴더.canvas/안"] {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        for f in [
            "1.canvas",
            "a/2.CANVAS",
            "a/b/c/3.canvas",
            "a/b/note.md",
            "a/b/canvas.txt",
            ".app/x/숨김.canvas",
            "a/.숨김/숨김.canvas",
            ".숨김.canvas",
            "폴더.canvas/안/4.canvas",
        ] {
            fs::write(root.join(f), "{}").unwrap();
        }
        let expected = boards(root, true);
        assert_eq!(boards(root, false), expected);
        // A folder named like a board is walked, never taken for a board.
        let rels: Vec<_> = expected.iter().map(|p| to_rel(root, p).unwrap()).collect();
        assert_eq!(rels, ["1.canvas", "a/2.CANVAS", "a/b/c/3.canvas", "폴더.canvas/안/4.canvas"]);
    }

    #[test]
    fn collect_still_follows_folder_links_like_before() {
        let outside = tempfile::tempdir().unwrap();
        fs::create_dir_all(outside.path().join("깊은")).unwrap();
        fs::write(outside.path().join("깊은/밖.canvas"), "{}").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("안.canvas"), "{}").unwrap();
        let Some(kind) = link_dir(outside.path(), &root.join("연결")) else {
            eprintln!("no folder link can be made here; skipped");
            return;
        };
        // A link whose folder is gone is no folder: treated the same before and after.
        let gone = outside.path().join("사라짐");
        fs::create_dir(&gone).unwrap();
        if link_dir(&gone, &root.join("끊긴.canvas")).is_some() {
            fs::remove_dir(&gone).unwrap();
        }
        let expected = boards(root, true);
        assert_eq!(boards(root, false), expected, "{kind}");
        assert!(expected.iter().any(|p| p.ends_with("연결/깊은/밖.canvas")), "{kind}: {expected:?}");
    }

    #[test]
    fn cards_follow_a_renamed_note_in_nested_and_moved_boards() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        v.create_note("", Some("새 노트"), "").unwrap();
        let card = |f: &str| {
            format!(
                r#"{{"nodes":[{{"id":"a","type":"file","file":"{f}","x":0,"y":0,"width":1,"height":1}}],"edges":[]}}"#
            )
        };
        save_in(&v, "깊은/곳/보드.canvas", &card("새 노트.md"), None).unwrap();
        save_in(&v, "프로젝트/보드.canvas", &card("새 노트.md"), None).unwrap();
        fs::create_dir_all(dir.path().join(".숨김")).unwrap();
        fs::write(dir.path().join(".숨김/보드.canvas"), card("새 노트.md")).unwrap();

        assert_eq!(v.rename("새 노트.md", "회의 메모", true).unwrap(), "회의 메모.md");
        for b in ["깊은/곳/보드.canvas", "프로젝트/보드.canvas"] {
            assert!(v.read_note(b).unwrap().contains("\"회의 메모.md\""), "{b}");
        }
        let hidden = fs::read_to_string(dir.path().join(".숨김/보드.canvas")).unwrap();
        assert!(hidden.contains("\"새 노트.md\""), "hidden folders are left alone");

        // A board inside a renamed folder is found at its new place and still updated.
        v.create_note("프로젝트", Some("할 일"), "").unwrap();
        save_in(&v, "프로젝트/보드.canvas", &card("프로젝트/할 일.md"), None).unwrap();
        assert_eq!(v.rename("프로젝트", "2027 프로젝트", true).unwrap(), "2027 프로젝트");
        assert!(v.read_note("2027 프로젝트/보드.canvas").unwrap().contains("\"2027 프로젝트/할 일.md\""));
    }

    #[test]
    fn cards_follow_renamed_notes_and_folders() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        v.create_note("회의", Some("1차"), "x").unwrap();
        v.create_note("", Some("메모"), "y").unwrap();
        let board = r#"{"nodes":[{"id":"a","type":"file","file":"회의/1차.md","x":0,"y":0,"width":100,"height":50},
            {"id":"b","type":"file","file":"메모.md","x":0,"y":0,"width":100,"height":50},
            {"id":"c","type":"text","text":"회의/1차.md","x":0,"y":0,"width":100,"height":50}],"edges":[],"extra":1}"#;
        save_in(&v, "보드.canvas", board, None).unwrap();
        save_in(&v, "다른.canvas", r#"{"nodes":[],"edges":[]}"#, None).unwrap();

        assert_eq!(v.rename("메모.md", "아이디어", true).unwrap(), "아이디어.md");
        assert_eq!(v.rename("회의", "회의록", true).unwrap(), "회의록");
        let doc: Value = serde_json::from_str(&v.read_note("보드.canvas").unwrap()).unwrap();
        let files: Vec<_> =
            doc["nodes"].as_array().unwrap().iter().map(|n| n["file"].as_str().unwrap_or("-").to_string()).collect();
        assert_eq!(files, ["회의록/1차.md", "아이디어.md", "-"]);
        assert_eq!(doc["nodes"][2]["text"], "회의/1차.md");
        assert_eq!(doc["extra"], 1);
        // Without link updates the boards stay as they are.
        v.rename("아이디어.md", "생각", false).unwrap();
        assert!(v.read_note("보드.canvas").unwrap().contains("\"아이디어.md\""));
    }
}
