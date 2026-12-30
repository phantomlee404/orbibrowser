//! Blocking file operations run outside the IPC and process reactors.
use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{Read, Write},
    process::{Command, Stdio},
    sync::Mutex,
};
use tokio::sync::watch;
mod fonts;
mod geo;
pub fn tick() {
    geo::tick()
}
mod kernel;
pub mod update;

#[derive(Clone)]
enum Update {
    Progress(&'static str, u64, u64),
    Done(Result<Value>),
}
type Flight = watch::Sender<Update>;
fn report(tx: &Flight, stage: &'static str) {
    tx.send_replace(Update::Progress(stage, 0, 0));
}
static JOBS: std::sync::LazyLock<Mutex<HashMap<[u8; 32], Flight>>> =
    std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));

static WARMING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
pub fn busy() -> bool {
    update::busy()
        || geo::busy()
        || WARMING.load(std::sync::atomic::Ordering::Acquire)
        || !JOBS.lock().unwrap().is_empty()
}

// One best-effort warmup per service, not a helper process per browser.
fn prefetch(p: &Value) {
    use std::sync::atomic::Ordering;
    if p["prefetch"] != true || WARMING.swap(true, Ordering::AcqRel) {
        return;
    }
    let mut params = p.clone();
    tokio::spawn(async move {
        let _ = tokio::task::spawn_blocking(move || {
            let active = params["platform"].clone();
            let (quiet, _receiver) = watch::channel(Update::Progress("checking", 0, 0));
            for (platform, folder) in [
                ("windows", "windows"),
                ("macos", "mac"),
                ("android", "android"),
            ] {
                if active == platform
                    || Path::new(params["root"].as_str().unwrap())
                        .join(folder)
                        .join("catalog")
                        .exists()
                {
                    continue;
                }
                params["platform"] = json!(platform);
                let _ = fonts::sync(&params, &quiet);
            }
        })
        .await;
        WARMING.store(false, Ordering::Release);
    });
}

pub async fn request(
    method: &str,
    args: &Value,
    peer: &mut gateway::Client,
    id: u64,
) -> Result<Value> {
    let key = Sha256::digest(serde_json::to_vec(&(method, args)).map_err(err)?).into();
    let (mut receiver, shared) = {
        let mut jobs = JOBS.lock().map_err(err)?;
        if let Some(job) = jobs.get(&key) {
            (job.subscribe(), true)
        } else {
            if jobs.len() >= 32 {
                return Err("RESOURCE_BUSY".into());
            }
            let (send, recv) = watch::channel(Update::Progress("checking", 0, 0));
            jobs.insert(key, send.clone());
            let args = args.clone();
            let op = method.to_string();
            tokio::spawn(async move {
                let result = tokio::task::spawn_blocking(move || match op.as_str() {
                    "runtime.fonts" => fonts::sync(&args, &send),
                    "runtime.kernel" => kernel::install(&args, &send),
                    "runtime.geoip" => geo::lookup(&args, &send),
                    _ => Err("UNKNOWN_METHOD".into()),
                })
                .await
                .unwrap_or_else(|_| Err("RESOURCE_FAILED".into()));
                if let Some(sender) = JOBS.lock().unwrap().remove(&key) {
                    let _ = sender.send(Update::Done(result));
                }
            });
            (recv, false)
        }
    };
    let resource = method.trim_start_matches("runtime.");
    let start = std::time::Instant::now();
    let mut last = None;
    loop {
        let current = receiver.borrow_and_update().clone();
        let (stage, received, total) = match &current {
            Update::Progress(s, n, t) => (*s, *n, *t),
            Update::Done(Ok(_)) => ("ready", 0, 0),
            Update::Done(Err(_)) => ("failed", 0, 0),
        };
        // Keep fast cache hits silent; send a heartbeat even on a stalled transfer.
        let now = start.elapsed();
        let visible =
            shared || now.as_secs() >= 1 || matches!(stage, "download" | "failed" | "extract");
        let changed =
            last.is_some_and(|(prev, then)| prev != stage || now - then >= Duration::from_secs(2));
        if (last.is_none() && visible) || changed {
            write(
                peer,
                json!({"id":id, "event":"progress", "resource":resource, "stage":stage,
                "shared":shared, "received":received, "total":total, "elapsed":now.as_secs()}),
            )
            .await?;
            last = Some((stage, now));
        }
        if let Update::Done(result) = current {
            if method == "runtime.fonts" && result.is_ok() && !shared {
                prefetch(args);
            }
            return result;
        }
        // Heartbeats reset socket inactivity timers. Bound the whole RPC separately.
        let remaining = Duration::from_secs(1200).saturating_sub(start.elapsed());
        if remaining.is_zero() {
            return Err("RESOURCE_TIMEOUT".into());
        }
        if let Ok(change) = timeout(remaining.min(Duration::from_secs(2)), receiver.changed()).await
        {
            change.map_err(err)?;
        }
    }
}

