use super::*;
use flate2::read::GzDecoder;
use serde::Deserialize;
use std::collections::HashSet;

const INVALID: &str = "INVALID_FONT_CATALOG";
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    version: u64,
    files: Vec<Font>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Font {
    name: String,
    size_bytes: u64,
    sha256: String,
    faces: Vec<Face>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Face {
    index: u16,
    family: String,
    full_name: String,
    post_script_name: String,
}

fn file_name(name: &str) -> bool {
    if name.is_empty()
        || name.len() > 255
        || !name.as_bytes()[0].is_ascii_alphanumeric()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" _.-".contains(&b))
    {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    let stem = lower.split('.').next().unwrap().trim_end();
    if matches!(stem, "con" | "prn" | "aux" | "nul")
        || stem.len() == 4
            && matches!(&stem[..3], "com" | "lpt")
            && matches!(stem.as_bytes()[3], b'1'..=b'9')
    {
        return false;
    }
    matches!(
        lower.rsplit('.').next(),
        Some("ttf" | "otf" | "ttc" | "otc")
    ) && lower.contains('.')
}
fn parse(bytes: &[u8]) -> Result<Catalog> {
    let mut raw = Vec::new();
    GzDecoder::new(bytes)
        .take((8 << 20) + 1)
        .read_to_end(&mut raw)
        .map_err(|_| INVALID)?;
    if raw.len() > 8 << 20 {
        return Err(INVALID.into());
    }
    let cat: Catalog = serde_json::from_slice(&raw).map_err(|_| INVALID)?;
    if cat.version == 0 || cat.files.is_empty() || cat.files.len() > 4096 {
        return Err(INVALID.into());
    }
    let mut seen = HashSet::new();
    let mut total = 0;
    for file in &cat.files {
        let mut indices = HashSet::new();
        if !file_name(&file.name)
            || !seen.insert(file.name.to_ascii_lowercase())
            || !valid_hash(&file.sha256)
            || !(12..=512 << 20).contains(&file.size_bytes)
            || !(1..=256).contains(&file.faces.len())
        {
            return Err(INVALID.into());
        }
        total += file.size_bytes;
        if total > 2 << 30 {
            return Err(INVALID.into());
        }
        for f in &file.faces {
            if !indices.insert(f.index)
                || [&f.family, &f.full_name, &f.post_script_name]
                    .iter()
                    .any(|s| {
                        s.is_empty()
                            || s.len() > 1024
                            || s.trim() != s.as_str()
                            || s.bytes().any(|b| b.is_ascii_control())
                    })
            {
                return Err(INVALID.into());
            }
        }
    }
    Ok(cat)
}
fn matches(path: &Path, font: &Font) -> bool {
    safe_file(path)
        && path.metadata().is_ok_and(|m| m.len() == font.size_bytes)
        && digest(path).is_ok_and(|h| h == font.sha256)
}
pub fn sync(p: &Value, tx: &Flight) -> Result<Value> {
    let platform = match p["platform"].as_str() {
        Some("macos") => "mac",
        Some("windows") => "windows",
        Some("android") => "android",
        _ => return Err("INVALID_TARGET_PLATFORM".into()),
    };
    let base = p["base"]
        .as_str()
        .ok_or("INVALID_FONT_BASE_URL")?
        .trim_end_matches('/');
    if origin(base).is_err()
        || base.contains('?')
        || base.split_once("://").unwrap().1.contains('/')
    {
        return Err("INVALID_FONT_BASE_URL".into());
    }
    let folder = root(p)?.join(platform);
    directory(&folder)?;
    report(tx, "waiting");
    let _guard = guard(&folder.join(".sync.guard"))?;
    report(tx, "checking");
    let stage = Stage::new(&folder)?;
    let catalog = folder.join("catalog");
    let next = stage.0.join("catalog");
    let url = format!("{base}/fonts/{platform}");
    let old = if safe_file(&catalog) && catalog.metadata().map_err(err)?.len() <= 2 << 20 {
        fs::read(&catalog).ok()
    } else {
        None
    };
    let offline = fetch(&format!("{url}/catalog"), &next, 2 << 20, 30, tx, None).is_err();
    let bytes = if offline {
        old.as_ref().ok_or("FONT_CATALOG_UNAVAILABLE")?
    } else {
        &fs::read(&next).map_err(err)?
    };
    let cat = parse(bytes)?;
    let mut changes = Vec::new();
    let mut missing = Vec::new();
    for font in &cat.files {
        let path = folder.join(&font.name);
        if matches(&path, font) {
            continue;
        }
        if offline {
            return Err("FONT_CATALOG_UNAVAILABLE".into());
        }
        if path.symlink_metadata().is_ok() && !safe_file(&path) {
            return Err("INVALID_FONT_FILE".into());
        }
        missing.push((font, path));
    }
    let total = missing.iter().map(|(font, _)| font.size_bytes).sum();
    let mut offset = 0;
    for (font, path) in missing {
        let temp = stage.0.join(nonce());
        let partial = folder.join(format!(".{}.part", font.sha256));
        fetch(
            &format!("{url}/objects/{}", font.sha256),
            &partial,
            font.size_bytes,
            120,
            tx,
            Some((total, offset)),
        )
        .map_err(|e| {
            if e == "CACHE_WRITE_FAILED" {
                e
            } else {
                "FONT_DOWNLOAD_FAILED".into()
            }
        })?;
        fs::rename(partial, &temp).map_err(err)?;
        offset += font.size_bytes;
        if offset == total {
            report(tx, "verify");
        }
        if !matches(&temp, font) {
            return Err("INVALID_FONT_FILE".into());
        }
        changes.push((temp, path))
    }
    for (tmp, path) in &changes {
        fs::rename(tmp, path).map_err(|_| "FONT_INSTALL_FAILED")?;
    }
    let changed = old.as_ref() != Some(bytes);
    if changed {
        fs::rename(next, &catalog).map_err(err)?;
    }
    if let Some(previous) = old.as_ref().and_then(|b| parse(b).ok()).filter(|_| changed) {
        let current: HashSet<_> = cat
            .files
            .iter()
            .map(|f| f.name.to_ascii_lowercase())
            .collect();
        for f in previous.files {
            if !current.contains(&f.name.to_ascii_lowercase()) {
                let file = folder.join(&f.name);
                if matches(&file, &f) {
                    let _ = fs::remove_file(file);
                }
            }
        }
    }
    Ok(
        json!({"offline":offline,"updated":changed||!changes.is_empty(),"version":cat.version,"files":cat.files.len(),"downloaded":changes.len()}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn filenames() {
        for name in ["CON.ttf", "A/../B.ttf", "x.exe", "COM1 .ttf", "a:1.ttf"] {
            assert!(!file_name(name));
        }
        assert!(file_name("Example 12.otf"));
    }
}
