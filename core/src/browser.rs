use super::*;
use crate::platform::{Listener, Peer};
use serde_json::Map;
use tokio::process::{Child, Command};
use tokio::sync::OwnedSemaphorePermit;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Launch {
    executable: PathBuf,
    headless: bool,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    startup_urls: Vec<String>,
    request: Map<String, Value>,
    #[serde(default)]
    authorized: bool,
}
fn valid_arg(arg: &str) -> bool {
    if matches!(
        arg,
        "--start-maximized" | "--start-fullscreen" | "--mute-audio" | "--hide-scrollbars"
    ) {
        return true;
    }
    let Some((key, value)) = arg.split_once('=') else {
        return false;
    };
    match key {
        "--window-size" | "--window-position" => {
            value.split(',').count() == 2
                && value.split(',').all(|v| {
                    v.parse::<i16>()
                        .is_ok_and(|x| x > 0 || key == "--window-position" && x >= -32767)
                })
        }
        "--load-extension" => value
            .split(',')
            .all(|p| Path::new(p).is_absolute() && Path::new(p).is_dir()),
        _ => false,
    }
}
fn prepare(args: &Launch, dir: &Path, id: &str, secret: &str) -> Result<Command> {
    if !args.executable.is_absolute() || !args.executable.is_file() {
        return Err("INVALID_EXECUTABLE_PATH".into());
    }
    if !args.args.iter().all(|arg| valid_arg(arg)) {
        return Err("UNSUPPORTED_ARGUMENT".into());
    }
    if args.startup_urls.len() > 16
        || !args.startup_urls.iter().all(|url| {
            let l = url.to_ascii_lowercase();
            l == "about:blank" || l.starts_with("http://") || l.starts_with("https://")
        })
    {
        return Err("INVALID_STARTUP_URLS".into());
    }
    let mut cmd = Command::new(&args.executable);
    cmd.env("IS_ORBIBROWSER_PARENT_PROCESS_TO_START", "true")
        .env(
            "ORBI_SDK_CHANNEL",
            format!("{id}{secret}{}", std::process::id()),
        )
        .env_remove("ORBI_LICENSE_KEY")
        .env_remove("ORBI_SERVER_TOKEN")
        .arg(if args.authorized {
            "--orbi-launch-handle=sdk-auth"
        } else {
            "--orbi-launch-handle=sdk"
        })
        .arg("--remote-debugging-pipe")
        .arg(format!(
            "--user-data-dir={}",
            dir.to_str().ok_or("INVALID_PROFILE_DIRECTORY")?
        ))
        .args([
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-backgrounding-occluded-windows",
            "--disable-default-apps",
            "--disable-sync",
            "--metrics-recording-only",
            "--disable-stack-profiler",
            "--disable-features=CalculateNativeWinOcclusion",
        ]);
    if args.headless {
        cmd.arg("--headless");
    }
    cmd.args(&args.args);
    Ok(cmd)
}
// Chromium checks byte-for-byte canonical JSON, including the thresholds
// between decimal and exponent notation for small floating point values.
fn canonical(v: &Value) -> String {
    match v {
        Value::Object(o) => format!(
            "{{{}}}",
            o.iter()
                .map(|(k, v)| format!("{}:{}", Value::String(k.to_owned()), canonical(v)))
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Array(a) => format!(
            "[{}]",
            a.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        Value::Number(n) if n.is_f64() => {
            let x = n.as_f64().unwrap();
            if x == 0.0 {
                "0".into()
            } else if x.abs() < 1e-6 || x.abs() >= 1e21 {
                format!("{x:e}")
            } else {
                x.to_string()
            }
        }
        _ => v.to_string().replace('<', "\\u003C"),
    }
}
// Native launches share a single 15 s deadline for connecting and exchanging
// the grant. Rosetta may translate a newly extracted x64 app before it can
// connect. Only that initial wait gets extra time, never the grant exchange.
struct LaunchWindow {
    accept: Duration,
    translated: bool,
}

impl LaunchWindow {
    const CHANNEL: Duration = Duration::from_secs(15);

    fn new(translated: bool) -> Self {
        Self {
            accept: if translated {
                Duration::from_secs(120)
            } else {
                Self::CHANNEL
            },
            translated,
        }
    }

    fn remaining(&self, elapsed: Duration) -> Duration {
        if self.translated {
            Self::CHANNEL
        } else {
            Self::CHANNEL.saturating_sub(elapsed)
        }
    }
}

async fn wait_for_browser(
    peer: &mut gateway::Client,
    listener: &mut Listener,
    child: &mut Child,
) -> Result<Peer> {
    tokio::select! {
        biased;
        connection = listener.accept() => connection,
        _ = peer.read_u8() => Err("CLIENT_DISCONNECTED".into()),
        _ = child.wait() => Err("BROWSER_DISCONNECTED".into()),
    }
}

async fn exchange(
    peer: &mut gateway::Client,
    mut pipe: Peer,
    secret: &str,
    pid: u32,
    mut body: Map<String, Value>,
    auth: bool,
) -> Result<()> {
    let mut hello = [0; 36];
    pipe.read_exact(&mut hello).await.map_err(err)?;
    if &hello[..32] != secret.as_bytes() || hello[32..] != pid.to_le_bytes() {
        return Err("PROCESS_MISMATCH".into());
    }
    if auth {
        let mut challenge = [0; 64];
        pipe.read_exact(&mut challenge).await.map_err(err)?;
        let n = pipe.read_u8().await.map_err(err)?;
        if !(1..=64).contains(&n) {
            return Err("INVALID_GRANT".into());
        }
        let mut b = vec![0; n as usize];
        pipe.read_exact(&mut b).await.map_err(err)?;
        let build = std::str::from_utf8(&b).map_err(err)?;
        let challenge = std::str::from_utf8(&challenge).map_err(err)?;
        // The client owns its license. Never pool bearer keys in the daemon.
        write(
            peer,
            json!({"event":"grant","build":build,"challenge":challenge}),
        )
        .await?;
        let mut grant = read(peer).await?;
        if !grant["grant"].is_object() {
            return Err("INVALID_GRANT".into());
        }
        body.insert("grant".into(), grant["grant"].take());
    }
    let id = nonce();
    let mode = if body.contains_key("profileId") {
        "persistent"
    } else {
        "ephemeral"
    };
    for (k, v) in [
        ("version", json!(2)),
        ("op", json!("launch")),
        ("requestId", json!(id)),
        ("transport", json!("cdp")),
        ("browserPid", json!(pid)),
        ("mode", json!(mode)),
    ] {
        body.insert(k.into(), v);
    }
    let msg = canonical(&Value::Object(body));
    if msg.len() > 65536 {
        return Err("INVALID_FRAME".into());
    }
    pipe.write_u32_le(msg.len() as u32).await.map_err(err)?;
    pipe.write_all(msg.as_bytes()).await.map_err(err)?;
    let ack = read(&mut pipe).await?;
    if ack["version"] != 2 || ack["browserPid"] != pid {
        return Err("LAUNCH_CHANNEL_FAILED".into());
    }
    if ack["status"] == "error" {
        if let Some(code) = ack["code"]
            .as_str()
            .filter(|s| s.len() <= 64 && s.bytes().all(|b| b.is_ascii_uppercase() || b == b'_'))
        {
            return Err(code.into());
        }
    }
    if ack["requestId"] != id || ack["status"] != "published" {
        return Err("LAUNCH_CHANNEL_FAILED".into());
    }
    Ok(())
}
async fn stop(child: &mut Child, life: Option<platform::Life>) -> Result<()> {
    if let Some(platform::Life { writer, output }) = life {
        drop(writer);
        drop(output);
        if let Ok(status) = timeout(Duration::from_secs(10), child.wait()).await {
            return status.map(|_| ()).map_err(err);
        }
    }
    if child.try_wait().map_err(err)?.is_none() {
        child.kill().await.map_err(err)?
    }
    Ok(())
}
async fn clean(temp: Option<profile::Temp>) -> Result<()> {
    if let Some(t) = temp {
        tokio::task::spawn_blocking(move || t.cleanup())
            .await
            .map_err(err)?
            .map_err(|_| "CLEANUP_FAILED")?;
    }
    Ok(())
}
pub async fn launch(
    peer: &mut gateway::Client,
    root: &Path,
    id: u64,
    p: &Value,
    permit: OwnedSemaphorePermit,
    mut shutdown: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    let mut opts: Launch = serde_json::from_value(p.clone()).map_err(|_| "INVALID_REQUEST")?;
    let detached = opts.request.get("detached") == Some(&Value::Bool(true));
    if opts.request.keys().any(|k| {
        !matches!(
            k.as_str(),
            "runtime" | "observation" | "stableOptions" | "seed" | "profileId" | "detached"
        )
    }) {
        return Err("INVALID_REQUEST".into());
    }
    let chan = nonce();
    let secret = nonce();
    let mut listener = Listener::kernel(&chan)?;
    let mut temp = None;
    let dir = if p["profile"].is_null() {
        if detached || opts.request.contains_key("profileId") {
            return Err("INVALID_LIFECYCLE".into());
        }
        let t = profile::Temp::create(root)?;
        let d = t.dir.clone();
        temp = Some(t);
        d
    } else {
        let d = profile::persistent(p, true)?;
        let name = json!(d.file_name().and_then(|s| s.to_str()).unwrap());
        if opts.request.get("profileId").is_some_and(|x| x != &name) {
            return Err("INVALID_PROFILE_ID".into());
        }
        opts.request.insert("profileId".into(), name);
        d
    };
    let attempt =
        prepare(&opts, &dir, &chan, &secret).and_then(|cmd| platform::spawn(cmd, detached));
    let (mut child, life) = match attempt {
        Ok(c) => c,
        Err(code) => {
            clean(temp).await?;
            return Err(code);
        }
    };
    let pid = child.id().expect("spawned child");
    let mut cancelled = None;
    let startup = tokio::select! { _=shutdown.changed()=>Err("CORE_RESTARTING".to_string()), r=async {
        if let Some(t) = temp.as_mut() {
            t.started(pid)?;
        }
        // Drain the native acknowledgement even if a rejected process has
        // already exited. The listener lifetime is bounded independently.
        let window = LaunchWindow::new(platform::translated());
        let start = tokio::time::Instant::now();
        let pipe = timeout(window.accept, wait_for_browser(peer, &mut listener, &mut child))
            .await
            .map_err(|_| "LAUNCH_CHANNEL_FAILED")??;
        timeout(
            window.remaining(start.elapsed()),
            exchange(
                peer,
                pipe,
                &secret,
                pid,
                opts.request,
                opts.authorized,
            ),
        )
        .await
        .map_err(|_| "LAUNCH_CHANNEL_FAILED")??;
        drop(listener);
        if let Some(t) = temp.as_mut() {
            t.published()?;
        }
        let endpoint = tokio::select! {
            _ = peer.read_u8() => return Err("CLIENT_DISCONNECTED".to_owned()),
            _ = child.wait() => return Err("BROWSER_DISCONNECTED".to_owned()),
            ep = cdp::ready(&dir, pid, detached, &opts.startup_urls) => ep?,
        };
        let (public,cancel)=gateway::register(&endpoint,detached,None);
        cancelled=Some(cancel);
        write(peer, json!({"id":id,"result":public})).await?;
        Ok::<(), String>(())
    }=>r };
    drop(permit);
    if startup.is_ok() && detached {
        // No kill-on-drop. Keep the route alive until this child exits.
        tokio::spawn(async move {
            let _ = child.wait().await;
            gateway::unregister(pid);
        });
        return Ok(());
    }
    let mut exit = false;
    let mut close_id = 0;
    if startup.is_ok() {
        let mut cancel = cancelled.unwrap();
        loop {
            tokio::select! {
                _ = child.wait() => {
                    exit = true;
                    break;
                }
                _ = shutdown.changed() => break,
                _ = cancel.changed() => { exit=true; break; },
                req = read(peer) => {
                    let Ok(msg) = req else { break };
                    let Some(mid) = msg["id"].as_u64().filter(|n| *n > 0) else { break };
                    match msg["method"].as_str() {
                        Some("browser.close") => {
                            close_id = mid;
                            break;
                        }
                        Some("browser.status") => {
                            let state = json!({"id":mid,"result":{"state":"running","pid":pid}});
                            if write(peer, state).await.is_err() { break; }
                        }
                        _ => break
                    }
                }
            }
        }
    }
    gateway::unregister(pid);
    stop(&mut child, life).await?;
    // On a failed publication, only adopt a valid kernel marker inside
    // the exact directory that this invocation created, after child exit.
    if startup.is_err() {
        if let Some(t) = temp.as_mut() {
            let _ = t.published();
        }
    }
    // A Chromium helper can still touch the original path shortly after
    // an external termination. Keep the original identity until it settles;
    // never chase or delete a replacement directory.
    if exit && temp.is_some() {
        tokio::time::sleep(Duration::from_millis(1200)).await;
    }
    clean(temp).await?;
    startup?;
    if exit {
        write(peer, json!({"event":"browser.exited","pid":pid})).await?
    } else if close_id != 0 {
        write(peer, json!({"id":close_id,"result":true})).await?
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rosetta_budget_only_covers_first_connection() {
        let cold = Duration::from_secs(119);
        let native = LaunchWindow::new(false);
        let translated = LaunchWindow::new(true);
        assert_eq!(native.accept, Duration::from_secs(15));
        assert_eq!(
            native.remaining(Duration::from_secs(4)),
            Duration::from_secs(11)
        );
        assert_eq!(native.remaining(cold), Duration::ZERO);
        assert_eq!(translated.accept, Duration::from_secs(120));
        assert_eq!(translated.remaining(cold), Duration::from_secs(15));
        assert_eq!(
            translated.remaining(Duration::ZERO),
            Duration::from_secs(15)
        );
    }

    #[test]
    fn translation_probe_matches_test_host() {
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        {
            let out = std::process::Command::new("/usr/sbin/sysctl")
                .args(["-n", "sysctl.proc_translated"])
                .output()
                .unwrap();
            assert_eq!(
                platform::translated(),
                out.status.success() && out.stdout == b"1\n"
            );
        }
        #[cfg(not(all(target_os = "macos", target_arch = "x86_64")))]
        assert!(!platform::translated());
    }

    #[test]
    fn encoding() {
        assert_eq!(
            canonical(&json!({"z":1e-7,"a":[1.0,"<",1e-6]})),
            r#"{"a":[1,"\u003C",0.000001],"z":1e-7}"#
        );
        assert!(!valid_arg("--no-sandbox"));
        assert!(valid_arg("--window-position=-3,100"));
    }
}
