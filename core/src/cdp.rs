use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio::time::{sleep, Instant};
use tokio_tungstenite::{
    tungstenite::{protocol::WebSocketConfig, Message},
    WebSocketStream,
};
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub pid: u32,
    pub port: u16,
    pub cdp_url: String,
    pub ws_endpoint: String,
}
fn parse(data: &str, pid: u32) -> Result<Endpoint> {
    let mut lines = data.lines();
    let port = lines
        .next()
        .filter(|s| !s.starts_with('0') && s.bytes().all(|c| c.is_ascii_digit()))
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|p| *p != 0)
        .ok_or("CDP_ENDPOINT_MISMATCH")?;
    let guid = lines
        .next()
        .and_then(|s| s.strip_prefix("/devtools/browser/"))
        .ok_or("CDP_ENDPOINT_MISMATCH")?;
    if guid.len() != 36
        || !guid.bytes().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
        || lines.next().is_some()
    {
        return Err("CDP_ENDPOINT_MISMATCH".into());
    }
    Ok(Endpoint {
        pid,
        port,
        cdp_url: format!("http://127.0.0.1:{port}"),
        ws_endpoint: format!("ws://127.0.0.1:{port}/devtools/browser/{guid}"),
    })
}
async fn version(port: u16) -> Result<String> {
    let mut s = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port))
        .await
        .map_err(err)?;
    let req = format!(
        "GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    s.write_all(req.as_bytes()).await.map_err(err)?;
    let mut buf = Vec::new();
    while buf.len() < 65536 {
        if s.read_buf(&mut buf).await.map_err(err)? == 0 {
            break;
        }
        if let Some(n) = buf.windows(4).position(|x| x == b"\r\n\r\n") {
            let header = std::str::from_utf8(&buf[..n]).map_err(err)?;
            if header.split_whitespace().nth(1) != Some("200") {
                break;
            }
            if let Ok(v) = serde_json::from_slice::<Value>(&buf[n + 4..]) {
                return v["webSocketDebuggerUrl"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or("CDP_ENDPOINT_MISMATCH".into());
            }
        }
    }
    Err("INVALID_CDP_RESPONSE".into())
}
async fn check(dir: &Path, pid: u32, detached: bool) -> Result<Endpoint> {
    let data = profile::small(&dir.join("DevToolsActivePort"), 128)?;
    // The port file may exist before both lines have been written. Only
    // startup can wait for an incomplete write. Reconnect must fail closed.
    if pid != 0 && data.len() < "1\n/devtools/browser/".len() + 36 {
        return Err("PORT_FILE_INCOMPLETE".into());
    }
    let mut endpoint = parse(&data, pid)?;
    if detached {
        let raw = profile::small(&dir.join(".orbi-session"), 1024)?;
        // A fresh browser may still be writing its session. Never wait on
        // malformed metadata or retry an existing profile during reconnect.
        let record: Value = serde_json::from_str(&raw).map_err(|error| {
            if pid != 0 && error.is_eof() {
                "PORT_FILE_INCOMPLETE"
            } else {
                "INVALID_CDP_SESSION"
            }
        })?;
        if record["profileId"].as_str() != dir.file_name().and_then(|s| s.to_str()) {
            return Err("INVALID_CDP_SESSION".into());
        }
        let other: Endpoint = serde_json::from_value(record).map_err(|_| "INVALID_CDP_SESSION")?;
        if other.pid <= 1 || pid != 0 && other.pid != pid {
            return Err("PROCESS_MISMATCH".into());
        }
        endpoint.pid = other.pid;
        if other != endpoint {
            return Err("CDP_ENDPOINT_MISMATCH".into());
        }
    }
    if timeout(Duration::from_secs(1), version(endpoint.port))
        .await
        .map_err(err)??
        != endpoint.ws_endpoint
    {
        return Err("CDP_ENDPOINT_MISMATCH".into());
    }
    Ok(endpoint)
}
pub async fn discover(dir: &Path) -> Result<Endpoint> {
    check(dir, 0, true).await
}
pub async fn ready(dir: &Path, pid: u32, detached: bool, urls: &[String]) -> Result<Endpoint> {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match check(dir, pid, detached).await {
            Ok(ep) => {
                ep.control(false, urls).await?;
                return Ok(ep);
            }
            Err(code) if code == "CORE_IO" || code == "PORT_FILE_INCOMPLETE" => {}
            Err(code) => return Err(code),
        }
        if Instant::now() >= deadline {
            return Err("CDP_TIMEOUT".into());
        }
        sleep(Duration::from_millis(40)).await;
    }
}

