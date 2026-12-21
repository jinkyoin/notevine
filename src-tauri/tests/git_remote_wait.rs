//! Backups against remotes that answer slowly, stop halfway or never answer: real Git
//! against a small server on this PC (or a stand-in for ssh), with short limits.
//! Also: an encrypted vault whose Git settings are missing, changed or unreadable.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use notevine_lib::backup::{
    BackupResult, backup_with_limits, clone_with_limits, enable_encryption_in, init_in, set_remote_in,
};
use notevine_lib::crypt::{MasterKey, recovery_code};
use notevine_lib::git_net::NetLimits;

/// For what must be cut off, and for lines that are slow but move: short, so the tests end soon.
const LIMITS: NetLimits = NetLimits { stall: Duration::from_secs(5), login: Duration::from_secs(5) };
/// For what must simply work (a backup after one that was cut off, say): a busy PC or a slow
/// CI machine can take seconds to start Git and take a pack in, and that is not under test.
const AT_EASE: NetLimits = NetLimits { stall: Duration::from_secs(30), login: Duration::from_secs(30) };
const STALLED: &str = "원격 저장소가 3분 동안 응답하지 않아 연결을 끊었습니다";
const NOT_SENT: &str = "원격으로 보낼 백업에 암호화되지 않은 내용이 있어 보내지 않았습니다";

/// The key the filter child finds. Every test asks for it first, so the variables are set
/// before any of them starts a thread or Git.
fn key() -> &'static MasterKey {
    static KEY: OnceLock<MasterKey> = OnceLock::new();
    KEY.get_or_init(|| {
        let k = MasterKey::generate();
        // SAFETY: all tests wait here until the variables are set; nothing changes them later.
        unsafe {
            std::env::set_var("NOTEVINE_KEY_STORE", "test");
            std::env::set_var("NOTEVINE_TEST_KEY", recovery_code(&k));
            // Never this PC's real credential store: an empty helper drops the configured ones.
            std::env::set_var("GIT_CONFIG_COUNT", "3");
            std::env::set_var("GIT_CONFIG_KEY_0", "credential.helper");
            std::env::set_var("GIT_CONFIG_VALUE_0", "");
            // Never the real ssh: `ssh://<name>/…` runs the script `fake_ssh` wrote for <name>.
            std::env::set_var("GIT_CONFIG_KEY_1", "core.sshCommand");
            std::env::set_var("GIT_CONFIG_VALUE_1", format!("sh '{}'", ssh_dir().join("ssh.sh").display()));
            std::env::set_var("GIT_CONFIG_KEY_2", "ssh.variant");
            std::env::set_var("GIT_CONFIG_VALUE_2", "simple");
        }
        k
    })
}

/// Where the stand-ins for ssh are, one script per host name.
fn ssh_dir() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("notevine-fake-ssh-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let dir = PathBuf::from(dir.to_string_lossy().replace('\\', "/"));
    std::fs::write(dir.join("ssh.sh"), format!("exec sh '{}/'\"$1\".sh \"$@\"\n", dir.display())).unwrap();
    dir
}

fn exe() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_notevine"))
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").args(args).current_dir(dir).output().expect("git runs");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim_end().to_string()
}

/// Held by every test; a test that must see no other Git of these tests holds it alone.
static TESTS: std::sync::RwLock<()> = std::sync::RwLock::new(());

fn git_here() -> bool {
    key();
    Command::new("git").arg("--version").output().is_ok_and(|o| o.status.success())
}

/// `None`: no Git on this PC, so the test is skipped.
fn installed() -> Option<std::sync::RwLockReadGuard<'static, ()>> {
    git_here().then(|| TESTS.read().unwrap_or_else(|e| e.into_inner()))
}

fn installed_alone() -> Option<std::sync::RwLockWriteGuard<'static, ()>> {
    git_here().then(|| TESTS.write().unwrap_or_else(|e| e.into_inner()))
}

