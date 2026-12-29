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
    assert_eq!(req["mode"], "ephemeral");
    let case = req["runtime"]["fixture"].as_str().unwrap_or("");
    std::fs::write(directory.join(".orbi-ephemeral"), "").unwrap();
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
        let (mut conn, _) = tcp.accept().await.unwrap();
        let mut headers = [0; 4096];
        let n = conn.read(&mut headers).await.unwrap();
        assert!(headers[..n].starts_with(b"GET /json/version "));
        let body =
            json!({"webSocketDebuggerUrl":format!("ws://127.0.0.1:{port}{path}")}).to_string();
        conn.write_all(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        drop(conn);
        let mut ws = tokio_tungstenite::accept_async(tcp.accept().await.unwrap().0)
            .await
            .unwrap();
        let msg = ws.next().await.unwrap().unwrap();
        let request: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
        assert_eq!(request["method"], "SystemInfo.getProcessInfo");
        let response =
            json!({"id":request["id"],"result":{"processInfo":[{"type":"browser","id":pid}]}});
        ws.send(Message::text(response.to_string())).await.unwrap();
    }
    let _ = lifetime().read(&mut [0; 1]);
}
