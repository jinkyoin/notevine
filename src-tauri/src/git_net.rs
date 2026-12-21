//! Runs the Git commands that talk to a remote (clone, fetch, push) so that they always end.
//!
//! A server that takes the connection and then says nothing would keep Git waiting for
//! ever. A fixed time for the whole command would cut off a big attachment on a slow
//! line, so only *silence* is timed: nothing written, nothing read or sent, no work done
//! by Git or any program it started for [`NetLimits::stall`]. While one of them asks the
//! user to sign in, [`NetLimits::login`] counts instead.
//!
//! What is ended is exactly what the command started (a Windows job object keeps the
//! list), never another Git on this PC.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use crate::error::{AppError, AppResult};

/// How long a command on a remote may go without any progress.
#[derive(Debug, Clone, Copy)]
pub struct NetLimits {
    /// Nothing at all moves. Longer than the 60–100 s after which usual web proxies give
    /// up on a silent server themselves, so a server that is only busy is not cut off.
    pub stall: Duration,
    /// A sign-in window (or another credential program) is waiting for the user.
    pub login: Duration,
}

impl Default for NetLimits {
    fn default() -> Self {
        NetLimits { stall: Duration::from_secs(180), login: Duration::from_secs(600) }
    }
}

/// What the watch counts as a sign of life.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Activity {
    /// Bytes Git wrote to its output.
    output: u64,
    /// Bytes all its processes read and wrote (files, and the pipes between them).
    io: u64,
    /// Bytes and number of their other system calls: what goes through a socket, but also
    /// every look whether something came.
    other: u64,
    other_calls: u64,
    /// CPU time of all its processes.
    cpu: Duration,
}

/// Why a command was ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Why {
    Stall,
    Login,
}

impl From<Why> for AppError {
    fn from(w: Why) -> AppError {
        match w {
            Why::Stall => AppError::RemoteStalled,
            Why::Login => AppError::LoginTimeout,
        }
    }
}

/// Looking at a socket counts 16 bytes although nothing came (measured: curl does it 16
/// times a second while it waits). Only more than this per call is traffic.
const IDLE_CALL: u64 = 24;

/// Looks are this far apart (less with short limits).
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// Adds up the quiet time between looks.
struct Watch {
    limits: NetLimits,
    last: Activity,
    quiet: Duration,
    asking: Duration,
}

impl Watch {
    fn new(limits: NetLimits) -> Watch {
        Watch { limits, last: Activity::default(), quiet: Duration::ZERO, asking: Duration::ZERO }
    }

    /// One look, `since` after the one before.
    fn look(&mut self, since: Duration, now: Activity, login: bool) -> Option<Why> {
        // A PC that slept between two looks was not waiting for the server.
        let counted = since.min(LOOK_EVERY * 2);
        // Waiting in a loop costs a little CPU: that is not progress, real work is.
        let worked = now.cpu.saturating_sub(self.last.cpu) * 10 >= since.max(Duration::from_millis(1));
        let calls = now.other_calls.saturating_sub(self.last.other_calls);
        let traffic = now.other.saturating_sub(self.last.other) > calls * IDLE_CALL;
        let moved = now.output != self.last.output || now.io != self.last.io || traffic || worked;
        self.last = now;
        if login {
            self.quiet = Duration::ZERO;
            self.asking += counted;
            return (self.asking >= self.limits.login).then_some(Why::Login);
        }
        self.asking = Duration::ZERO;
        self.quiet = if moved { Duration::ZERO } else { self.quiet + counted };
        (self.quiet >= self.limits.stall).then_some(Why::Stall)
    }
}

/// Programs that ask for a name and password: Git Credential Manager and other
/// `git-credential-*` helpers, and the askpass windows of Git and ssh.
fn is_login_program(name: &str) -> bool {
    let n = name.to_lowercase();
    n.starts_with("git-credential") || n.contains("askpass")
}