/// What the server does with the requests it is meant to spoil.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Mode {
    Normal,
    /// Takes the connection and says nothing.
    Silent,
    /// Answers fetches, says nothing once a push asks.
    SilentPush,
    /// Stops reading a push after so many bytes.
    StopUpload(usize),
    /// Stops sending a fetch after so many bytes.
    StopDownload(usize),
    /// Takes the whole push in, then never says so.
    AppliedButSilent,
    /// Slow both ways: so many bytes, then a pause.
    Slow(usize, Duration),
}

struct Server {
    port: u16,
    mode: Arc<Mutex<Mode>>,
}

impl Server {
    fn start(root: &Path) -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let mode = Arc::new(Mutex::new(Mode::Normal));
        let (root, m) = (root.to_path_buf(), mode.clone());
        std::thread::spawn(move || {
            for c in listener.incoming().flatten() {
                let (root, mode) = (root.clone(), *m.lock().unwrap());
                std::thread::spawn(move || {
                    let _ = serve(c, &root, mode);
                });
            }
        });
        Server { port, mode }
    }

    fn url(&self) -> String {
        format!("http://127.0.0.1:{}/remote.git", self.port)
    }

    fn set(&self, m: Mode) {
        *self.mode.lock().unwrap() = m;
    }
}

/// Keeps the connection open without a word until the other side leaves.
fn hold(mut c: TcpStream) {
    let _ = c.set_read_timeout(Some(Duration::from_millis(500)));
    let _keep = c.try_clone();
    std::thread::sleep(Duration::from_secs(120));
    let _ = c.flush();
}

/// Reads a request's body into `sink`. `false`: it stopped after `stop_at` bytes, as the
/// server meant to. `slow`: so many bytes, then a pause; each part waits its share.
fn read_body(
    r: &mut BufReader<TcpStream>,
    chunked: bool,
    length: Option<usize>,
    stop_at: Option<usize>,
    slow: Option<(usize, Duration)>,
    sink: &mut dyn Write,
) -> std::io::Result<bool> {
    let mut got = 0;
    let mut buf = vec![0u8; 64 << 10];
    let mut take = |r: &mut BufReader<TcpStream>, mut n: usize| -> std::io::Result<bool> {
        while n > 0 {
            let step = n.min(buf.len());
            if let Some((size, pause)) = slow {
                std::thread::sleep(pause.mul_f64(step as f64 / size as f64));
            }
            r.read_exact(&mut buf[..step])?;
            sink.write_all(&buf[..step])?;
            got += step;
            n -= step;
            if stop_at.is_some_and(|limit| got >= limit) {
                return Ok(false);
            }
        }
        Ok(true)
    };
    if chunked {
        loop {
            let mut l = String::new();
            r.read_line(&mut l)?;
            let n = usize::from_str_radix(l.trim(), 16).unwrap_or(0);
            if !take(r, n)? {
                return Ok(false);
            }
            let mut end = String::new();
            r.read_line(&mut end)?;
            if n == 0 {
                return Ok(true);
            }
        }
    }
    take(r, length.unwrap_or(0))
}

