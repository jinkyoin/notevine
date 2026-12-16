//! Watches the vault folder for changes made by other programs (FR-VLT-04) and
//! tells the frontend through the `vault-changed` event.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use notify_debouncer_full::notify::{Config, RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{DebounceEventResult, Debouncer, NoCache, new_debouncer_opt};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::commands::{AppState, OpenVault, TURNS, Turns};
use crate::error::{AppError, AppResult};
use crate::paths::{is_hidden, is_note, name_key, to_rel};

/// Short enough that an external save shows up well within 1 second.
const DEBOUNCE: Duration = Duration::from_millis(250);

/// No file-id cache: the default one looks up the id of every file in the folder when the watch
/// starts, which took seconds in a folder of tens of thousands of files, and each switch to
/// that folder waited for it. The cache only helps match a rename's two events, and `handle`
/// works on the changed paths alone (an old path that is gone is a removal, a new one a change).
pub type VaultWatcher = Debouncer<RecommendedWatcher, NoCache>;

#[derive(Debug, Clone, Serialize)]
pub struct VaultChanged {
    /// Vault-relative paths that were added, removed or changed by another program.
    pub changed: Vec<String>,
    /// Notes whose content another program changed.
    pub external: Vec<String>,
}

pub fn start(app: AppHandle, root: PathBuf) -> AppResult<VaultWatcher> {
    let watch_root = root.clone();
    let mut debouncer = new_debouncer_opt::<_, RecommendedWatcher, NoCache>(
        DEBOUNCE,
        None,
        move |res: DebounceEventResult| {
            if let Ok(events) = res {
                let paths: BTreeSet<PathBuf> = events.into_iter().flat_map(|e| e.event.paths).collect();
                handle(&app, &root, paths);
            }
        },
        NoCache,
        Config::default(),
    )
    .map_err(|e| AppError::Io(std::io::Error::other(e)))?;
    debouncer.watch(&watch_root, RecursiveMode::Recursive).map_err(|e| AppError::Io(std::io::Error::other(e)))?;
    Ok(debouncer)
}

fn handle(app: &AppHandle, root: &Path, paths: BTreeSet<PathBuf>) {
    let state = app.state::<AppState>();
    take_changes(&TURNS, &state.vault, root, paths, |c| {
        let _ = app.emit("vault-changed", c);
    });
}