/// Set when the app closes: nothing new goes to a remote.
static CLOSING: AtomicBool = AtomicBool::new(false);
static RUNNING: Mutex<Vec<Arc<Running>>> = Mutex::new(Vec::new());

/// Ends what still waits for a remote when the app closes, so no Git stays behind for
/// ever. The backups on this PC are done by then, and the next backup sends them.
pub fn stop_all() {
    CLOSING.store(true, Ordering::SeqCst);
    let running: Vec<_> = RUNNING.lock().unwrap_or_else(|e| e.into_inner()).clone();
    for r in running {
        r.stop(Duration::ZERO);
    }
}

/// A command on its way.
struct Running {
    tree: sys::Tree,
    git_dir: Option<PathBuf>,
    /// Lock files that were there before it: not its own.
    locks_before: Vec<PathBuf>,
}

impl Running {
    fn stop(&self, patience: Duration) {
        self.tree.kill();
        if let Some(d) = &self.git_dir {
            clear_locks(d, &self.locks_before, patience);
        }
    }
}

/// Output of a command that ended by itself.
pub struct NetOutput {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// Runs `c` until it ends or makes no progress for as long as `limits` allow; then it and
/// every program it started are ended, and the lock files they left in `repo` removed.
pub fn run(mut c: Command, repo: Option<&Path>, limits: &NetLimits) -> AppResult<NetOutput> {
    if CLOSING.load(Ordering::SeqCst) {
        return Err(AppError::System("앱을 닫는 중이라 원격 저장소에 연결하지 않았습니다".into()));
    }
    c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let git_dir = repo.map(|r| r.join(".git")).filter(|g| g.is_dir());
    let locks_before = git_dir.as_deref().map(locks).unwrap_or_default();
    let (mut child, tree) = sys::spawn(&mut c)?;
    let seen = Arc::new(AtomicU64::new(0));
    let stdout = child.stdout.take().map(|p| read_in_background(p, seen.clone()));
    let stderr = child.stderr.take().map(|p| read_in_background(p, seen.clone()));
    let running = Arc::new(Running { tree, git_dir, locks_before });
    RUNNING.lock().unwrap_or_else(|e| e.into_inner()).push(running.clone());
    if CLOSING.load(Ordering::SeqCst) {
        running.stop(Duration::ZERO); // the app began to close just before this one was listed
    }
    let ended = wait(&mut child, &running, &seen, limits);
    RUNNING.lock().unwrap_or_else(|e| e.into_inner()).retain(|r| !Arc::ptr_eq(r, &running));
    let status = match ended {
        Ok(s) => s,
        Err(why) => {
            running.stop(LOCK_PATIENCE);
            let _ = child.try_wait();
            return Err(why);
        }
    };
    Ok(NetOutput { status, stdout: collect(stdout), stderr: collect(stderr) })
}

fn wait(child: &mut Child, running: &Running, seen: &AtomicU64, limits: &NetLimits) -> AppResult<ExitStatus> {
    let every = LOOK_EVERY.min(limits.stall.min(limits.login) / 5);
    let mut watch = Watch::new(*limits);
    let mut looked = Instant::now();
    loop {
        if let Some(s) = child.try_wait()? {
            return Ok(s);
        }
        std::thread::sleep(Duration::from_millis(20));
        let since = looked.elapsed();
        if since < every {
            continue;
        }
        looked = Instant::now();
        let now = Activity { output: seen.load(Ordering::Relaxed), ..running.tree.used() };
        if let Some(why) = watch.look(since, now, running.tree.asks_to_sign_in()) {
            return Err(why.into());
        }
    }
}

/// Reads a pipe to its end on its own thread, counting what comes.
fn read_in_background(mut r: impl Read + Send + 'static, seen: Arc<AtomicU64>) -> mpsc::Receiver<Vec<u8>> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        while let Ok(n) = r.read(&mut buf) {
            if n == 0 || tx.send(buf[..n].to_vec()).is_err() {
                break;
            }
            seen.fetch_add(n as u64, Ordering::Relaxed);
        }
    });
    rx
}