/// One request, answered by `git http-backend`.
fn serve(c: TcpStream, root: &Path, mode: Mode) -> std::io::Result<()> {
    if mode == Mode::Silent {
        hold(c);
        return Ok(());
    }
    let mut r = BufReader::new(c.try_clone()?);
    let mut line = String::new();
    r.read_line(&mut line)?;
    let mut f = line.split(' ');
    let (method, target) = (f.next().unwrap_or("").to_string(), f.next().unwrap_or("").to_string());
    let (path, query) = target.split_once('?').unwrap_or((&target, ""));
    let mut headers = std::collections::HashMap::new();
    loop {
        let mut l = String::new();
        r.read_line(&mut l)?;
        let Some((k, v)) = l.trim_end().split_once(':') else { break };
        headers.insert(k.to_lowercase(), v.trim().to_string());
    }
    let header = |k: &str| headers.get(k).cloned().unwrap_or_default();
    let push = target.contains("git-receive-pack");
    if push && mode == Mode::SilentPush {
        hold(c);
        return Ok(());
    }

    let chunked = header("transfer-encoding") == "chunked";
    let length: Option<usize> = header("content-length").parse().ok();
    let stop_at = match mode {
        Mode::StopUpload(limit) if push => Some(limit),
        _ => None,
    };
    let slow_push = match mode {
        Mode::Slow(size, pause) if method == "POST" && push => Some((size, pause)),
        _ => None,
    };
    // `None`: the body's length is not known yet, and Git reads it to its end.
    let start = |length: Option<usize>| {
        let mut b = Command::new("git");
        b.arg("http-backend")
            .env("GIT_PROJECT_ROOT", root)
            .env("GIT_HTTP_EXPORT_ALL", "1")
            .env("REQUEST_METHOD", &method)
            .env("PATH_INFO", path)
            .env("QUERY_STRING", query)
            .env("CONTENT_TYPE", header("content-type"))
            .env("HTTP_CONTENT_ENCODING", header("content-encoding"))
            .env("GIT_PROTOCOL", header("git-protocol"))
            .env_remove("CONTENT_LENGTH")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(n) = length {
            b.env("CONTENT_LENGTH", n.to_string());
        }
        b.spawn()
    };

    if matches!(mode, Mode::Normal | Mode::Slow(..)) {
        // Like a real server: the body goes on to Git as it comes and the answer back as it
        // is made. Gathering either first would be a silence no real server makes.
        let mut backend = start(if chunked { None } else { Some(length.unwrap_or(0)) })?;
        let mut stdin = backend.stdin.take().unwrap();
        let feeder = std::thread::spawn(move || read_body(&mut r, chunked, length, None, slow_push, &mut stdin));
        let mut from = backend.stdout.take().unwrap();
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") && from.read(&mut byte)? == 1 {
            head.push(byte[0]);
        }
        let head = String::from_utf8_lossy(&head).to_string();
        let status = head.lines().find_map(|l| l.strip_prefix("Status: ")).unwrap_or("200 OK").to_string();
        let mut c = c;
        // Chunked, so the end is told in words: a closed connection can arrive as a reset.
        write!(c, "HTTP/1.1 {status}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n")?;
        for l in head.lines().filter(|l| !l.is_empty() && !l.starts_with("Status: ")) {
            write!(c, "{l}\r\n")?;
        }
        write!(c, "\r\n")?;
        let mut buf = vec![0; 64 << 10];
        loop {
            let n = from.read(&mut buf)?;
            if n == 0 {
                break;
            }
            write!(c, "{n:x}\r\n")?;
            c.write_all(&buf[..n])?;
            write!(c, "\r\n")?;
            if let Mode::Slow(size, pause) = mode
                && method == "POST"
                && !push
            {
                std::thread::sleep(pause.mul_f64(n as f64 / size as f64));
            }
        }
        write!(c, "0\r\n\r\n")?;
        let _ = feeder.join();
        backend.wait()?;
        return Ok(());
    }

    // The modes that spoil a request see all of it first.
    let mut body = Vec::new();
    if !read_body(&mut r, chunked, length, stop_at, None, &mut body)? {
        hold(c);
        return Ok(());
    }
    let mut backend = start(Some(body.len()))?;
    let mut stdin = backend.stdin.take().unwrap();
    let writer = std::thread::spawn(move || stdin.write_all(&body));
    let out = backend.wait_with_output()?.stdout;
    let _ = writer.join();
    if mode == Mode::AppliedButSilent && push && method == "POST" {
        hold(c);
        return Ok(());
    }

    let split = out.windows(4).position(|w| w == b"\r\n\r\n").unwrap_or(0);
    let head = String::from_utf8_lossy(&out[..split]).to_string();
    let status = head.lines().find_map(|l| l.strip_prefix("Status: ")).unwrap_or("200 OK").to_string();
    let mut c = c;
    write!(c, "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n", out.len() - split - 4)?;
    for l in head.lines().filter(|l| !l.starts_with("Status: ")) {
        write!(c, "{l}\r\n")?;
    }
    write!(c, "\r\n")?;
    let content = &out[split + 4..];
    let pack = method == "POST" && !push && content.len() > 4096;
    match mode {
        Mode::StopDownload(n) if pack => {
            c.write_all(&content[..n.min(content.len() / 2)])?;
            hold(c);
        }
        _ => c.write_all(content)?,
    }
    Ok(())
}