fn safe_file(p: &Path) -> bool {
    p.symlink_metadata()
        .is_ok_and(|m| m.is_file() && !reparse(&m))
}
fn reparse(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.file_attributes() & 0x400 != 0
    }
    #[cfg(unix)]
    {
        m.is_symlink()
    }
}
fn directory(dir: &Path) -> Result<()> {
    if !dir.is_absolute()
        || dir
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return Err("INVALID_CACHE_DIRECTORY".into());
    }
    fs::create_dir_all(dir).map_err(err)?;
    let m = dir.symlink_metadata().map_err(err)?;
    if !m.is_dir() || reparse(&m) {
        return Err("INVALID_CACHE_DIRECTORY".into());
    }
    Ok(())
}
fn root(p: &Value) -> Result<PathBuf> {
    let d = PathBuf::from(p["root"].as_str().ok_or("INVALID_CACHE_DIRECTORY")?);
    directory(&d)?;
    Ok(d)
}
fn digest(file: &Path) -> Result<String> {
    if !safe_file(file) {
        return Err("INVALID_CACHE_FILE".into());
    }
    let mut input = fs::File::open(file).map_err(err)?;
    let mut hash = Sha256::new();
    std::io::copy(&mut input, &mut hash).map_err(err)?;
    Ok(hex::encode(hash.finalize()))
}
fn valid_hash(h: &str) -> bool {
    h.len() == 64
        && h.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}