/// All of a pipe. Git has ended; a program it left running may still hold the pipe open,
/// so the rest is waited for only briefly.
fn collect(rx: Option<mpsc::Receiver<Vec<u8>>>) -> Vec<u8> {
    let mut out = Vec::new();
    if let Some(rx) = rx {
        while let Ok(part) = rx.recv_timeout(Duration::from_secs(2)) {
            out.extend(part);
        }
    }
    out
}

/// A lock nobody finishes with for this long is left over.
const LOCK_PATIENCE: Duration = Duration::from_secs(10);

/// The lock files a fetch or push can hold: directly in `.git` (but never the index's,
/// which they don't take), of the remote's branches, and of the reftable format.
fn locks(git_dir: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, deep: bool, out: &mut Vec<PathBuf>) {
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let (p, Ok(kind)) = (e.path(), e.file_type()) else { continue };
            if kind.is_dir() {
                if deep {
                    walk(&p, true, out);
                }
            } else if p.extension().is_some_and(|x| x == "lock") && p.file_name().is_some_and(|n| n != "index.lock") {
                out.push(p);
            }
        }
    }
    let mut out = Vec::new();
    walk(git_dir, false, &mut out);
    walk(&git_dir.join("refs").join("remotes"), true, &mut out);
    walk(&git_dir.join("reftable"), false, &mut out);
    out
}

/// A lock file as it was seen: when it was written and made, and its size. Git makes a
/// lock with "create only if new", so a lock with the same of all three is the same one.
type LockId = (u128, u128, u64);

fn lock_id(p: &Path) -> Option<LockId> {
    let m = std::fs::metadata(p).ok()?;
    let nanos = |t: std::io::Result<std::time::SystemTime>| -> Option<u128> {
        Some(t.ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos())
    };
    Some((nanos(m.modified())?, nanos(m.created())?, m.len()))
}

/// Removes the locks that appeared while the ended command ran: Git can't clean up after
/// itself then, and a lock left behind would stop every later backup. A lock that could
/// be another Git's is left alone: only when no other Git runs on this PC, or when the
/// lock stays for `patience` (Git holds one for moments), is it taken for a leftover.
fn clear_locks(git_dir: &Path, before: &[PathBuf], patience: Duration) {
    clear_locks_if(git_dir, before, patience, sys::another_git_runs)
}

