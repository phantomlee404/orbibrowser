//! Test child for tests/core_lifecycle.py. Never packaged with the SDK.
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::io::Read;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;

fn option(prefix: &str) -> String {
    std::env::args()
        .find_map(|s| s.strip_prefix(prefix).map(str::to_owned))
        .unwrap()
}

#[cfg(unix)]
fn lifetime() -> std::fs::File {
    use std::os::fd::FromRawFd;
    unsafe { std::fs::File::from_raw_fd(3) }
}

#[cfg(windows)]
fn lifetime() -> std::fs::File {
    use std::os::windows::io::FromRawHandle;
    let handles = option("--remote-debugging-io-pipes=");
    let handle = handles.split(',').next().unwrap().parse::<usize>().unwrap();
    unsafe { std::fs::File::from_raw_handle(handle as _) }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let channel = std::env::var("ORBI_SDK_CHANNEL").unwrap();
    let pid = std::process::id();
    let name = &channel[..32];
    let directory = std::path::PathBuf::from(option("--user-data-dir="));
    #[cfg(unix)]
    let mut pipe = tokio::net::UnixStream::connect(format!("/tmp/orbi-{name}"))
        .await
        .unwrap();
    #[cfg(windows)]
    let mut pipe = tokio::net::windows::named_pipe::ClientOptions::new()
        .open(format!(r"\\.\pipe\orbi-{name}"))
        .unwrap();
    pipe.write_all(&channel.as_bytes()[32..64]).await.unwrap();
    pipe.write_u32_le(pid).await.unwrap();
    let n = pipe.read_u32_le().await.unwrap();
    assert!(n <= 65536);
    let mut bytes = vec![0; n as usize];
    pipe.read_exact(&mut bytes).await.unwrap();
    let req: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(req["browserPid"], pid);
    let detached = req["detached"] == true;
    assert!(matches!(
        req["mode"].as_str(),
        Some("ephemeral" | "persistent")
    ));
    let case = req["runtime"]["fixture"].as_str().unwrap_or("");
    if req["mode"] == "ephemeral" {
        std::fs::write(directory.join(".orbi-ephemeral"), "").unwrap();
    }
    std::fs::write(directory.join("child"), pid.to_string()).unwrap();
    if case == "crash" {
        return;
    }
    let mut reply =
        json!({"status":"published", "version":2,"requestId":req["requestId"],"browserPid":pid});
    if case == "reject" {
        reply["status"] = json!("error");
        reply["code"] = json!("FIXTURE_REJECTED");
    }
    let ack = reply.to_string();
    pipe.write_u32_le(ack.len() as u32).await.unwrap();
    pipe.write_all(ack.as_bytes()).await.unwrap();
    drop(pipe);
    if case == "reject" {
        return;
    }
    if case != "stall" {
        let tcp = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = tcp.local_addr().unwrap().port();
        let path = "/devtools/browser/00000000-1234-1234-1234-abcdef012345";
        if case == "partial" {
            std::fs::write(directory.join("DevToolsActivePort"), port.to_string()).unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }
        std::fs::write(
            directory.join("DevToolsActivePort"),
            format!("{port}\n{path}"),
        )
        .unwrap();
        let url = format!("ws://127.0.0.1:{port}{path}");
        if detached {
            let meta = json!({"profileId":req["profileId"],"pid":pid,"port":port,"cdpUrl":format!("http://127.0.0.1:{port}"),"wsEndpoint":url});
            std::fs::write(directory.join(".orbi-session"), "{").unwrap();
            tokio::time::sleep(std::time::Duration::from_millis(70)).await;
            let session = directory.join(".orbi-session");
            std::fs::write(directory.join(".session-ready"), meta.to_string()).unwrap();
            std::fs::rename(directory.join(".session-ready"), session).unwrap();
        } else {
            std::thread::spawn(|| {
                let _ = lifetime().read(&mut [0; 1]);
                std::process::exit(0)
            });
        }
        loop {
            let (mut conn, _) = tcp.accept().await.unwrap();
            let url = url.clone();
            tokio::spawn(async move {
                let mut bytes = [0; 512];
                let Ok(len) = conn.peek(&mut bytes).await else {
                    return;
                };
                if bytes[..len].starts_with(b"GET /json/version ") {
                    let _ = conn.read(&mut bytes).await;
                    let body = json!({"webSocketDebuggerUrl":url}).to_string();
                    let _ = conn
                        .write_all(
                            format!(
                                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                                body.len()
                            )
                            .as_bytes(),
                        )
                        .await;
                    return;
                }
                let Ok(mut ws) = tokio_tungstenite::accept_async(conn).await else {
                    return;
                };
                while let Some(Ok(msg)) = ws.next().await {
                    if !msg.is_text() {
                        break;
                    }
                    let r: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
                    let result = if r["method"] == "Browser.getVersion" {
                        // Playwright reads these fields during its CDP handshake.
                        json!({"product":format!("HeadlessChrome/159.0.0.{pid}"),"revision":"fixture","userAgent":"HeadlessChrome/159.0.0.0","protocolVersion":"1.3","jsVersion":"fixture"})
                    } else if r["method"] == "Target.getTargets" {
                        json!({"targetInfos":[{"type":"page","targetId":"fixture","title":"Fixture","url":"about:blank"}]})
                    } else {
                        json!({"processInfo":[{"type":"browser","id":pid}]})
                    };
                    let reply = json!({"id":r["id"],"result":result});
                    if ws.send(Message::text(reply.to_string())).await.is_err() {
                        break;
                    }
                    if r["method"] == "Browser.close" {
                        let _ = ws.close(None).await;
                        std::process::exit(0)
                    }
                }
            });
        }
    }
    let _ = lifetime().read(&mut [0; 1]);
}