/// An empty remote behind a server, and a vault with one note that points at it.
struct Setup {
    tmp: tempfile::TempDir,
    server: Server,
    vault: PathBuf,
}

impl Setup {
    fn new() -> Setup {
        let tmp = tempfile::tempdir().unwrap();
        let remote = tmp.path().join("remote.git");
        std::fs::create_dir(&remote).unwrap();
        git(&remote, &["init", "-q", "--bare", "-b", "main"]);
        git(&remote, &["config", "http.receivepack", "true"]);
        // A busy server says so every 5 s (fetch) or now and then (push); here it has to be sooner.
        git(&remote, &["config", "uploadpack.keepAlive", "1"]);
        git(&remote, &["config", "receive.keepAlive", "1"]);
        let server = Server::start(tmp.path());
        let vault = tmp.path().join("vault");
        std::fs::create_dir(&vault).unwrap();
        std::fs::write(vault.join("회의.md"), "예산 확정\n").unwrap();
        init_in(&vault).unwrap();
        set_remote_in(&vault, &server.url()).unwrap();
        Setup { tmp, server, vault }
    }

    fn remote(&self) -> PathBuf {
        self.tmp.path().join("remote.git")
    }

    fn backup(&self) -> Result<BackupResult, String> {
        self.backup_with(&AT_EASE)
    }

    fn backup_with(&self, limits: &NetLimits) -> Result<BackupResult, String> {
        backup_with_limits(&self.vault, "백업", None, Path::new(""), limits).map_err(|e| e.to_string())
    }

    /// A backup that must be given up on; the vault must be as good as before.
    fn backup_stalls(&self) {
        let start = Instant::now();
        let e = self.backup_with(&LIMITS).unwrap_err();
        assert!(e.starts_with(STALLED), "{e}");
        assert!(start.elapsed() < Duration::from_secs(90), "{:?}", start.elapsed());
        assert_eq!(std::fs::read_to_string(self.vault.join("회의.md")).unwrap(), "예산 확정\n");
        assert_eq!(git(&self.vault, &["status", "--porcelain"]), "", "committed on this PC");
        git(&self.vault, &["fsck", "--strict"]);
        let locks = find_locks(&self.vault.join(".git"));
        assert!(locks.is_empty(), "{locks:?}");
    }

    fn in_step(&self) -> bool {
        git(&self.remote(), &["rev-parse", "main"]) == git(&self.vault, &["rev-parse", "HEAD"])
    }
}

fn find_locks(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(find_locks(&p));
        } else if p.extension().is_some_and(|x| x == "lock") {
            out.push(p);
        }
    }
    out
}

/// Content that does not compress, so its size is what goes over the line.
fn noise(len: usize) -> Vec<u8> {
    let mut x = 88172645463325252u64;
    let mut out = Vec::with_capacity(len + 8);
    while out.len() < len {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        out.extend(x.to_le_bytes());
    }
    out.truncate(len);
    out
}