fn clear_locks_if(git_dir: &Path, before: &[PathBuf], patience: Duration, others: impl Fn() -> bool) {
    let start = Instant::now();
    let mut left: Vec<_> =
        locks(git_dir).into_iter().filter(|p| !before.contains(p)).map(|p| (lock_id(&p), p)).collect();
    while !left.is_empty() {
        left.retain(|(was, p)| was.is_some() && lock_id(p) == *was);
        let waited = start.elapsed() >= patience;
        if !others() || (waited && !patience.is_zero()) {
            for (_, p) in &left {
                let _ = std::fs::remove_file(p);
            }
            return;
        }
        if waited {
            // The app is closing and can't wait: the next backup removes them.
            note_left(git_dir, &left);
            return;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

/// Where the locks of a command ended as the app closed are written down, in `.git`.
const LEFT_LOCKS: &str = "notevine-left-locks";

fn note_left(git_dir: &Path, left: &[(Option<LockId>, PathBuf)]) {
    use std::io::Write;
    let text: String = left
        .iter()
        .filter_map(|(id, p)| {
            let (m, c, len) = (*id)?;
            let rel = p.strip_prefix(git_dir).ok()?.to_str()?.replace('\\', "/");
            Some(format!("{m}\t{c}\t{len}\t{rel}\n"))
        })
        .collect();
    if text.is_empty() {
        return;
    }
    let file = std::fs::OpenOptions::new().create(true).append(true).open(git_dir.join(LEFT_LOCKS));
    if let Ok(mut f) = file {
        let _ = f.write_all(text.as_bytes());
    }
}

/// Removes the locks written down by [`note_left`] that are still exactly as they were
/// then: Git that ended with the app never comes back for them. A lock made or changed
/// since (another Git's) stays. Called before a backup starts.
///
/// One of them may have been another program's Git's all along, so nothing goes while any
/// other Git runs: then they wait for the next backup, still written down.
pub fn clear_left_locks(repo: &Path) {
    clear_left_locks_if(repo, || no_other_git_for_a_moment(Duration::from_secs(3)))
}

/// Watches for a moment with no other Git on this PC, for up to `within`: a Git that only
/// looks (as editors do every few seconds) is gone again in a moment.
fn no_other_git_for_a_moment(within: Duration) -> bool {
    let start = Instant::now();
    loop {
        if !sys::another_git_runs() {
            return true;
        }
        if start.elapsed() >= within {
            return false;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn clear_left_locks_if(repo: &Path, quiet: impl FnOnce() -> bool) {
    let git_dir = repo.join(".git");
    let file = git_dir.join(LEFT_LOCKS);
    let Ok(text) = std::fs::read_to_string(&file) else { return };
    let mut still = Vec::new();
    for line in text.lines() {
        let mut f = line.splitn(4, '\t');
        let (Some(m), Some(c), Some(len), Some(rel)) = (f.next(), f.next(), f.next(), f.next()) else { continue };
        let (Ok(m), Ok(c), Ok(len)) = (m.parse(), c.parse(), len.parse()) else { continue };
        let p = git_dir.join(rel);
        // Only the files a fetch or push can lock, and never outside `.git`.
        if rel.split('/').any(|part| part == ".." || part.is_empty()) || !locks(&git_dir).contains(&p) {
            continue;
        }
        let id: LockId = (m, c, len);
        if lock_id(&p) == Some(id) {
            still.push((p, id));
        }
    }
    if !still.is_empty() {
        if !quiet() {
            return; // kept written down for the next backup
        }
        for (p, id) in &still {
            if lock_id(p) == Some(*id) {
                let _ = std::fs::remove_file(p);
            }
        }
    }
    let _ = std::fs::remove_file(&file);
}

#[cfg(windows)]
mod sys {
    use super::*;
    use std::collections::HashMap;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;

    use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
        TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
    };
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION,
        JobObjectBasicAndIoAccountingInformation, JobObjectBasicProcessIdList, QueryInformationJobObject,
    };
    use windows::Win32::System::Threading::{
        OpenProcess, OpenThread, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        ResumeThread, THREAD_SUSPEND_RESUME, TerminateProcess, WaitForSingleObject,
    };
    use windows::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowThreadProcessId, IsWindowVisible};
    use windows::core::{BOOL, PCWSTR};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_SUSPENDED: u32 = 0x0000_0004;

    struct Owned(HANDLE);
    // SAFETY: a kernel handle may be used from any thread.
    unsafe impl Send for Owned {}
    // SAFETY: as above; the calls made with it don't change it.
    unsafe impl Sync for Owned {}
    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY: the handle is this struct's own and closed once.
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    struct Proc {
        parent: u32,
        name: String,
    }

    fn processes() -> HashMap<u32, Proc> {
        let mut out = HashMap::new();
        // SAFETY: plain snapshot calls with a correctly sized entry.
        unsafe {
            let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).map(Owned) else { return out };
            let mut e = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            let mut more = Process32FirstW(snap.0, &mut e).is_ok();
            while more {
                let len = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                let name = String::from_utf16_lossy(&e.szExeFile[..len]);
                out.insert(e.th32ProcessID, Proc { parent: e.th32ParentProcessID, name });
                more = Process32NextW(snap.0, &mut e).is_ok();
            }
        }
        out
    }

    /// The job holds the command and everything it starts. It does not end them when it is
    /// closed: a browser opened for a sign-in belongs to the user and stays.
    pub struct Tree {
        job: Owned,
    }

    /// Starts `c` inside a job: suspended until it is in, so nothing it starts is missed.
    pub fn spawn(c: &mut Command) -> AppResult<(Child, Tree)> {
        // SAFETY: an unnamed job with default settings.
        let job = unsafe { CreateJobObjectW(None, PCWSTR::null()) }.map(Owned).map_err(refused)?;
        c.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        let mut child = c.spawn().map_err(crate::backup::spawn_error)?;
        // SAFETY: both handles are open here.
        let started =
            unsafe { AssignProcessToJobObject(job.0, HANDLE(child.as_raw_handle())) }.and_then(|()| resume(child.id()));
        if let Err(e) = started {
            let _ = child.kill();
            let _ = child.wait();
            return Err(refused(e));
        }
        Ok((child, Tree { job }))
    }

    fn refused(e: windows::core::Error) -> AppError {
        AppError::System(format!("Git을 시작하지 못했습니다: {}", e.message()))
    }

    /// Lets the (only) thread of a process started suspended run.
    fn resume(pid: u32) -> windows::core::Result<()> {
        // SAFETY: snapshot calls with a correctly sized entry; the thread handle is checked.
        unsafe {
            let snap = Owned(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0)?);
            let mut e = THREADENTRY32 { dwSize: size_of::<THREADENTRY32>() as u32, ..Default::default() };
            Thread32First(snap.0, &mut e)?;
            loop {
                if e.th32OwnerProcessID == pid {
                    let t = Owned(OpenThread(THREAD_SUSPEND_RESUME, false, e.th32ThreadID)?);
                    if ResumeThread(t.0) == u32::MAX {
                        return Err(windows::core::Error::from_thread());
                    }
                    return Ok(());
                }
                Thread32Next(snap.0, &mut e)?;
            }
        }
    }

    impl Tree {
        /// What all processes of the job did so far (`output` is not known here).
        pub fn used(&self) -> Activity {
            let mut i = JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION::default();
            // SAFETY: the buffer is the structure this class asks for.
            let ok = unsafe {
                QueryInformationJobObject(
                    Some(self.job.0),
                    JobObjectBasicAndIoAccountingInformation,
                    (&raw mut i).cast(),
                    size_of_val(&i) as u32,
                    None,
                )
            };
            if ok.is_err() {
                return Default::default();
            }
            let cpu = (i.BasicInfo.TotalUserTime + i.BasicInfo.TotalKernelTime).max(0) as u64;
            Activity {
                output: 0,
                io: i.IoInfo.ReadTransferCount + i.IoInfo.WriteTransferCount,
                other: i.IoInfo.OtherTransferCount,
                other_calls: i.IoInfo.OtherOperationCount,
                cpu: Duration::from_nanos(cpu * 100),
            }
        }

        fn pids(&self) -> Vec<u32> {
            const MAX: usize = 1024;
            // Two u32 counts, then the ids.
            let mut buf = vec![0usize; 2 + MAX];
            // SAFETY: the buffer is aligned and as large as said.
            let ok = unsafe {
                QueryInformationJobObject(
                    Some(self.job.0),
                    JobObjectBasicProcessIdList,
                    buf.as_mut_ptr().cast(),
                    size_of_val(buf.as_slice()) as u32,
                    None,
                )
            };
            if ok.is_err() {
                return Vec::new();
            }
            #[cfg(target_pointer_width = "64")]
            let (n, ids) = (buf[0] >> 32, &buf[1..]);
            #[cfg(target_pointer_width = "32")]
            let (n, ids) = (buf[1], &buf[2..]);
            ids.iter().take(n).map(|&p| p as u32).collect()
        }

        /// A credential program runs, or one of the programs shows a window.
        pub fn asks_to_sign_in(&self) -> bool {
            let pids = self.pids();
            let all = processes();
            pids.iter().any(|p| all.get(p).is_some_and(|x| is_login_program(&x.name))) || shows_window(&pids)
        }

        /// Ends the command and what it started, except what a credential program opened
        /// for the user (the browser).
        pub fn kill(&self) {
            // Again for what started in between.
            for _ in 0..5 {
                let pids = self.pids();
                let all = processes();
                let mut ending = Vec::new();
                for &pid in pids.iter().filter(|p| !opened_for_the_user(**p, &pids, &all)) {
                    // SAFETY: the process is checked to be in this job before it is ended, so a
                    // process id used again by another program is not.
                    unsafe {
                        let access = PROCESS_TERMINATE | PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
                        let Ok(h) = OpenProcess(access, false, pid).map(Owned) else { continue };
                        let mut ours = BOOL(0);
                        if IsProcessInJob(h.0, Some(self.job.0), &mut ours).is_ok() && ours.as_bool() {
                            let _ = TerminateProcess(h.0, 1);
                            ending.push(h);
                        }
                    }
                }
                if ending.is_empty() {
                    return;
                }
                for h in &ending {
                    // SAFETY: the handle is open and allows waiting.
                    unsafe { WaitForSingleObject(h.0, 2000) };
                }
            }
        }
    }

    /// Started (through any number of steps) by a credential program, and not Git's own.
    fn opened_for_the_user(pid: u32, ours: &[u32], all: &HashMap<u32, Proc>) -> bool {
        let Some(me) = all.get(&pid) else { return false };
        if me.name.to_lowercase().starts_with("git") || is_login_program(&me.name) {
            return false;
        }
        let mut at = me.parent;
        // Ids can be used again, so a chain could loop: no longer than the list.
        for _ in 0..ours.len() {
            let Some(p) = all.get(&at).filter(|_| ours.contains(&at)) else { return false };
            if is_login_program(&p.name) {
                return true;
            }
            at = p.parent;
        }
        false
    }

    fn shows_window(pids: &[u32]) -> bool {
        struct Look<'a> {
            pids: &'a [u32],
            found: bool,
        }
        extern "system" fn each(w: HWND, l: LPARAM) -> BOOL {
            // SAFETY: `l` is the `Look` below, alive for the whole EnumWindows call.
            let look = unsafe { &mut *(l.0 as *mut Look) };
            let mut pid = 0;
            // SAFETY: plain queries about a window handle the system just gave.
            unsafe {
                GetWindowThreadProcessId(w, Some(&mut pid));
                look.found |= look.pids.contains(&pid) && IsWindowVisible(w).as_bool();
            }
            BOOL::from(!look.found)
        }
        let mut look = Look { pids, found: false };
        // SAFETY: the callback only uses `look`, which outlives the call. (Stopping early is
        // reported as an error, so the result says nothing.)
        unsafe {
            let _ = EnumWindows(Some(each), LPARAM(&raw mut look as isize));
        }
        look.found
    }

    /// Any Git running on this PC (its own commands too), but never this program itself,
    /// even with a name that starts the same (a test program's does).
    pub fn another_git_runs() -> bool {
        let me = std::process::id();
        processes().iter().any(|(&pid, p)| pid != me && p.name.to_lowercase().starts_with("git"))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn a_browser_opened_for_the_sign_in_is_left_alone() {
            let p = |parent, name: &str| Proc { parent, name: name.into() };
            let all = HashMap::from([
                (1, p(99, "git.exe")),
                (2, p(1, "git-remote-https.exe")),
                (3, p(2, "git-credential-manager.exe")),
                (4, p(3, "msedge.exe")),
                (5, p(4, "msedge.exe")),
                (6, p(2, "sh.exe")),
                (7, p(3, "git.exe")),
                (99, p(98, "git-credential-manager.exe")), // not in the job
            ]);
            let ours = [1, 2, 3, 4, 5, 6, 7];
            let kept: Vec<u32> = ours.into_iter().filter(|&i| opened_for_the_user(i, &ours, &all)).collect();
            assert_eq!(kept, [4, 5]);
        }
    }
}

