//! Background checks only cache signed metadata. Activation is always explicit.
use super::*;
use ed25519_dalek::{Signature, VerifyingKey};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const CURRENT: &str = env!("CARGO_PKG_VERSION");
const KEY: Option<&str> = option_env!("ORBI_CORE_UPDATE_PUBLIC_KEY");
const BAD: &str = "INVALID_CORE_INDEX";
const DAY: u64 = 86400;
static WORK: AtomicBool = AtomicBool::new(false);
pub fn busy() -> bool {
    WORK.load(Ordering::Acquire)
}
struct Work;
impl Drop for Work {
    fn drop(&mut self) {
        WORK.store(false, Ordering::Release);
    }
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn mode() -> String {
    if KEY.is_none() || std::env::var_os("ORBI_CORE_PATH").is_some() {
        return "external".into();
    }
    "notify".into()
}
pub fn host() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        s => s,
    };
    let cpu = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        s => s,
    };
    format!("{os}-{cpu}")
}
fn name() -> String {
    format!("orbi-core-{}{}", host(), std::env::consts::EXE_SUFFIX)
}
pub fn compatible(hello: &Value) -> bool {
    let Ok(v) = version(CURRENT) else {
        return false;
    };
    if let Some(min) = hello.get("minimum") {
        if !min
            .as_str()
            .and_then(|s| version(s).ok())
            .is_some_and(|m| v >= m)
        {
            return false;
        }
    }
    hello["exact"].is_null() || hello["exact"] == CURRENT
}
fn version(s: &str) -> Result<Version> {
    let v = Version::parse(s).map_err(|_| BAD)?;
    if !v.pre.is_empty() || !v.build.is_empty() {
        return Err(BAD.into());
    }
    Ok(v)
}
#[derive(Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
struct Envelope {
    payload: String,
    signature: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {
    version: u32,
    sequence: u64,
    expires: u64,
    channel: String,
    protocol: u32,
    resources: u32,
    latest: String,
    releases: HashMap<String, HashMap<String, Asset>>,
    revoked: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Asset {
    bytes: u64,
    sha256: String,
}
impl Envelope {
    fn verify(&self, key: &str) -> Result<Index> {
        let pk: [u8; 32] = hex::decode(key)
            .map_err(|_| BAD)?
            .try_into()
            .map_err(|_| BAD)?;
        let sig = Signature::from_slice(&hex::decode(&self.signature).map_err(|_| BAD)?)
            .map_err(|_| BAD)?;
        VerifyingKey::from_bytes(&pk)
            .map_err(|_| BAD)?
            .verify_strict(self.payload.as_bytes(), &sig)
            .map_err(|_| BAD)?;
        let idx: Index = serde_json::from_str(&self.payload).map_err(|_| BAD)?;
        if idx.version != 1
            || idx.sequence == 0
            || idx.channel != "stable"
            || idx.protocol != 1
            || idx.resources != 1
        {
            return Err(BAD.into());
        }
        idx.asset(&idx.latest)?;
        Ok(idx)
    }
}
impl Index {
    fn asset(&self, v: &str) -> Result<&Asset> {
        version(v)?;
        if self.revoked.iter().any(|s| s == v) {
            return Err("CORE_REVOKED".into());
        }
        self.releases
            .get(v)
            .and_then(|m| m.get(&host()))
            .filter(|a| valid_hash(&a.sha256) && (1..=128 << 20).contains(&a.bytes))
            .ok_or(BAD.into())
    }
    fn accept(&self, old: Option<&Self>, clock: u64) -> Result<()> {
        if self.expires <= clock {
            return Err("CORE_INDEX_EXPIRED".into());
        }
        if let Some(old) = old {
            if self.sequence < old.sequence || old.revoked.iter().any(|v| !self.revoked.contains(v))
            {
                return Err("CORE_INDEX_ROLLBACK".into());
            }
            for (v, targets) in &old.releases {
                if self.revoked.contains(v) {
                    continue;
                }
                if let Some(prev) = targets.get(&host()) {
                    let a = self.asset(v)?;
                    if a.sha256 != prev.sha256 || a.bytes != prev.bytes {
                        return Err(BAD.into());
                    }
                }
            }
        }
        Ok(())
    }
}
#[derive(Default, Serialize, Deserialize)]
struct State {
    index: Option<Envelope>,
    active: Option<String>,
    previous: Option<String>,
    pending: Option<String>,
    trial: Option<String>,
    next: u64,
    failures: u32,
}
impl State {
    fn read(dir: &Path) -> Result<Self> {
        let f = dir.join("update.json");
        if !f.try_exists().map_err(err)? {
            return Ok(Self::default());
        }
        if !safe_file(&f) || f.metadata().map_err(err)?.len() > 4 << 20 {
            return Err(BAD.into());
        }
        serde_json::from_slice(&fs::read(f).map_err(err)?).map_err(err)
    }
    fn save(&self, dir: &Path) -> Result<()> {
        let temp = Stage::new(dir)?;
        let path = temp.0.join("state");
        let mut f = fs::File::create(&path).map_err(err)?;
        f.write_all(&serde_json::to_vec(self).map_err(err)?)
            .and_then(|_| f.sync_all())
            .map_err(err)?;
        drop(f);
        fs::rename(path, dir.join("update.json")).map_err(err)
    }
    fn verified(&self) -> Result<Option<Index>> {
        self.index
            .as_ref()
            .map(|i| i.verify(KEY.ok_or("CORE_UPDATE_DISABLED")?))
            .transpose()
    }
    fn due(&self, t: u64) -> bool {
        self.next <= t || self.next > t + DAY
    }
}
fn path(dir: &Path, v: &str, a: &Asset) -> PathBuf {
    dir.join("staged").join(format!(
        "{}-{}{}",
        v,
        a.sha256,
        std::env::consts::EXE_SUFFIX
    ))
}
fn valid(f: &Path, a: &Asset) -> bool {
    f.metadata().is_ok_and(|m| m.len() == a.bytes) && digest(f).is_ok_and(|d| d == a.sha256)
}
fn fetch_file(dir: &Path, key: &str, limit: u64) -> Result<PathBuf> {
    let (tx, _rx) = watch::channel(Update::Progress("checking", 0, 0));
    let dest = dir.join("download");
    let origin = option_env!("ORBI_CORE_TEST_ORIGIN")
        .filter(|s| cfg!(debug_assertions) && s.starts_with("http://127.0.0.1:"))
        .unwrap_or("https://download.orbibrowser.com");
    fetch(&format!("{origin}/core/{key}"), &dest, limit, 90, &tx, None)?;
    Ok(dest)
}
fn install(dir: &Path, v: &str, a: &Asset) -> Result<()> {
    let file = path(dir, v, a);
    if !valid(&file, a) {
        let parent = file.parent().unwrap();
        profile::private(parent, true)?;
        let stage = Stage::new(parent)?;
        let tmp = fetch_file(&stage.0, &format!("{v}/{}", name()), a.bytes)?;
        if !valid(&tmp, a) {
            return Err("CORE_INTEGRITY_FAILED".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp, fs::Permissions::from_mode(0o700)).map_err(err)?;
        }
        fs::rename(tmp, &file).map_err(err)?;
    }
    let mut child = {
        let _guard = platform::spawn_guard()?;
        Command::new(file)
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(err)?
    };
    let start = std::time::Instant::now();
    while child.try_wait().map_err(err)?.is_none() {
        if start.elapsed() > Duration::from_secs(5) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("CORE_PROBE_TIMEOUT".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let out = child.wait_with_output().map_err(err)?;
    if !out.status.success() || String::from_utf8_lossy(&out.stdout).trim() != format!("Orbi {v}") {
        return Err("INCOMPATIBLE_CORE".into());
    }
    Ok(())
}
pub fn status(dir: &Path) -> Value {
    let s = State::read(dir).unwrap_or_default();
    let latest = s
        .verified()
        .ok()
        .flatten()
        .filter(|idx| idx.expires > now() && version(&idx.latest).ok() > version(CURRENT).ok())
        .map(|idx| idx.latest);
    json!({"mode":mode(),"latest":latest,"previous":s.previous,"nextCheck":s.next,"failures":s.failures})
}
fn check(dir: &Path, action: &str, requested: Option<&str>) -> Result<Value> {
    let mut s = State::read(dir)?;
    if action == "auto" && !s.due(now()) {
        return Ok(Value::Null);
    }
    let old = s.verified()?;
    let result = (|| {
        let stage = Stage::new(dir)?;
        let data = fs::read(fetch_file(&stage.0, "releases.json", 2 << 20)?).map_err(err)?;
        let signed: Envelope = serde_json::from_slice(&data).map_err(|_| BAD)?;
        let idx = signed.verify(KEY.ok_or(BAD)?)?;
        idx.accept(old.as_ref(), now())?;
        if old.as_ref().is_some_and(|i| i.sequence == idx.sequence)
            && s.index
                .as_ref()
                .is_some_and(|i| i.payload != signed.payload)
        {
            return Err("CORE_INDEX_ROLLBACK".into());
        }
        s.index = Some(signed);
        if s.pending.as_ref().is_some_and(|v| idx.asset(v).is_err()) {
            s.pending = None
        }
        let v = match action {
            "rollback" => s.previous.as_deref().ok_or("NO_PREVIOUS_CORE")?,
            "install" => requested.ok_or(BAD)?,
            _ => &idx.latest,
        };
        let asset = idx.asset(v)?;
        let change = v != CURRENT
            && (matches!(action, "install" | "rollback")
                || version(v)? > version(CURRENT)?
                || idx.revoked.iter().any(|x| x == CURRENT));
        if matches!(action, "rollback" | "update") && change {
            install(dir, v, asset)?;
        }
        Ok(json!({"current":CURRENT,"target":v,"change":change,"sequence":idx.sequence}))
    })();
    {
        s.next = now() + DAY;
        s.failures = if result.is_ok() {
            0
        } else {
            s.failures.saturating_add(1)
        };
    }
    s.save(dir)?;
    result
}
pub async fn request(dir: PathBuf, action: String, target: Option<String>) -> Result<Value> {
    if !matches!(mode().as_str(), "notify")
        || !matches!(
            action.as_str(),
            "check-update" | "auto" | "update" | "rollback"
        )
    {
        return Err("CORE_UPDATE_DISABLED".into());
    }
    if WORK.swap(true, Ordering::AcqRel) {
        return Err("CORE_UPDATE_BUSY".into());
    }
    tokio::task::spawn_blocking(move || {
        let _job = Work;
        check(&dir, &action, target.as_deref())
    })
    .await
    .map_err(err)?
}
pub fn tick(dir: &Path) {
    if mode() == "notify" && !busy() && State::read(dir).is_ok_and(|s| s.due(now())) {
        tokio::spawn(request(dir.to_owned(), "auto".into(), None));
    }
}
pub fn activate(dir: &Path, v: &str, seq: u64) -> Result<()> {
    if WORK.swap(true, Ordering::AcqRel) {
        return Err("CORE_UPDATE_BUSY".into());
    }
    let _job = Work;
    let mut s = State::read(dir)?;
    let idx = s.verified()?.ok_or(BAD)?;
    if seq != idx.sequence
        || idx.expires <= now()
        || !valid(&path(dir, v, idx.asset(v)?), idx.asset(v)?)
    {
        return Err("REVIEW_AGAIN".into());
    }
    let target = cli::installed()?;
    if target.canonicalize().map_err(err)?
        != std::env::current_exe()
            .map_err(err)?
            .canonicalize()
            .map_err(err)?
    {
        return Err("NOT_MANAGED_INSTALL".into());
    }
    let parent = target.parent().unwrap();
    profile::private(parent, false)?;
    let _guard = guard(&parent.join(".guard"))?;
    let stage = Stage::new(parent)?;
    let old = stage.0.join("old");
    let previous = parent.join(format!("orbi.previous{}", std::env::consts::EXE_SUFFIX));
    let next = stage.0.join(target.file_name().unwrap());
    let candidate = path(dir, v, idx.asset(v)?);
    fs::copy(&candidate, &next).map_err(err)?;
    if !valid(&next, idx.asset(v)?) {
        return Err(BAD.into());
    }
    #[cfg(unix)]
    fs::copy(&target, &old).map_err(err)?;
    #[cfg(windows)]
    fs::rename(&target, &old).map_err(err)?;
    if let Err(e) = fs::rename(&next, &target) {
        #[cfg(windows)]
        fs::rename(&old, &target).map_err(err)?;
        return Err(err(e));
    }
    let receipt = parent.join("orbi.sha256");
    let commit = (|| {
        if !valid(&target, idx.asset(v)?) {
            return Err(BAD.to_string());
        }
        let marker = stage.0.join("receipt");
        fs::write(&marker, &idx.asset(v)?.sha256).map_err(err)?;
        fs::rename(&marker, &receipt).map_err(err)?;
        s.previous = Some(CURRENT.into());
        s.active = Some(v.into());
        s.pending = None;
        s.trial = None;
        s.save(dir)
    })();
    if commit.is_err() {
        fs::rename(&old, &target).map_err(err)?;
        let marker = stage.0.join("restore");
        fs::write(&marker, digest(&target)?).map_err(err)?;
        fs::rename(marker, receipt).map_err(err)?;
    } else {
        let _ = fs::rename(&old, &previous);
        let _ = fs::remove_file(candidate);
    }
    commit
}
pub fn ready(dir: &Path) -> Result<()> {
    if mode() == "external" {
        return Ok(());
    }
    let s = State::read(dir)?;
    if s.verified()?
        .is_some_and(|i| i.revoked.iter().any(|v| v == CURRENT))
    {
        return Err("CORE_REVOKED".into());
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    #[test]
    fn signature_expiry_and_sequence() {
        let key = SigningKey::from_bytes(&[7; 32]);
        let pk = hex::encode(key.verifying_key().to_bytes());
        let payload=json!({"version":1,"sequence":3,"protocol":1,"resources":1,"channel":"stable","expires":500,"latest":"1.2.3","revoked":[],"releases":{"1.2.3":{(host()):{"bytes":400,"sha256":"a".repeat(64)}}}}).to_string();
        let mut env = Envelope {
            signature: hex::encode(key.sign(payload.as_bytes()).to_bytes()),
            payload,
        };
        let mut idx = env.verify(&pk).unwrap();
        assert!(idx.accept(None, 499).is_ok());
        assert!(idx.accept(None, 500).is_err());
        idx.sequence = 2;
        assert!(idx.accept(Some(&env.verify(&pk).unwrap()), 490).is_err());
        env.payload.push(' ');
        assert!(env.verify(&pk).is_err());
        assert!(version("../test").is_err());
    }
}