#[test]
fn a_fetch_from_a_silent_server_ends_and_the_next_backup_works() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    s.server.set(Mode::Silent);
    s.backup_stalls();
    s.server.set(Mode::Normal);
    let r = s.backup().unwrap();
    assert!(r.pushed && !r.committed, "{r:?}");
    assert!(s.in_step());
}

#[test]
fn a_push_to_a_silent_server_ends_and_the_next_backup_works() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    s.server.set(Mode::SilentPush);
    s.backup_stalls();
    s.server.set(Mode::Normal);
    assert!(s.backup().unwrap().pushed);
    assert!(s.in_step());
}

#[test]
fn a_push_the_server_stops_reading_ends_and_the_next_backup_works() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    std::fs::write(s.vault.join("첨부.bin"), noise(24 << 20)).unwrap();
    s.server.set(Mode::StopUpload(1 << 20));
    s.backup_stalls();
    s.server.set(Mode::Normal);
    assert!(s.backup().unwrap().pushed);
    assert!(s.in_step());
}

#[test]
fn a_push_that_arrived_without_an_answer_is_settled_by_the_next_backup() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    s.server.set(Mode::AppliedButSilent);
    s.backup_stalls();
    assert!(s.in_step(), "the server took it");
    s.server.set(Mode::Normal);
    assert_eq!(s.backup().unwrap(), BackupResult::default(), "nothing left to send");
    std::fs::write(s.vault.join("할 일.md"), "- 질의서\n").unwrap();
    let r = s.backup().unwrap();
    assert!(r.committed && r.pushed && !r.pulled, "{r:?}");
    assert!(s.in_step());
    assert_eq!(git(&s.remote(), &["rev-list", "--count", "main"]), "2", "no history was replaced");
}

#[test]
fn a_lock_left_as_the_app_closed_does_not_stop_the_next_backup() {
    // Alone: a lock is only removed while no other Git runs.
    let Some(_alone) = installed_alone() else {
        return;
    };
    let s = Setup::new();
    assert!(s.backup().unwrap().pushed);
    // Another PC backs up, so this one's next fetch has a branch to move.
    let other = s.tmp.path().join("other");
    clone_with_limits(&s.server.url(), &other, None, Path::new(""), &AT_EASE).unwrap();
    std::fs::write(other.join("할 일.md"), "- 질의서\n").unwrap();
    assert!(backup_with_limits(&other, "백업", None, Path::new(""), &AT_EASE).unwrap().pushed);

    // The app closed while a fetch held this lock and another Git ran on the PC.
    let git_dir = s.vault.join(".git");
    let lock = git_dir.join("refs/remotes/origin/main.lock");
    std::fs::write(&lock, "").unwrap();
    let e = s.backup().unwrap_err();
    assert!(e.contains("refs/remotes/origin/main"), "a lock nobody wrote down stays: {e}");
    let m = std::fs::metadata(&lock).unwrap();
    let nanos = |t: std::time::SystemTime| t.duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
    let line = format!(
        "{}\t{}\t{}\trefs/remotes/origin/main.lock\n",
        nanos(m.modified().unwrap()),
        nanos(m.created().unwrap()),
        m.len()
    );
    std::fs::write(git_dir.join("notevine-left-locks"), line).unwrap();
    // A Git of another program on this PC (an editor, another app) puts it off to a later
    // backup: right, as that Git could be the one holding it. Then it must all still be there.
    let left = git_dir.join("notevine-left-locks");
    let start = Instant::now();
    let r = loop {
        match s.backup() {
            Ok(r) => break r,
            Err(e) => {
                assert!(e.contains("refs/remotes/origin/main"), "{e}");
                assert!(lock.exists() && left.exists(), "put off, not lost");
                if start.elapsed() > Duration::from_secs(60) {
                    eprintln!("another Git ran on this PC the whole time: only the putting off was seen");
                    return;
                }
                std::thread::sleep(Duration::from_secs(2));
            }
        }
    };
    assert!(r.pulled, "{r:?}");
    assert!(!lock.exists() && !git_dir.join("notevine-left-locks").exists());
    assert_eq!(std::fs::read_to_string(s.vault.join("할 일.md")).unwrap(), "- 질의서\n");
}