#[cfg(not(windows))]
mod sys {
    use super::*;
    use std::os::unix::process::CommandExt;

    /// The command's process group. (The app is for Windows; elsewhere only its output
    /// counts as progress.)
    pub struct Tree(u32);

    pub fn spawn(c: &mut Command) -> AppResult<(Child, Tree)> {
        let child = c.process_group(0).spawn().map_err(crate::backup::spawn_error)?;
        let id = child.id();
        Ok((child, Tree(id)))
    }

    impl Tree {
        pub fn used(&self) -> Activity {
            Activity::default()
        }
        pub fn asks_to_sign_in(&self) -> bool {
            false
        }
        pub fn kill(&self) {
            let _ = Command::new("kill").args(["-9", "--", &format!("-{}", self.0)]).status();
        }
    }

    pub fn another_git_runs() -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIMITS: NetLimits = NetLimits { stall: Duration::from_secs(10), login: Duration::from_secs(30) };
    const SECOND: Duration = Duration::from_secs(1);

    /// Seconds until the watch gives up, looking once a second at what `at` says.
    fn gives_up(at: impl Fn(u64) -> (Activity, bool)) -> Option<(u64, Why)> {
        let mut w = Watch::new(LIMITS);
        (1..=200).find_map(|t| {
            let (a, login) = at(t);
            w.look(SECOND, a, login).map(|why| (t, why))
        })
    }