async fn send(
    ws: &mut WebSocketStream<TcpStream>,
    id: u32,
    method: &str,
    params: Value,
) -> Result<Value> {
    let msg = json!({"id":id,"method":method,"params":params});
    ws.send(Message::text(msg.to_string())).await.map_err(err)?;
    while let Some(frame) = ws.next().await {
        if let Message::Text(data) = frame.map_err(err)? {
            let response: Value = serde_json::from_str(&data).map_err(err)?;
            if response["id"] == id {
                if !response["result"].is_object() {
                    return Err("INVALID_CDP_RESPONSE".into());
                }
                return Ok(response["result"].clone());
            }
        }
    }
    Err("BROWSER_DISCONNECTED".into())
}
impl Endpoint {
    async fn verified_socket(&self) -> Result<WebSocketStream<TcpStream>> {
        let socket = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, self.port))
            .await
            .map_err(err)?;
        let config = WebSocketConfig::default().max_message_size(Some(1024 * 1024));
        let (mut ws, _) =
            tokio_tungstenite::client_async_with_config(&self.ws_endpoint, socket, Some(config))
                .await
                .map_err(err)?;
        let info = send(&mut ws, 1, "SystemInfo.getProcessInfo", json!({})).await?;
        if !info["processInfo"].as_array().is_some_and(|ps| {
            ps.iter()
                .any(|p| p["type"] == "browser" && p["id"] == self.pid)
        }) {
            return Err("PROCESS_MISMATCH".into());
        }
        Ok(ws)
    }
    pub async fn targets(&self) -> Result<Vec<Value>> {
        let mut ws = self.verified_socket().await?;
        let reply = send(&mut ws, 2, "Target.getTargets", json!({})).await?;
        Ok(reply["targetInfos"]
            .as_array()
            .ok_or("INVALID_CDP_RESPONSE")?
            .clone())
    }
    pub async fn control(&self, close: bool, urls: &[String]) -> Result<()> {
        timeout(Duration::from_secs(6), async {
            let mut ws = self.verified_socket().await?;
            if close {
                send(&mut ws, 2, "Browser.close", json!({})).await?;
                while let Some(Ok(frame)) = ws.next().await {
                    if frame.is_close() {
                        break;
                    }
                }
                return Ok(());
            }
            if !urls.is_empty() {
                let targets = send(&mut ws, 2, "Target.getTargets", json!({})).await?;
                let blank: Vec<_> = targets["targetInfos"]
                    .as_array()
                    .ok_or("INVALID_CDP_RESPONSE")?
                    .iter()
                    .filter(|t| t["type"] == "page" && t["url"] == "about:blank")
                    .collect();
                for (n, url) in urls.iter().enumerate() {
                    let r = send(
                        &mut ws,
                        3 + n as u32,
                        "Target.createTarget",
                        json!({"url":url}),
                    )
                    .await?;
                    if !r["targetId"].is_string() {
                        return Err("STARTUP_NAVIGATION_FAILED".into());
                    }
                }
                if blank.len() == 1 {
                    send(
                        &mut ws,
                        100,
                        "Target.closeTarget",
                        json!({"targetId":blank[0]["targetId"]}),
                    )
                    .await?;
                }
            }
            let _ = ws.close(None).await;
            Ok(())
        })
        .await
        .map_err(|_| "CDP_TIMEOUT")?
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_file() {
        let ok = "47182\r\n/devtools/browser/edfc3e6b-9151-40fd-8403-123456789012";
        assert_eq!(parse(ok, 2).unwrap().port, 47182);
        for s in [
            ok.replace("47182", "0"),
            ok.replace("47182", "+42"),
            ok.replace("47182", "0042"),
            ok.replace("47182", "65536"),
            format!("{ok}\nx"),
            ok.replace("browser", "page"),
        ] {
            assert!(parse(&s, 2).is_err())
        }
    }
}