#[test]
fn a_slow_but_moving_line_is_not_cut() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    std::fs::write(s.vault.join("첨부.bin"), noise(24 << 20)).unwrap();
    s.server.set(Mode::Slow(1 << 20, Duration::from_millis(700)));
    let start = Instant::now();
    assert!(s.backup_with(&LIMITS).unwrap().pushed);
    assert!(start.elapsed() > LIMITS.stall * 2, "slow enough to tell: {:?}", start.elapsed());
    assert!(s.in_step());

    let dest = s.tmp.path().join("received");
    let start = Instant::now();
    clone_with_limits(&s.server.url(), &dest, None, Path::new(""), &LIMITS).unwrap();
    assert!(start.elapsed() > LIMITS.stall * 2, "slow enough to tell: {:?}", start.elapsed());
    assert_eq!(std::fs::read(dest.join("첨부.bin")).unwrap(), noise(24 << 20));
}

#[test]
fn receiving_a_repository_that_stops_halfway_ends_and_leaves_nothing() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    std::fs::write(s.vault.join("첨부.bin"), noise(4 << 20)).unwrap();
    assert!(s.backup().unwrap().pushed);
    s.server.set(Mode::StopDownload(1 << 20));
    let dest = s.tmp.path().join("received");
    // An account in the address never shows in what the user is told.
    let url = s.server.url().replace("http://", "http://someone:s3cret-token@");
    let e = clone_with_limits(&url, &dest, None, Path::new(""), &LIMITS).unwrap_err().to_string();
    assert!(e.starts_with(STALLED), "{e}");
    assert!(!e.contains("s3cret") && !e.contains("someone"), "{e}");
    assert!(!dest.exists(), "nothing half received is left");

    let gone = url.replace("remote.git", "nowhere.git");
    s.server.set(Mode::Normal);
    let e = clone_with_limits(&gone, &dest, None, Path::new(""), &AT_EASE).unwrap_err().to_string();
    assert!(e.contains("nowhere.git") && !e.contains("s3cret") && !e.contains("someone"), "{e}");
}

#[cfg(windows)]
#[test]
fn receiving_into_a_folder_inside_another_repository_leaves_its_locks_alone() {
    let Some(_running) = installed() else {
        return;
    };
    let tmp = tempfile::tempdir().unwrap();
    let outer = tmp.path().join("문서");
    std::fs::create_dir(&outer).unwrap();
    git(&outer, &["init", "-q"]);
    // Right in it: the folder Git runs in is the top of that repository.
    let dest = outer.join("받은 노트");
    // A remote that never says a word.
    let url = format!("ssh://{}/remote.git", fake_ssh_host(&format!("silent-{}", std::process::id()), "sleep 70\n"));
    let lock = outer.join(".git").join("packed-refs.lock");
    let other = {
        let lock = lock.clone();
        // Another program at work in that repository while the remote is silent.
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(2));
            std::fs::write(&lock, "").unwrap();
        })
    };
    let start = Instant::now();
    let e = clone_with_limits(&url, &dest, None, Path::new(""), &LIMITS).unwrap_err().to_string();
    other.join().unwrap();
    assert!(e.starts_with(STALLED), "{e}");
    assert!(start.elapsed() < Duration::from_secs(60), "{:?}", start.elapsed());
    assert!(lock.exists(), "the other repository's lock is not the clone's");
    assert!(!dest.exists(), "nothing half received is left");
}

/// Makes `script` stand in for ssh to the host `name`; `$2` is the command for the server.
fn fake_ssh_host(name: &str, script: &str) -> String {
    std::fs::write(ssh_dir().join(format!("{name}.sh")), script).unwrap();
    name.to_string()
}