    #[test]
    fn only_silence_ends_a_command() {
        let io = |io| Activity { io, ..Default::default() };
        assert_eq!(gives_up(|_| (io(0), false)), Some((10, Why::Stall)));
        assert_eq!(gives_up(|t| (io(t), false)), None, "a byte a second is progress");
        assert_eq!(gives_up(|t| (io(t / 9), false)), None, "so is one every nine seconds");
        assert_eq!(gives_up(|t| (io(t.min(50)), false)), Some((60, Why::Stall)), "stopped halfway");
        let net = |other, other_calls| Activity { other, other_calls, ..Default::default() };
        assert_eq!(gives_up(|t| (net(t * 256, t * 16), false)), Some((10, Why::Stall)), "looking is not traffic");
        assert_eq!(gives_up(|t| (net(t * 1256, t * 17), false)), None, "a packet among the looks is");
        let cpu = |ms| Activity { cpu: Duration::from_millis(ms), ..Default::default() };
        assert_eq!(gives_up(|t| (cpu(t * 20), false)), Some((10, Why::Stall)), "waiting in a loop is not work");
        assert_eq!(gives_up(|t| (cpu(t * 500), false)), None, "packing is");
    }

    #[test]
    fn a_sign_in_has_its_own_longer_limit() {
        let still = Activity::default();
        assert_eq!(gives_up(|_| (still, true)), Some((30, Why::Login)));
        // Signed in after 20 s: the wait for the server starts anew.
        assert_eq!(gives_up(|t| (still, t <= 20)), Some((30, Why::Stall)));
        assert!(is_login_program("git-credential-manager.exe") && is_login_program("ssh-askpass.exe"));
        assert!(!is_login_program("git.exe") && !is_login_program("ssh.exe"));
    }

