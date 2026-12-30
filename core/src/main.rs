mod browser;
mod cdp;
mod cli;
mod gateway;
mod ipc;
mod platform;
mod profile;
mod resources;

use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};
type Error = String;
type Result<T> = std::result::Result<T, Error>;
const MAX: usize = 256 * 1024;
fn nonce() -> String {
    let mut data = [0; 16];
    getrandom::fill(&mut data).expect("OS randomness unavailable");
    hex::encode(data)
}
fn err(_: impl std::fmt::Debug) -> String {
    "CORE_IO".into()
}
async fn read(stream: &mut (impl AsyncReadExt + Unpin)) -> Result<Value> {
    let n = stream.read_u32_le().await.map_err(err)? as usize;
    if n == 0 || n > MAX {
        return Err("INVALID_FRAME".into());
    }
    let mut bytes = vec![0; n];
    stream.read_exact(&mut bytes).await.map_err(err)?;
    serde_json::from_slice(&bytes).map_err(|_| "INVALID_FRAME".into())
}
async fn write(stream: &mut (impl AsyncWriteExt + Unpin), message: Value) -> Result<()> {
    let bytes = serde_json::to_vec(&message).map_err(err)?;
    if bytes.len() > MAX {
        return Err("INVALID_FRAME".into());
    }
    timeout(Duration::from_secs(5), async {
        stream.write_u32_le(bytes.len() as u32).await?;
        stream.write_all(&bytes).await?;
        stream.flush().await
    })
    .await
    .map_err(err)?
    .map_err(err)
}
fn home() -> Result<PathBuf> {
    let path = if let Some(p) = std::env::var_os("ORBI_CORE_HOME") {
        PathBuf::from(p)
    } else {
        let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        PathBuf::from(std::env::var_os(key).ok_or("NO_HOME")?).join(".orbibrowser/runtime/v1")
    };
    profile::private(&path, true)?;
    Ok(path)
}
#[tokio::main(worker_threads = 4)]
async fn main() {
    #[cfg(unix)]
    unsafe {
        libc::umask(0o077);
    }
    let args: Vec<_> = std::env::args().collect();
    if let Err(code) = cli::execute(&args[1..]).await {
        eprintln!("{code}");
        std::process::exit(1)
    }
}
async fn run(managed: bool, args: &[String]) -> Result<()> {
    let dir = home()?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(dir.join("core.lock"))
        .map_err(err)?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(fs::TryLockError::WouldBlock) if managed => return Ok(()),
        Err(_) => return Err("CORE_ALREADY_RUNNING".into()),
    }
    let tcp = gateway::bind(managed, args).await?;
    // Only revisit the journals left by the preceding Core. Never race
    // with creation or cleanup of a new client's directory.
    let mut pending = profile::recover(&dir);
    if !pending.is_empty() {
        tokio::spawn(async move {
            for _ in 0..12 {
                tokio::time::sleep(Duration::from_secs(2)).await;
                pending.retain_mut(|t| !t.try_recover());
                if pending.is_empty() {
                    break;
                }
            }
        });
    }
    ipc::serve(&dir, tcp).await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn malformed_requests_are_rejected() {
        for data in [
            vec![0, 0, 0, 0],
            vec![1, 0, 0, 0, b'!'],
            vec![2, 0, 0, 0, b'{'],
        ] {
            assert!(read(&mut data.as_slice()).await.is_err());
        }
    }

    #[tokio::test]
    async fn fragmented_and_oversized() {
        let (mut a, mut b) = tokio::io::duplex(2);
        let tx = tokio::spawn(async move {
            write(&mut a, json!({"id":7})).await.unwrap();
            a.write_u32_le(u32::MAX).await.unwrap()
        });
        assert_eq!(read(&mut b).await.unwrap()["id"], 7);
        assert_eq!(read(&mut b).await.unwrap_err(), "INVALID_FRAME");
        tx.await.unwrap();
    }
}