/// Makes `script` stand in for ssh in this vault.
fn fake_ssh(s: &Setup, script: &str) {
    let host = fake_ssh_host(&format!("vault-{}", s.server.port), script);
    set_remote_in(&s.vault, &format!("ssh://{host}/remote.git")).unwrap();
}

#[cfg(windows)]
#[test]
fn a_silent_ssh_is_ended_with_everything_it_started_and_nothing_else() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    let beat = s.tmp.path().join("beat").to_string_lossy().replace('\\', "/");
    // The odd number of seconds tells this test's programs from any other `sleep` here.
    let (ours, others) = (format!("100.{}", s.server.port), format!("90.{}", s.server.port));
    fake_ssh(&s, &format!("echo $$ > '{beat}'\nsleep {ours} &\nsleep {ours}\n"));
    let sleeping = |seconds: &str| {
        let list = "Get-CimInstance Win32_Process -Filter \"Name='sleep.exe'\" | ForEach-Object CommandLine";
        let out = Command::new("powershell").args(["-NoProfile", "-Command", list]).output().unwrap();
        String::from_utf8_lossy(&out.stdout).lines().filter(|l| l.trim_end().ends_with(seconds)).count()
    };
    // Another Git on this PC, doing something of its own.
    let alias = format!("alias.z=!sleep {others}");
    let mut other = Command::new("git").args(["-c", &alias, "z"]).spawn().unwrap();
    let start = Instant::now();
    while sleeping(&others) == 0 {
        assert!(start.elapsed() < Duration::from_secs(60), "the other Git never started");
    }

    s.backup_stalls();
    assert!(Path::new(&beat).exists(), "the stand-in ran");
    let (left, spared) = (sleeping(&ours), sleeping(&others) == 1 && other.try_wait().unwrap().is_none());
    let _ = Command::new("taskkill").args(["/PID", &other.id().to_string(), "/T", "/F"]).output();
    let _ = other.wait();
    assert_eq!(left, 0, "programs of the ended command still run");
    assert!(spared, "another Git was ended");
}

#[test]
fn a_slow_ssh_is_not_cut() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    std::fs::write(s.vault.join("첨부.bin"), noise(8 << 20)).unwrap();
    let remote = s.remote().to_string_lossy().replace('\\', "/");
    let slow = "binmode STDIN; binmode STDOUT; while (sysread(STDIN, $b, 65536)) { \
                syswrite(STDOUT, $b); select(undef, undef, undef, 0.12); }";
    fake_ssh(
        &s,
        &format!(
            "case \"$2\" in\n*receive-pack*) perl -e '{slow}' | git receive-pack '{remote}' ;;\n\
             *) git upload-pack '{remote}' ;;\nesac\n"
        ),
    );
    let start = Instant::now();
    assert!(s.backup_with(&LIMITS).unwrap().pushed);
    assert!(start.elapsed() > LIMITS.stall * 2, "slow enough to tell: {:?}", start.elapsed());
    assert!(s.in_step());
}

// ---- an encrypted vault and its Git settings ----

fn encrypted(s: &Setup) -> PathBuf {
    let v = s.tmp.path().join("encrypted");
    std::fs::create_dir(&v).unwrap();
    std::fs::write(v.join("회의.md"), "예산 확정\n").unwrap();
    enable_encryption_in(&v, key(), exe(), chrono::Local::now()).unwrap();
    set_remote_in(&v, &s.remote().to_string_lossy()).unwrap();
    v
}

fn backup_encrypted(v: &Path) -> Result<BackupResult, String> {
    backup_with_limits(v, "백업", Some(key()), exe(), &NetLimits::default()).map_err(|e| e.to_string())
}

