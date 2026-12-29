use super::*;
use serde::Deserialize;
use std::io;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    version: String,
    host: String,
    bytes: u64,
    url: String,
    sha256: String,
    executable: String,
    executable_sha256: String,
}
fn native_host() -> String {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        s => s,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        s => s,
    };
    format!("{platform}-{arch}")
}
fn check(bundle: &Path, item: &Item) -> Result<PathBuf> {
    let exe = bundle.join(&item.executable);
    let invalid = "INVALID_KERNEL_EXECUTABLE";
    if !bundle
        .symlink_metadata()
        .is_ok_and(|m| m.is_dir() && !reparse(&m))
        || !safe_file(&exe)
        || exe.canonicalize().map_err(|_| invalid)?
            != bundle
                .canonicalize()
                .map_err(|_| invalid)?
                .join(&item.executable)
        || digest(&exe)? != item.executable_sha256
    {
        return Err(invalid.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if exe.metadata().map_err(err)?.permissions().mode() & 0o111 == 0 {
            return Err(invalid.into());
        }
    }
    Ok(exe)
}
fn extract(archive: &Path, bundle: &Path, exe: &str) -> Result<()> {
    let invalid = "INVALID_KERNEL_ARCHIVE";
    let mut zip =
        zip::ZipArchive::new(fs::File::open(archive).map_err(err)?).map_err(|_| invalid)?;
    if zip.len() > 100_000 {
        return Err(invalid.into());
    }
    let mut total = 0u64;
    for i in 0..zip.len() {
        let mut file = zip.by_index(i).map_err(|_| invalid)?;
        total = total.checked_add(file.size()).ok_or(invalid)?;
        if total > 8 << 30
            || file.enclosed_name().is_none()
            || file.name().contains([':', '\\', '\0'])
            || file
                .name()
                .split('/')
                .any(|s| s == ".." || s.ends_with([' ', '.']))
        {
            return Err(invalid.into());
        }
        let path = bundle.join(file.enclosed_name().ok_or(invalid)?);
        if cfg!(target_os = "macos") {
            if file.is_symlink() {
                let mut link = String::new();
                file.take(4097)
                    .read_to_string(&mut link)
                    .map_err(|_| invalid)?;
                if link.len() > 4096
                    || Path::new(&link).is_absolute()
                    || link.split('/').any(|p| p == "..")
                {
                    return Err(invalid.into());
                }
            }
            continue;
        }
        if file.is_symlink() {
            return Err(invalid.into());
        }
        if file.is_dir() {
            fs::create_dir_all(path).map_err(err)?;
            continue;
        }
        fs::create_dir_all(path.parent().ok_or(invalid)?).map_err(err)?;
        let mut out = fs::File::create_new(&path).map_err(|_| invalid)?;
        let n = file.size();
        if io::copy(&mut file.by_ref().take(n + 1), &mut out).map_err(|_| invalid)? != n {
            return Err(invalid.into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if file.unix_mode().unwrap_or(0) & 0o111 != 0 || file.name() == exe {
                fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(err)?;
            }
        }
        #[cfg(windows)]
        let _ = exe;
    }
    #[cfg(target_os = "macos")]
    {
        let result = Command::new("/usr/bin/ditto")
            .args(["-x", "-k"])
            .arg(archive)
            .arg(bundle)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(err)?;
        if !result.success() {
            return Err("KERNEL_UNPACK_FAILED".into());
        }
    }
    Ok(())
}
pub fn install(p: &Value, tx: &Flight) -> Result<Value> {
    let item: Item =
        serde_json::from_value(p["item"].clone()).map_err(|_| "INVALID_RELEASE_MANIFEST")?;
    if item.host != native_host()
        || item.version.split('.').count() != 5
        || !item
            .version
            .split('.')
            .all(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
        || !valid_hash(&item.sha256)
        || !valid_hash(&item.executable_sha256)
        || !(1..=1 << 31).contains(&item.bytes)
        || item.executable.split('/').any(|s| {
            s.is_empty()
                || !s.as_bytes()[0].is_ascii_alphanumeric()
                || s.ends_with([' ', '.'])
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b" ._-".contains(&b))
        })
    {
        return Err("INVALID_RELEASE_MANIFEST".into());
    }
    origin(&item.url)?;
    let root = root(p)?;
    let cache = root.join("kernels");
    directory(&cache)?;
    let name = format!("{}-{}-{}", item.host, item.version, &item.sha256[..16]);
    let dir = cache.join(&name);
    report(tx, "waiting");
    let _guard = guard(&root.join(format!(".{name}.guard")))?;
    report(tx, "checking");
    if dir.symlink_metadata().is_err() {
        let stage = Stage::new(&cache)?;
        let partial = cache.join(format!(".{name}.part"));
        let archive = stage.0.join("archive.zip");
        let bundle = stage.0.join("bundle");
        directory(&bundle)?;
        fetch(
            &item.url,
            &partial,
            item.bytes,
            600,
            tx,
            Some((item.bytes, 0)),
        )
        .map_err(|e| {
            if e == "CACHE_WRITE_FAILED" {
                e
            } else {
                "KERNEL_DOWNLOAD_FAILED".into()
            }
        })?;
        fs::rename(partial, &archive).map_err(err)?;
        report(tx, "verify");
        if archive.metadata().map_err(err)?.len() != item.bytes || digest(&archive)? != item.sha256
        {
            return Err("INVALID_KERNEL_ARCHIVE".into());
        }
        report(tx, "extract");
        extract(&archive, &bundle, &item.executable)?;
        check(&bundle, &item)?;
        // Only freshly installed, managed bundles are eligible for explicit pruning.
        fs::File::create_new(bundle.join(".orbi-bundle"))
            .and_then(|mut f| f.write_all(name.as_bytes()))
            .map_err(err)?;
        fs::rename(bundle, &dir).map_err(err)?;
    }
    Ok(json!(check(&dir, &item)?))
}
