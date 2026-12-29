use super::*;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use unicode_normalization::UnicodeNormalization;

pub fn private(path: &Path, create: bool) -> Result<()> {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return Err("INVALID_PROFILE_ROOT".into());
    }
    if create {
        fs::create_dir_all(path).map_err(err)?
    }
    let m = path
        .symlink_metadata()
        .map_err(|_| "INVALID_PROFILE_DIRECTORY")?;
    if !m.is_dir() {
        return Err("INVALID_PROFILE_DIRECTORY".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if m.uid() != unsafe { libc::geteuid() } || m.mode() & 0o077 != 0 {
            return Err("INVALID_PROFILE_DIRECTORY".into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return Err("INVALID_PROFILE_DIRECTORY".into());
        }
    }
    Ok(())
}
pub fn persistent(p: &Value, create: bool) -> Result<PathBuf> {
    let name: String = p["profile"]
        .as_str()
        .ok_or("INVALID_PROFILE_NAME")?
        .nfc()
        .collect();
    if name.is_empty()
        || name.len() > 128
        || name.trim() != name
        || name == "."
        || name == ".."
        || name
            .chars()
            .any(|c| c.is_ascii_control() || c == '/' || c == '\\')
    {
        return Err("INVALID_PROFILE_NAME".into());
    }
    let base = Path::new(p["root"].as_str().ok_or("INVALID_PROFILE_ROOT")?);
    private(base, create)?;
    let dir = base.join(hex::encode(Sha256::digest(name.as_bytes())));
    private(&dir, create)?;
    Ok(dir)
}
pub fn small(path: &Path, limit: u64) -> Result<String> {
    let info = path.symlink_metadata().map_err(err)?;
    if !info.is_file() || info.len() > limit {
        return Err("INVALID_CDP_SESSION".into());
    }
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let mut v = String::new();
    opts.open(path)
        .map_err(err)?
        .take(limit + 1)
        .read_to_string(&mut v)
        .map_err(err)?;
    if v.len() as u64 > limit {
        return Err("INVALID_CDP_SESSION".into());
    }
    Ok(v)
}

#[cfg(unix)]
fn identity(path: &Path) -> Result<String> {
    use std::os::unix::fs::MetadataExt;
    let m = path.symlink_metadata().map_err(err)?;
    if m.is_symlink() {
        return Err("PROFILE_CHANGED".into());
    }
    Ok(format!("{}:{}", m.dev(), m.ino()))
}
#[cfg(windows)]
fn identity(path: &Path) -> Result<String> {
    use std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use windows_sys::Win32::Storage::FileSystem::*;
    if path.symlink_metadata().map_err(err)?.file_attributes() & 0x400 != 0 {
        return Err("PROFILE_CHANGED".into());
    }
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(err)?;
    let mut i = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut i) } == 0
        || i.dwFileAttributes & 0x400 != 0
    {
        return Err("PROFILE_CHANGED".into());
    }
    Ok(format!(
        "{}:{}:{}",
        i.dwVolumeSerialNumber, i.nFileIndexHigh, i.nFileIndexLow
    ))
}
fn marker(dir: &Path) -> Result<String> {
    let path = dir.join(".orbi-ephemeral");
    let meta = path.symlink_metadata().map_err(err)?;
    if !meta.is_file() || meta.len() != 0 {
        return Err("PROFILE_CHANGED".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err("PROFILE_CHANGED".into());
        }
    }
    identity(&path)
}
#[cfg(unix)]
fn gone(pid: u32) -> bool {
    pid > 1
        && pid <= i32::MAX as u32
        && unsafe { libc::kill(pid as i32, 0) } == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}
#[cfg(windows)]
fn gone(pid: u32) -> bool {
    use windows_sys::Win32::{Foundation::*, System::Threading::*};
    unsafe {
        let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if h.is_null() {
            return GetLastError() == ERROR_INVALID_PARAMETER;
        }
        let ended = WaitForSingleObject(h, 0) == WAIT_OBJECT_0;
        CloseHandle(h);
        ended
    }
}

