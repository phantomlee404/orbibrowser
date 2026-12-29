use super::*;
use std::io::{PipeReader, PipeWriter};
use tokio::process::{Child, Command};

// An Intel build on a native Mac must keep the normal launch deadline.
// Missing or malformed sysctl results also use that deadline.
#[cfg(all(target_os = "macos", target_arch = "x86_64"))]
pub fn translated() -> bool {
    let mut value: libc::c_int = 0;
    let mut len = std::mem::size_of_val(&value);
    // SAFETY: the name is NUL-terminated, value is writable for len bytes,
    // and the null new-value pointer makes this a read-only query.
    let rc = unsafe {
        libc::sysctlbyname(
            c"sysctl.proc_translated".as_ptr(),
            std::ptr::addr_of_mut!(value).cast(),
            &mut len,
            std::ptr::null_mut(),
            0,
        )
    };
    rc == 0 && len == std::mem::size_of_val(&value) && value == 1
}

#[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
pub fn translated() -> bool {
    false
}

pub struct Life {
    pub writer: PipeWriter,
    pub output: PipeReader,
}
// Protect the short descriptor-inheritance window, not browser readiness.
// Concurrent fork/exec on macOS can leave a sibling holding the exec
// notification pipe. Windows handle inheritance is also process-wide.
pub fn spawn_guard() -> Result<std::sync::MutexGuard<'static, ()>> {
    static SPAWN: std::sync::Mutex<()> = std::sync::Mutex::new(());
    SPAWN.lock().map_err(err)
}
pub fn spawn(mut cmd: Command, detached: bool) -> Result<(Child, Option<Life>)> {
    let _guard = spawn_guard()?;
    use std::process::Stdio;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    cmd.arg("--do-not-de-elevate");
    if detached {
        #[cfg(unix)]
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        #[cfg(windows)]
        cmd.creation_flags(0x00000008 | 0x00000200);
        return Ok((
            cmd.arg("about:blank")
                .spawn()
                .map_err(|_| "BROWSER_LAUNCH_FAILED")?,
            None,
        ));
    }
    let (r, writer) = std::io::pipe().map_err(err)?;
    let (output, w) = std::io::pipe().map_err(err)?;
    let life = Life { writer, output };
    #[cfg(unix)]
    {
        use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
        // Duplicate above Chromium's two fixed descriptors so the first dup2
        // cannot clobber the second source. Never change fds in the parent.
        let dup = |fd| {
            let raw = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 5) };
            if raw < 0 {
                return Err("PIPE_FAILED");
            }
            Ok(unsafe { OwnedFd::from_raw_fd(raw) })
        };
        let a = dup(r.as_raw_fd())?;
        let b = dup(w.as_raw_fd())?;
        unsafe {
            cmd.pre_exec(move || {
                if libc::dup2(a.as_raw_fd(), 3) < 0 || libc::dup2(b.as_raw_fd(), 4) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        // Only the kernel pipe endpoints may be inherited in this
        // window. Chrome expects the numeric values of its inherited handles.
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
        for h in [r.as_raw_handle(), w.as_raw_handle()] {
            if unsafe { SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
                return Err("PIPE_FAILED".into());
            }
        }
        cmd.arg(format!(
            "--remote-debugging-io-pipes={},{}",
            r.as_raw_handle() as usize,
            w.as_raw_handle() as usize
        ));
    }
    let child = cmd
        .arg("about:blank")
        .spawn()
        .map_err(|_| "BROWSER_LAUNCH_FAILED")?;
    Ok((child, Some(life)))
}

#[cfg(unix)]
pub type Peer = tokio::net::UnixStream;
#[cfg(unix)]
pub struct Listener(tokio::net::UnixListener, PathBuf);
#[cfg(unix)]
impl Listener {
    pub fn service(dir: &Path) -> Result<Self> {
        let path = dir.join("core.sock");
        if let Ok(meta) = path.symlink_metadata() {
            use std::os::unix::fs::FileTypeExt;
            if !meta.file_type().is_socket() {
                return Err("INVALID_ENDPOINT".into());
            }
            fs::remove_file(&path).map_err(err)?;
        }
        Self::bind(path)
    }
    pub fn kernel(id: &str) -> Result<Self> {
        Self::bind(PathBuf::from(format!("/tmp/orbi-{id}")))
    }
    fn bind(path: PathBuf) -> Result<Self> {
        use std::os::unix::fs::PermissionsExt;
        let l = tokio::net::UnixListener::bind(&path).map_err(err)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).map_err(err)?;
        Ok(Self(l, path))
    }
    pub async fn accept(&mut self) -> Result<Peer> {
        loop {
            let s = match self.0.accept().await {
                Ok((stream, _)) => stream,
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::ConnectionAborted
                            | std::io::ErrorKind::Interrupted
                            | std::io::ErrorKind::ConnectionReset
                    ) =>
                {
                    continue
                }
                Err(_) => return Err("CORE_IO".into()),
            };
            // A client may disappear before getpeereid. Reject just that
            // connection, not the listener and every other live browser.
            if let Ok(cred) = s.peer_cred() {
                if cred.uid() == unsafe { libc::geteuid() } {
                    return Ok(s);
                }
            }
        }
    }
}
#[cfg(unix)]
impl Drop for Listener {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.1);
    }
}