/// Records what changed at `paths` and passes it to `tell`. A path a save (or another command)
/// is busy with waits for that to end: told before, the editor would read the note again in the
/// middle of its own save, and lose the text if that save then fails. The others go first.
fn take_changes(
    turns: &Turns,
    vault: &OpenVault,
    root: &Path,
    paths: BTreeSet<PathBuf>,
    mut tell: impl FnMut(VaultChanged),
) {
    let mut waiting = Vec::new();
    for abs in paths {
        let Some(rel) = to_rel(root, &abs) else {
            continue;
        };
        if rel.is_empty() || rel.split('/').any(is_hidden) {
            continue; // .app/, temp files, .git, ...
        }
        waiting.push((name_key(&rel), (rel, abs)));
    }
    while !waiting.is_empty() {
        // Held until the change is told, so no new save of these notes starts in between.
        let (_turn, ready) = turns.enter_ready(&mut waiting);
        let mut changed = Vec::new();
        let mut external = Vec::new();
        let mut rescan = false;
        let guard = vault.lock().expect("vault lock poisoned");
        let Some(vault) = guard.as_ref() else { return };
        if vault.root() != root {
            return; // a vault that has since been closed
        }
        for (rel, abs) in ready {
            if abs.is_file() {
                if is_note(&rel) && vault.is_online_only(&rel) {
                    let _ = vault.index().upsert_file(root, &rel); // listed, not downloaded
                } else if is_note(&rel) {
                    match vault.on_external_change(&rel) {
                        Ok(true) => external.push(rel.clone()),
                        Ok(false) => continue, // the app's own save
                        Err(_) => {}           // locked or mid-write; the next event retries
                    }
                }
            } else if abs.is_dir() {
                rescan = true; // a folder appeared or was renamed: pick up the notes inside
            } else {
                let _ = vault.on_external_remove(&rel);
            }
            changed.push(rel);
        }
        if rescan {
            let _ = vault.index().scan(root);
        }
        drop(guard);
        if !changed.is_empty() {
            tell(VaultChanged { changed, external });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::mpsc;
    use std::time::Instant;

    /// `handle` needs only the changed paths, so the watcher can run without the file-id cache:
    /// a save, and both ends of a rename, still arrive as paths.
    #[test]
    fn without_the_cache_a_save_and_a_rename_still_arrive_as_paths() {
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::channel();
        let mut d = new_debouncer_opt::<_, RecommendedWatcher, NoCache>(
            DEBOUNCE,
            None,
            move |res: DebounceEventResult| {
                if let Ok(events) = res {
                    for p in events.into_iter().flat_map(|e| e.event.paths) {
                        let _ = tx.send(p);
                    }
                }
            },
            NoCache,
            Config::default(),
        )
        .unwrap();
        d.watch(dir.path(), RecursiveMode::Recursive).unwrap();
        std::thread::sleep(Duration::from_millis(200));
        fs::write(dir.path().join("a.md"), "x").unwrap();
        fs::rename(dir.path().join("a.md"), dir.path().join("b.md")).unwrap();
        let mut names = BTreeSet::new();
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end && !(names.contains("a.md") && names.contains("b.md")) {
            if let Ok(p) = rx.recv_timeout(Duration::from_millis(300)) {
                names.insert(p.file_name().unwrap().to_string_lossy().into_owned());
            }
        }
        assert!(names.contains("a.md"), "the old name of a rename: {names:?}");
        assert!(names.contains("b.md"), "the new name of a rename: {names:?}");
    }
}

/// What another program changes while a save waits for the file it holds.
#[cfg(all(test, windows))]
mod held_file_tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::os::windows::fs::OpenOptionsExt;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex, mpsc};
    use std::thread::{sleep, spawn};
    use std::time::Instant;

    use crate::commands::save;
    use crate::vault::Vault;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    struct App {
        dir: tempfile::TempDir,
        root: PathBuf,
        turns: Arc<Turns>,
        vault: Arc<OpenVault>,
    }

    fn app() -> App {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        v.create_note("", Some("a"), "a0").unwrap();
        v.create_note("", Some("b"), "b0").unwrap();
        let root = v.root().to_path_buf();
        App { dir, root, turns: Arc::new(Turns::new()), vault: Arc::new(Mutex::new(Some(v))) }
    }

    /// The editor's save of a.md waits for a file `held` by another program, which has `write`
    /// its own text into it meanwhile. `told` is sent what the watcher passes on; "saved" or
    /// "failed" is when the save answered. Returns these in order.
    fn changed_while_a_save_waits(share: u32, write: &str, let_go_after: Option<Duration>) -> (App, Vec<String>) {
        use std::io::Write;
        let app = app();
        let a = app.dir.path().join("a.md");
        let mut held = OpenOptions::new().read(true).write(true).share_mode(share).open(&a).unwrap();
        let (tx, rx) = mpsc::channel();
        let saving = {
            let (turns, vault, tx) = (app.turns.clone(), app.vault.clone(), tx.clone());
            spawn(move || {
                let r = save(&turns, &vault, "a.md", "편집기 글", false);
                tx.send(if r.is_ok() { "saved" } else { "failed" }.to_string()).unwrap();
            })
        };
        sleep(ms(400));
        let watching = {
            let (turns, vault, root) = (app.turns.clone(), app.vault.clone(), app.root.clone());
            let paths = BTreeSet::from([root.join("a.md")]);
            spawn(move || take_changes(&turns, &vault, &root, paths, |c| tx.send(c.changed.join(",")).unwrap()))
        };
        sleep(ms(50));
        held.write_all(write.as_bytes()).unwrap();
        if let Some(time) = let_go_after {
            sleep(time);
            drop(held);
            saving.join().unwrap();
        } else {
            saving.join().unwrap();
            drop(held);
        }
        watching.join().unwrap();
        assert_eq!(fs::read_to_string(&a).unwrap(), write);
        (app, rx.iter().collect())
    }

    #[test]
    fn an_outside_change_is_told_after_the_save_that_waited() {
        let (app, out) = changed_while_a_save_waits(0, "밖에서 고침", Some(ms(300)));
        assert_eq!(out, ["saved", "a.md"]);
        let guard = app.vault.lock().unwrap();
        let versions = guard.as_ref().unwrap().history().list("a.md").unwrap();
        assert!(versions.iter().any(|m| m.origin == crate::history::Origin::External), "kept as a version");
    }

    #[test]
    fn an_outside_change_is_told_also_after_the_save_failed() {
        let (_app, out) = changed_while_a_save_waits(0, "밖에서 고침", None);
        assert_eq!(out, ["failed", "a.md"]);
    }

    #[test]
    fn a_change_waiting_for_one_note_holds_up_no_other() {
        let app = app();
        let held = OpenOptions::new().read(true).share_mode(3).open(app.dir.path().join("a.md")).unwrap();
        let (turns, vault) = (app.turns.clone(), app.vault.clone());
        let saving = spawn(move || save(&turns, &vault, "a.md", "a1", false));
        sleep(ms(150));
        fs::write(app.dir.path().join("b.md"), "밖에서 고침 b").unwrap();
        let (tx, rx) = mpsc::channel();
        let watching = {
            let (turns, vault, root) = (app.turns.clone(), app.vault.clone(), app.root.clone());
            let paths = BTreeSet::from([root.join("a.md"), root.join("b.md")]);
            spawn(move || take_changes(&turns, &vault, &root, paths, |c| tx.send(c.changed).unwrap()))
        };
        assert_eq!(rx.recv_timeout(ms(1000)).unwrap(), ["b.md"], "b.md is told at once");
        let start = Instant::now();
        assert!(save(&app.turns, &app.vault, "b.md", "b1", false).unwrap().conflict.is_some());
        assert!(start.elapsed() < ms(1000), "b.md waited for a.md: {:?}", start.elapsed());
        drop(held);
        saving.join().unwrap().unwrap();
        watching.join().unwrap();
    }

    /// Saves, renames, folder switches, outside changes and the window all at once, with files
    /// held now and then: everything comes to an end.
    #[test]
    fn nothing_waits_for_each_other_forever() {
        use crate::commands::{Scope, in_turn};
        type Step = dyn Fn(&Turns, &OpenVault, &Path, usize) + Send;
        let app = app();
        let stop = Arc::new(AtomicBool::new(false));
        let (tx, rx) = mpsc::channel();
        let run = |f: Box<Step>| {
            let (turns, vault, root) = (app.turns.clone(), app.vault.clone(), app.root.clone());
            let (stop, tx) = (stop.clone(), tx.clone());
            spawn(move || {
                let mut n = 0;
                while !stop.load(Ordering::Relaxed) {
                    f(&turns, &vault, &root, n);
                    n += 1;
                }
                tx.send(n).unwrap();
            });
        };
        for note in ["a.md", "b.md", "a.md"] {
            run(Box::new(move |t, v, _, n| drop(save(t, v, note, &format!("{n}"), false))));
        }
        run(Box::new(|t, v, _, n| {
            let (from, to) = if n % 2 == 0 { ("b.md", "c") } else { ("c.md", "b") };
            let _ = in_turn(t, v, Scope::All, |v| v.rename_notes(from, to, true));
            sleep(ms(5));
        }));
        run(Box::new(|t, v, root, n| {
            if n % 2 == 0 {
                let _ = fs::write(root.join("a.md"), format!("밖 {n}"));
            }
            let paths = ["a.md", "b.md", "c.md"].iter().map(|p| root.join(p)).collect();
            take_changes(t, v, root, paths, |_| {});
            sleep(ms(5));
        }));
        run(Box::new(|_, _, root, _| {
            drop(OpenOptions::new().read(true).share_mode(0).open(root.join("a.md")).map(|_f| sleep(ms(120))));
            sleep(ms(30));
        }));
        run(Box::new(|_, v, _, _| {
            let _ = v.lock().unwrap().as_ref().unwrap().history().list("a.md");
            sleep(ms(2));
        }));
        sleep(ms(4000));
        stop.store(true, Ordering::Relaxed);
        for _ in 0..7 {
            assert!(rx.recv_timeout(Duration::from_secs(40)).expect("still waiting") > 0);
        }
    }
}