// Journal entries refer only to generated siblings, never to a path from
// disk. A marker is required for recursive deletion, including on recovery.
#[derive(serde::Serialize, serde::Deserialize)]
struct Owner {
    dir: String,
    pid: Option<u32>,
    marker: Option<String>,
}
pub struct Temp {
    pub dir: PathBuf,
    record: PathBuf,
    owner: Owner,
}
impl Temp {
    pub fn create(root: &Path) -> Result<Self> {
        let id = nonce();
        let dir = root.join(format!("tmp-{id}"));
        fs::create_dir(&dir).map_err(err)?;
        let record = root.join(format!("owner-{id}"));
        let own = Self {
            owner: Owner {
                dir: identity(&dir)?,
                pid: None,
                marker: None,
            },
            dir,
            record,
        };
        if let Err(e) = own.save() {
            let _ = fs::remove_dir(&own.dir);
            return Err(e);
        }
        Ok(own)
    }
    fn save(&self) -> Result<()> {
        let file = self.record.with_extension(nonce());
        let mut f = fs::File::create_new(&file).map_err(err)?;
        f.write_all(&serde_json::to_vec(&self.owner).map_err(err)?)
            .map_err(err)?;
        f.sync_all().map_err(err)?;
        fs::rename(file, &self.record).map_err(err)
    }
    pub fn started(&mut self, pid: u32) -> Result<()> {
        self.owner.pid = Some(pid);
        self.save()
    }
    pub fn published(&mut self) -> Result<()> {
        self.owner.marker = Some(marker(&self.dir)?);
        self.save()
    }
    fn check(&self, path: &Path) -> Result<()> {
        if identity(path)? != self.owner.dir {
            return Err("PROFILE_CHANGED".into());
        }
        if let Some(expected) = &self.owner.marker {
            if &marker(path)? != expected {
                return Err("PROFILE_CHANGED".into());
            }
        }
        Ok(())
    }
    pub fn cleanup(self) -> Result<()> {
        for _ in 0..6 {
            match self.remove() {
                Err(e) if e == "CORE_IO" => std::thread::sleep(Duration::from_millis(150)),
                result => return result,
            }
        }
        self.remove()
    }
    fn remove(&self) -> Result<()> {
        let tomb = self.dir.with_extension("removing");
        let path = if tomb.try_exists().map_err(err)? {
            &tomb
        } else {
            &self.dir
        };
        self.check(path)?;
        if self.owner.marker.is_none() {
            fs::remove_dir(path).map_err(err)?;
        } else {
            if path != &tomb {
                fs::rename(path, &tomb).map_err(err)?
            }
            self.check(&tomb)?;
            fs::remove_dir_all(&tomb).map_err(err)?;
        }
        fs::remove_file(&self.record).map_err(err)
    }
}
pub fn recover(root: &Path) -> Vec<Temp> {
    let mut pending = Vec::new();
    let Ok(entries) = root.read_dir() else {
        return pending;
    };
    for e in entries.flatten() {
        let record = e.path();
        let Some(id) = record
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(|s| s.strip_prefix("owner-"))
        else {
            continue;
        };
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let Ok(data) = small(&record, 512) else {
            continue;
        };
        let Ok(owner) = serde_json::from_str::<Owner>(&data) else {
            continue;
        };
        let dir = root.join(format!("tmp-{id}"));
        let t = Temp { dir, record, owner };
        if t.owner.pid.is_some_and(|pid| !gone(pid)) {
            pending.push(t);
        } else {
            t.recover_dead();
        }
    }
    pending
}
impl Temp {
    pub fn try_recover(&mut self) -> bool {
        if self.owner.pid.is_some_and(|pid| !gone(pid)) {
            return false;
        }
        self.recover_dead();
        true
    }
    fn recover_dead(&self) {
        // A crash can occur after publication but before marker journaling.
        // Require a recorded child and the original directory in this window.
        if self.owner.pid.is_some() && self.owner.marker.is_none() && self.check(&self.dir).is_ok()
        {
            if let Ok(m) = marker(&self.dir) {
                let recovered = Temp {
                    dir: self.dir.clone(),
                    record: self.record.clone(),
                    owner: Owner {
                        dir: self.owner.dir.clone(),
                        pid: self.owner.pid,
                        marker: Some(m),
                    },
                };
                if recovered.save().is_ok() {
                    let _ = recovered.cleanup();
                }
                return;
            }
        }
        let _ = self.remove();
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_after_publication_before_marker_journal() {
        let root = std::env::temp_dir().join(nonce());
        fs::create_dir(&root).unwrap();
        let mut t = Temp::create(&root).unwrap();
        // Use a child that has actually exited, never a guessed PID.
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--list"])
            .stdout(std::process::Stdio::null())
            .spawn()
            .unwrap();
        t.started(child.id()).unwrap();
        child.wait().unwrap();
        fs::write(t.dir.join(".orbi-ephemeral"), "").unwrap();
        let unknown = root.join(format!("tmp-{}", nonce()));
        fs::create_dir(&unknown).unwrap();
        recover(&root);
        assert!(!t.dir.exists() && !t.record.exists());
        assert!(unknown.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn never_delete_unmarked_contents_or_replacements() {
        let root = std::env::temp_dir().join(nonce());
        fs::create_dir(&root).unwrap();
        let t = Temp::create(&root).unwrap();
        let dir = t.dir.clone();
        fs::write(dir.join("user-data"), "preserve").unwrap();
        recover(&root);
        assert!(dir.join("user-data").exists());
        fs::rename(&dir, root.join("original")).unwrap();
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join(".orbi-ephemeral"), "").unwrap();
        assert_eq!(t.cleanup().unwrap_err(), "PROFILE_CHANGED");
        assert!(dir.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recovery_respects_live_process_and_marker() {
        let root = std::env::temp_dir().join(nonce());
        fs::create_dir(&root).unwrap();
        let mut t = Temp::create(&root).unwrap();
        t.started(std::process::id()).unwrap();
        let m = t.dir.join(".orbi-ephemeral");
        fs::write(&m, "").unwrap();
        t.published().unwrap();
        recover(&root);
        assert!(m.exists());
        fs::rename(&m, t.dir.join("old")).unwrap();
        fs::write(&m, "").unwrap();
        assert!(t.cleanup().is_err());
        assert!(m.exists());
        fs::remove_dir_all(root).unwrap();
    }
}