#[cfg(windows)]
pub type Peer = tokio::net::windows::named_pipe::NamedPipeServer;
#[cfg(windows)]
pub struct Listener(Peer, String, Option<PathBuf>);
#[cfg(windows)]
impl Listener {
    fn pipe(name: &str, first: bool) -> Result<Peer> {
        use tokio::net::windows::named_pipe::ServerOptions;
        use windows_sys::Win32::{
            Foundation::LocalFree,
            Security::{
                Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW,
                SECURITY_ATTRIBUTES,
            },
        };
        let sddl: Vec<u16> = "D:P(A;;GA;;;OW)\0".encode_utf16().collect();
        let mut sd = std::ptr::null_mut();
        // Owner rights only, and no connections from other machines.
        unsafe {
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut sd,
                std::ptr::null_mut(),
            ) == 0
            {
                return Err("PIPE_FAILED".into());
            }
            let mut attr = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: sd,
                bInheritHandle: 0,
            };
            let p = ServerOptions::new()
                .first_pipe_instance(first)
                .reject_remote_clients(true)
                .create_with_security_attributes_raw(
                    name,
                    (&mut attr as *mut SECURITY_ATTRIBUTES).cast(),
                );
            LocalFree(sd);
            p.map_err(err)
        }
    }
    pub fn service(dir: &Path) -> Result<Self> {
        let id = nonce();
        let name = format!(r"\\.\pipe\orbi-core-{id}");
        let pipe = Self::pipe(&name, true)?;
        let file = dir.join("pipe");
        let temp = dir.join(format!("pipe-{id}"));
        fs::write(&temp, id).map_err(err)?;
        fs::rename(temp, &file).map_err(err)?;
        Ok(Self(pipe, name, Some(file)))
    }
    pub fn kernel(id: &str) -> Result<Self> {
        let name = format!(r"\\.\pipe\orbi-{id}");
        Ok(Self(Self::pipe(&name, true)?, name, None))
    }
    pub async fn accept(&mut self) -> Result<Peer> {
        loop {
            let connected = self.0.connect().await;
            let next = Self::pipe(&self.1, false)?;
            let stream = std::mem::replace(&mut self.0, next);
            match connected {
                Ok(()) => return Ok(stream),
                // ERROR_BROKEN_PIPE / ERROR_NO_DATA / ERROR_PIPE_NOT_CONNECTED
                Err(e) if matches!(e.raw_os_error(), Some(109 | 232 | 233)) => continue,
                Err(_) => return Err("CORE_IO".into()),
            }
        }
    }
}
#[cfg(windows)]
impl Drop for Listener {
    fn drop(&mut self) {
        if let Some(p) = &self.2 {
            let _ = fs::remove_file(p);
        }
    }
}