fn guard(path: &Path) -> Result<fs::File> {
    if path.symlink_metadata().is_ok() && !safe_file(path) {
        return Err("INVALID_CACHE_FILE".into());
    }
    let f = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .truncate(false)
        .create(true)
        .open(path)
        .map_err(err)?;
    // Linux SDKs lock byte zero via OFD, not flock.
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        let mut lock: libc::flock = unsafe { std::mem::zeroed() };
        lock.l_type = libc::F_WRLCK as _;
        lock.l_len = 1;
        let until = std::time::Instant::now() + Duration::from_secs(930);
        while unsafe { libc::fcntl(f.as_raw_fd(), libc::F_OFD_SETLK, &lock) } < 0 {
            let code = std::io::Error::last_os_error().raw_os_error();
            if !matches!(code, Some(libc::EAGAIN | libc::EACCES | libc::EINTR))
                || std::time::Instant::now() >= until
            {
                return Err("CACHE_LOCK_FAILED".into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let start = std::time::Instant::now();
        loop {
            match f.try_lock() {
                Ok(()) => break,
                Err(fs::TryLockError::WouldBlock) if start.elapsed().as_secs() < 930 => {
                    std::thread::sleep(Duration::from_millis(100))
                }
                _ => return Err("CACHE_LOCK_FAILED".into()),
            }
        }
    }
    Ok(f)
}

struct Stage(PathBuf);
impl Stage {
    fn new(parent: &Path) -> Result<Self> {
        let tmp = parent.join(format!(".install-{}", nonce()));
        fs::create_dir(&tmp).map_err(err)?;
        Ok(Self(tmp))
    }
}
impl Drop for Stage {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn origin(url: &str) -> Result<bool> {
    if url
        .bytes()
        .any(|c| c <= 32 || matches!(c, 127 | b'\\' | b'"' | b'#'))
    {
        return Err("INVALID_DOWNLOAD_URL".into());
    }
    let (protocol, rest) = url.split_once("://").ok_or("INVALID_DOWNLOAD_URL")?;
    let host = rest.split(['/', '?']).next().unwrap_or("");
    if host.is_empty() || host.contains('@') {
        return Err("INVALID_DOWNLOAD_URL".into());
    }
    if protocol == "https" {
        return Ok(false);
    }
    if protocol == "http"
        && ["127.0.0.1", "localhost", "[::1]"].iter().any(|h| {
            host == *h
                || host
                    .strip_prefix(h)
                    .and_then(|s| s.strip_prefix(':'))
                    .and_then(|s| s.parse::<u16>().ok())
                    .is_some_and(|port| port != 0)
        })
    {
        return Ok(true);
    }
    Err("INVALID_DOWNLOAD_URL".into())
}
// Persistent partials are scoped by verified content identity (or a strong
// HTTP validator for the mutable City database). Callers hold the cache lock.
struct Download<'a> {
    url: &'a str,
    dest: &'a Path,
    limit: u64,
    tx: &'a Flight,
    transfer: Option<(u64, u64)>,
    geo: bool,
    condition: Option<&'a str>,
}

fn etag(path: &Path) -> Option<String> {
    if !safe_file(path) || path.metadata().ok()?.len() > 256 {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let value = raw.trim();
    valid_etag(value).then(|| value.to_owned())
}
fn valid_etag(value: &str) -> bool {
    value
        .strip_prefix("W/")
        .unwrap_or(value)
        .strip_prefix('"')
        .and_then(|v| v.strip_suffix('"'))
        .is_some_and(|inner| {
            !inner.is_empty() && inner.bytes().all(|b| b.is_ascii_graphic() && b != b'"')
        })
}

fn fetch(
    url: &str,
    dest: &Path,
    limit: u64,
    seconds: u64,
    tx: &Flight,
    transfer: Option<(u64, u64)>,
) -> Result<()> {
    Download {
        url,
        dest,
        limit,
        tx,
        transfer,
        geo: false,
        condition: None,
    }
    .run(seconds)
    .map(|_| ())
}

impl Download<'_> {
    // Return false on HTTP 304. Never publish a partial or append a full 200 response.
    fn run(&self, seconds: u64) -> Result<bool> {
        let dest = self.dest;
        let start = std::time::Instant::now();
        for retry in 0..3 {
            if retry > 0 {
                std::thread::sleep(Duration::from_millis(250 << retry));
            }
            let remaining = seconds.saturating_sub(start.elapsed().as_secs());
            if remaining == 0 {
                break;
            }
            let mut len = 0;
            let mut tag = None;
            if let Ok(m) = dest.symlink_metadata() {
                if !safe_file(dest) {
                    return Err("INVALID_CACHE_FILE".into());
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    if m.nlink() != 1 {
                        return Err("INVALID_CACHE_FILE".into());
                    }
                }
                if self.geo {
                    tag = etag(&dest.with_extension("etag")).filter(|v| !v.starts_with("W/"));
                }
                if self.transfer.is_some() && m.len() < self.limit && (!self.geo || tag.is_some()) {
                    len = m.len();
                }
                if len == 0 {
                    fs::remove_file(dest).map_err(err)?;
                }
            }
            let status = self.attempt(remaining, len, tag.as_deref())?;
            if status == 304 && self.condition.is_some() && len == 0 {
                return Ok(false);
            }
            let expected = if len == 0 { 200 } else { 206 };
            if status == expected
                && safe_file(dest)
                && dest.metadata().map_err(err)?.len() <= self.limit
            {
                return Ok(true);
            }
            if len > 0 && matches!(status, 200 | 412 | 416) {
                fs::remove_file(dest).map_err(err)?;
            } else if !matches!(status, 0 | 408 | 429 | 500 | 502 | 503 | 504) {
                break;
            }
        }
        Err("DOWNLOAD_FAILED".into())
    }
    // Pass URLs (including private manifest queries) exclusively via stdin.
    fn attempt(&self, seconds: u64, resume: u64, tag: Option<&str>) -> Result<u16> {
        let Self {
            url,
            dest,
            limit,
            tx,
            transfer,
            ..
        } = *self;
        // Do not start another file after every foreground waiter has left.
        if tx.is_closed() {
            return Err("RESOURCE_CANCELLED".into());
        }
        let local = origin(url)?;
        #[cfg(windows)]
        let curl = PathBuf::from(std::env::var_os("SystemRoot").ok_or("DOWNLOAD_FAILED")?)
            .join("System32/curl.exe");
        #[cfg(unix)]
        let curl = "/usr/bin/curl";
        let mut cmd = Command::new(curl);
        cmd.env_remove("ORBI_SERVER_TOKEN")
            .env_remove("ORBI_LICENSE_KEY");
        // curl only ignores the user's startup file when -q is its first argument.
        cmd.arg("-q");
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        if resume > 0 {
            cmd.args(["--continue-at", "-"]);
            if let Some(value) = tag {
                cmd.args(["--header", &format!("If-Range: {value}")]);
            }
        } else if let Some(value) = self.condition {
            cmd.args(["--header", &format!("If-None-Match: {value}")]);
        }
        if self.geo {
            let meta = dest.with_extension("etag");
            if meta.symlink_metadata().is_ok() {
                fs::remove_file(&meta).map_err(err)?;
            }
            cmd.arg("--etag-save").arg(meta);
        }
        cmd.args([
            "--silent",
            "--fail",
            "--globoff",
            "--proto",
            if local { "=http" } else { "=https" },
            "--noproxy",
            "*",
            "--connect-timeout",
            "15",
            "--max-time",
            &seconds.to_string(),
            "--max-filesize",
            &limit.to_string(),
            "--output",
        ])
        .arg(dest)
        .args(["--write-out", "%{http_code}", "--config", "-"]);
        let progress = |count| {
            if let Some((total, offset)) = transfer {
                tx.send_replace(Update::Progress("download", offset + count, total));
            }
        };
        progress(resume);
        let spawn_guard = platform::spawn_guard()?;
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(err)?;
        drop(spawn_guard);
        let sent = writeln!(child.stdin.take().unwrap(), "url = \"{url}\"");
        let mut delay = 5;
        while child.try_wait().map_err(err)?.is_none() {
            std::thread::sleep(Duration::from_millis(delay));
            delay = (delay * 2).min(250);
            let n = dest.metadata().map_or(0, |m| m.len());
            if n > limit {
                let _ = child.kill();
                let _ = child.wait();
                return Err("DOWNLOAD_FAILED".into());
            }
            progress(n);
        }
        let res = child.wait_with_output().map_err(err)?;
        let code = std::str::from_utf8(&res.stdout)
            .ok()
            .and_then(|n| n.parse::<u16>().ok())
            .unwrap_or(0);
        if sent.is_err() {
            return Err("DOWNLOAD_FAILED".into());
        }
        if res.status.code() == Some(23) {
            return Err("CACHE_WRITE_FAILED".into());
        }
        if !res.status.success() && code < 400 {
            return Ok(if res.status.code() == Some(33) {
                416
            } else {
                0
            });
        }
        Ok(code)
    }
}