    #[test]
    fn a_pc_that_slept_was_not_waiting() {
        let mut w = Watch::new(LIMITS);
        assert_eq!(w.look(SECOND, Activity::default(), false), None);
        assert_eq!(w.look(Duration::from_secs(8 * 3600), Activity::default(), false), None);
    }

    /// Not a test of its own: the program the next one starts.
    #[test]
    fn sleeper() {
        if let Some(s) = std::env::var("NOTEVINE_TEST_SLEEP").ok().and_then(|s| s.parse().ok()) {
            std::thread::sleep(Duration::from_secs(s));
        }
    }

    #[cfg(windows)]
    #[test]
    fn a_program_asking_to_sign_in_gets_the_longer_time() {
        let tmp = tempfile::tempdir().unwrap();
        let start = |name: &str, limits: NetLimits| {
            let exe = tmp.path().join(name);
            std::fs::copy(std::env::current_exe().unwrap(), &exe).unwrap();
            let mut c = Command::new(exe);
            c.args(["--exact", "git_net::tests::sleeper"]).env("NOTEVINE_TEST_SLEEP", "8");
            run(c, None, &limits).map(|o| o.status.success()).map_err(|e| e.code())
        };
        let (short, long) = (Duration::from_secs(3), Duration::from_secs(60));
        assert_eq!(start("git-credential-slow.exe", NetLimits { stall: short, login: long }), Ok(true));
        assert_eq!(start("git-credential-never.exe", NetLimits { stall: long, login: short }), Err("login_timeout"));
        assert_eq!(start("quiet.exe", NetLimits { stall: short, login: long }), Err("remote_stalled"));
    }