/// No object on the remote holds `text` as it is.
fn assert_never_plain(remote: &Path, text: &str) {
    let ids = git(remote, &["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"]);
    for id in ids.lines().filter_map(|l| l.strip_suffix(" blob")) {
        let out = Command::new("git").args(["cat-file", "blob", id]).current_dir(remote).output().unwrap().stdout;
        assert!(!String::from_utf8_lossy(&out).contains(text), "plain text on the remote");
    }
}

#[test]
fn filter_settings_that_are_missing_or_changed_are_put_back_before_a_backup() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    let v = encrypted(&s);
    for (i, change) in [
        &["config", "--local", "--unset", "filter.notevine.process"][..],
        &["config", "--local", "filter.notevine.required", "false"],
        &["config", "--local", "filter.notevine.process", ""],
        &["config", "--local", "--remove-section", "filter.notevine"],
    ]
    .into_iter()
    .enumerate()
    {
        git(&v, change);
        std::fs::write(v.join("비밀.md"), format!("평문 비밀 {i}\n")).unwrap();
        let r = backup_encrypted(&v).unwrap();
        assert!(r.committed && r.pushed, "{change:?}: {r:?}");
        assert_eq!(git(&v, &["config", "--local", "--get", "filter.notevine.required"]), "true");
    }
    assert_never_plain(&s.remote(), "평문 비밀");
}

#[test]
fn settings_that_cannot_be_read_stop_the_backup() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    let v = encrypted(&s);
    assert!(backup_encrypted(&v).unwrap().pushed);
    let before = git(&s.remote(), &["rev-parse", "main"]);
    let config = v.join(".git/config");
    let good = std::fs::read(&config).unwrap();
    std::fs::write(v.join("비밀.md"), "평문 비밀\n").unwrap();
    std::fs::write(&config, [&good[..], b"\n[broken\n"].concat()).unwrap();
    backup_encrypted(&v).unwrap_err();
    std::fs::write(&config, &good).unwrap();
    assert_eq!(git(&v, &["rev-parse", "HEAD"]), before, "nothing committed");
    assert_eq!(git(&s.remote(), &["rev-parse", "main"]), before, "nothing sent");
}

#[test]
fn a_filter_switched_off_behind_the_settings_never_sends_plain_text() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    let v = encrypted(&s);
    assert!(backup_encrypted(&v).unwrap().pushed);
    // An included file comes after the app's own settings and wins over them.
    let off = s.tmp.path().join("off.config");
    std::fs::write(&off, "[filter \"notevine\"]\n\tprocess =\n\trequired = false\n").unwrap();
    git(&v, &["config", "--local", "include.path", &off.to_string_lossy()]);
    std::fs::write(v.join("비밀.md"), "평문 비밀\n").unwrap();
    let e = backup_encrypted(&v).unwrap_err();
    assert!(e.starts_with(NOT_SENT), "{e}");
    assert_never_plain(&s.remote(), "평문 비밀");
}

#[test]
fn settings_changed_while_a_backup_runs_never_send_plain_text() {
    let Some(_running) = installed() else {
        return;
    };
    let s = Setup::new();
    let v = encrypted(&s);
    assert!(backup_encrypted(&v).unwrap().pushed);
    std::fs::write(v.join("비밀.md"), "평문 비밀\n").unwrap();
    git(&v, &["config", "--local", "--unset", "merge.notevine.name"]);
    // As soon as the backup has checked and written the settings, another program turns
    // the filter off.
    let config = v.join(".git/config");
    let changer = std::thread::spawn(move || {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(60) {
            if let Ok(t) = std::fs::read_to_string(&config)
                && t.contains("Notevine 암호화")
            {
                let off = format!("{t}\n[filter \"notevine\"]\n\tprocess =\n\trequired = false\n");
                if std::fs::write(&config, off).is_ok() {
                    return true;
                }
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        false
    });
    let r = backup_encrypted(&v);
    assert!(changer.join().unwrap(), "the settings were changed during the backup");
    assert!(r.is_err(), "{r:?}");
    assert_never_plain(&s.remote(), "평문 비밀");
}