    #[test]
    fn only_locks_left_by_the_ended_command_are_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let g = tmp.path();
        std::fs::create_dir_all(g.join("refs/remotes/origin")).unwrap();
        std::fs::create_dir_all(g.join("refs/heads")).unwrap();
        std::fs::write(g.join("config.lock"), "").unwrap();
        let before = locks(g);
        for f in ["packed-refs.lock", "refs/remotes/origin/main.lock", "index.lock", "refs/heads/main.lock"] {
            std::fs::write(g.join(f), "").unwrap();
        }
        clear_locks(g, &before, Duration::from_secs(1));
        let there = |f: &str| g.join(f).exists();
        assert!(!there("packed-refs.lock") && !there("refs/remotes/origin/main.lock"));
        assert!(there("config.lock"), "was there before");
        assert!(there("index.lock") && there("refs/heads/main.lock"), "not a fetch's or push's");
    }

    #[test]
    fn locks_left_as_the_app_closed_are_removed_by_the_next_backup() {
        let tmp = tempfile::tempdir().unwrap();
        let g = tmp.path().join(".git");
        std::fs::create_dir_all(g.join("refs/remotes/origin")).unwrap();
        for f in ["packed-refs.lock", "refs/remotes/origin/main.lock", "FETCH_HEAD.lock"] {
            std::fs::write(g.join(f), "").unwrap();
        }
        // Closing while another Git runs: nothing can be waited for, so nothing goes yet.
        clear_locks_if(&g, &[], Duration::ZERO, || true);
        let there = |f: &str| g.join(f).exists();
        assert!(there("packed-refs.lock") && there("refs/remotes/origin/main.lock") && there("FETCH_HEAD.lock"));
        assert!(there(LEFT_LOCKS));

        // Since then another Git took one of the names anew: that one is its own.
        std::fs::remove_file(g.join("FETCH_HEAD.lock")).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        std::fs::write(g.join("FETCH_HEAD.lock"), "x").unwrap();
        // A line that points outside `.git` is never followed.
        std::fs::write(tmp.path().join("outside.lock"), "").unwrap();
        let mut list = std::fs::read_to_string(g.join(LEFT_LOCKS)).unwrap();
        let (m, c, len) = lock_id(&tmp.path().join("outside.lock")).unwrap();
        list.push_str(&format!("{m}\t{c}\t{len}\t../outside.lock\n"));
        std::fs::write(g.join(LEFT_LOCKS), list).unwrap();

        // Another Git runs: it could be the one holding them, so they wait.
        clear_left_locks_if(tmp.path(), || false);
        assert!(there("packed-refs.lock") && there("refs/remotes/origin/main.lock"));
        assert!(there(LEFT_LOCKS), "still written down");

        clear_left_locks_if(tmp.path(), || true);
        assert!(!there("packed-refs.lock") && !there("refs/remotes/origin/main.lock"));
        assert!(there("FETCH_HEAD.lock"), "made after the app closed");
        assert!(tmp.path().join("outside.lock").exists());
        assert!(!there(LEFT_LOCKS));
        // Nothing written down: nothing happens, and nobody is asked.
        clear_left_locks_if(tmp.path(), || panic!("not needed"));
    }
}
