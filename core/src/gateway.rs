//! A TCP endpoint is never a generic HTTP or TCP proxy. Only successful
//! browser handshakes can publish a short-lived CDP capability.
use super::*;
use crate::cdp::Endpoint;
use futures_util::{SinkExt, StreamExt};
use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, LazyLock, Mutex, OnceLock},
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::{watch, Semaphore},
};
use tokio_rustls::{
    rustls::{
        pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer},
        ServerConfig,
    },
    TlsAcceptor,
};
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};

pub trait Stream: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> Stream for T {}
pub type Client = Box<dyn Stream>;

pub struct Config {
    pub addr: SocketAddr,
    pub managed: bool,
    tls: Option<TlsAcceptor>,
    auth: Option<(String, PathBuf)>,
}
static CONFIG: OnceLock<Config> = OnceLock::new();
pub fn config() -> &'static Config {
    CONFIG.get().unwrap()
}
pub async fn bind(managed: bool, args: &[String]) -> Result<TcpListener> {
    let mut addr: SocketAddr = "127.0.0.1:9222".parse().unwrap();
    if managed
        && cfg!(debug_assertions)
        && std::env::var("ORBI_TEST_RANDOM_PORT").as_deref() == Ok("1")
    {
        addr.set_port(0);
    }
    let mut cert = None;
    let mut key = None;
    for pair in args.chunks(2) {
        let v = pair.get(1).ok_or("MISSING_VALUE")?;
        match pair[0].as_str() {
            "--listen" => addr = v.parse().map_err(|_| "INVALID_ADDRESS")?,
            "--cert" => cert = Some(v),
            "--key" => key = Some(v),
            _ => return Err("UNKNOWN_OPTION".into()),
        }
    }
    if managed && !args.is_empty() {
        return Err("INVALID_ARGUMENT".into());
    }
    let tls = match (cert, key) {
        (None, None) if addr.ip().is_loopback() => None,
        (Some(c), Some(k)) => {
            let certs = CertificateDer::pem_file_iter(c)
                .map_err(err)?
                .collect::<std::result::Result<Vec<_>, _>>()
                .map_err(err)?;
            let key = PrivateKeyDer::from_pem_file(k).map_err(err)?;
            #[allow(deprecated)]
            let cfg = ServerConfig::builder_with_provider(Arc::new(
                tokio_rustls::rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .map_err(err)?
            .with_no_client_auth()
            .with_single_cert(certs, key)
            .map_err(err)?;
            Some(TlsAcceptor::from(Arc::new(cfg)))
        }
        _ => return Err("TLS_REQUIRED".into()),
    };
    let auth = if managed {
        None
    } else {
        match std::env::var("ORBI_SERVER_TOKEN").ok() {
            Some(token)
                if (32..=256).contains(&token.len())
                    && token.bytes().all(|b| b.is_ascii_graphic()) =>
            {
                let file = PathBuf::from(
                    std::env::var_os("ORBI_EXECUTABLE_PATH").ok_or("SERVER_KERNEL_REQUIRED")?,
                );
                if !file.is_absolute() || !file.is_file() {
                    return Err("INVALID_EXECUTABLE_PATH".into());
                }
                Some((token, file))
            }
            None if addr.ip().is_loopback() => None,
            _ => return Err("SERVER_TOKEN_REQUIRED".into()),
        }
    };
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|_| "CORE_PORT_IN_USE")?;
    CONFIG
        .set(Config {
            addr: listener.local_addr().map_err(err)?,
            managed,
            tls,
            auth,
        })
        .map_err(|_| "ALREADY_STARTED")?;
    Ok(listener)
}
pub fn authenticate(hello: &Value) -> Result<()> {
    let (expected, _) = config().auth.as_ref().ok_or("SERVER_DISABLED")?;
    let token = hello["token"].as_str().unwrap_or("");
    if !bool::from(expected.as_bytes().ct_eq(token.as_bytes())) {
        return Err("SERVER_AUTH_FAILED".into());
    }
    Ok(())
}
pub fn restrict(msg: &mut Value, dir: &Path) -> Result<()> {
    let method = msg["method"].as_str().ok_or("INVALID_REQUEST")?.to_owned();
    let p = &mut msg["params"];
    if !p.is_object()
        || !matches!(
            method.as_str(),
            "browser.launch" | "browser.close" | "browser.connect"
        )
    {
        return Err("REMOTE_METHOD_DENIED".into());
    }
    if p.get("executable").is_some()
        || p.get("root").is_some()
        || p.get("args").is_some_and(|a| {
            !a.as_array().is_some_and(|args| {
                args.iter().all(|s| {
                    s.as_str()
                        .is_some_and(|v| !v.starts_with("--load-extension"))
                })
            })
        })
    {
        return Err("REMOTE_PATH_DENIED".into());
    }
    if method == "browser.launch" {
        p["executable"] = json!(config().auth.as_ref().ok_or("SERVER_DISABLED")?.1);
    }
    p["root"] = json!(dir.join("server-profiles"));
    Ok(())
}

struct Route {
    endpoint: Endpoint,
    capability: String,
    detached: bool,
    cancel: watch::Sender<bool>,
}
static ROUTES: LazyLock<Mutex<HashMap<u16, Route>>> = LazyLock::new(Default::default);
pub fn list() -> Value {
    json!(ROUTES
        .lock()
        .unwrap()
        .values()
        .map(|r| json!({"pid":r.endpoint.pid,"port":r.endpoint.port,"detached":r.detached}))
        .collect::<Vec<_>>())
}
pub fn stop(pid: u32) -> Result<()> {
    let routes = ROUTES.lock().unwrap();
    let route = routes
        .values()
        .find(|r| r.endpoint.pid == pid)
        .ok_or("INSTANCE_NOT_FOUND")?;
    if route.detached {
        return Err("USE_PROFILE_CLOSE".into());
    }
    route.cancel.send_replace(true);
    Ok(())
}
pub fn has_detached() -> bool {
    ROUTES.lock().unwrap().values().any(|r| r.detached)
}
pub fn register(
    e: &Endpoint,
    detached: bool,
    adopted: Option<PathBuf>,
) -> (Endpoint, watch::Receiver<bool>) {
    let mut routes = ROUTES.lock().unwrap();
    if !routes.get(&e.port).is_some_and(|r| r.endpoint == *e) {
        let route = Route {
            endpoint: e.clone(),
            capability: nonce(),
            detached,
            cancel: watch::channel(false).0,
        };
        // Reconnected after a restart: no child handle is available to reap.
        if let Some(dir) = adopted {
            let ep = e.clone();
            let mut ended = route.cancel.subscribe();
            tokio::spawn(async move {
                let mut missed = 0;
                loop {
                    tokio::select! {
                        _ = ended.changed() => return,
                        _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                    }
                    if cdp::discover(&dir).await.as_ref().ok() == Some(&ep) {
                        missed = 0;
                    } else {
                        missed += 1;
                        if missed == 3 {
                            ROUTES.lock().unwrap().retain(|_, r| r.endpoint != ep);
                            return;
                        }
                    }
                }
            });
        }
        routes.insert(e.port, route);
    }
    let r = &routes[&e.port];
    let mut public = e.clone();
    let tls = config().tls.is_some();
    let scheme = if tls { "wss" } else { "ws" };
    let protocol = if tls { "https" } else { "http" };
    let addr = config().addr;
    let host = if addr.ip().is_unspecified() {
        format!("127.0.0.1:{}", addr.port())
    } else {
        addr.to_string()
    };
    let query = format!("?port={}&id={}", e.port, r.capability);
    public.ws_endpoint = format!("{scheme}://{host}/{query}");
    public.cdp_url = format!("{protocol}://{host}/cdp/{}/{}", e.port, r.capability);
    (public, r.cancel.subscribe())
}
pub fn unregister(pid: u32) {
    ROUTES.lock().unwrap().retain(|_, r| r.endpoint.pid != pid);
}
pub fn matches(e: &Endpoint, url: &str) -> bool {
    ROUTES.lock().unwrap().get(&e.port).is_some_and(|r| {
        r.endpoint == *e && url.ends_with(&format!("/?port={}&id={}", e.port, r.capability))
    })
}
fn resolve(uri: &str) -> Option<(Endpoint, watch::Receiver<bool>)> {
    let (port, key) = uri.strip_prefix("/?port=")?.split_once("&id=")?;
    let port = port.parse::<u16>().ok()?;
    let routes = ROUTES.lock().ok()?;
    let r = routes.get(&port)?;
    if *r.cancel.borrow() || !bool::from(r.capability.as_bytes().ct_eq(key.as_bytes())) {
        return None;
    }
    Some((r.endpoint.clone(), r.cancel.subscribe()))
}
pub async fn incoming(socket: TcpStream, root: &Path, slots: Arc<Semaphore>) -> Result<()> {
    let (mut io, control) = timeout(Duration::from_secs(5), async {
        let io: Client = if let Some(tls) = &config().tls {
            Box::new(tls.accept(socket).await.map_err(err)?)
        } else {
            Box::new(socket)
        };
        let mut io = BufReader::new(io);
        let control = io.fill_buf().await.map_err(err)?.first() == Some(&b'O');
        if control {
            let mut magic = [0; 4];
            io.read_exact(&mut magic).await.map_err(err)?;
            if &magic != b"ORBI" {
                return Err("INVALID_FRAME".to_string());
            }
        }
        Ok((io, control))
    })
    .await
    .map_err(err)??;
    if control {
        let mut peer: Client = Box::new(io);
        let mut id = 0;
        if let Err(code) = ipc::session(&mut peer, root, &mut id, slots, true).await {
            write(&mut peer, json!({"id":id,"error":code})).await?;
        }
        // Deliver the last frame (and TLS close_notify) even when an SDK
        // races an external stop with its own browser.close. Dropping TCP
        // with unread data can otherwise reset the connection mid-frame.
        let _ = timeout(Duration::from_secs(2), async {
            peer.shutdown().await?;
            tokio::io::copy(&mut peer.take((MAX + 4) as u64), &mut tokio::io::sink()).await
        })
        .await;
        return Ok(());
    }
    let mut line = Vec::new();
    timeout(
        Duration::from_secs(5),
        (&mut io).take(1024).read_until(b'\n', &mut line),
    )
    .await
    .map_err(err)?
    .map_err(err)?;
    if line.starts_with(b"GET /cdp/") {
        return timeout(Duration::from_secs(5), discovery(&mut io, &line))
            .await
            .map_err(err)?;
    }
    if !line.starts_with(b"GET /?port=") {
        return Err("INVALID_ROUTE".into());
    }
    let (rx, tx) = tokio::io::split(io);
    let mut io = tokio::io::join(std::io::Cursor::new(line).chain(rx), tx);
    let mut route = None;
    #[allow(clippy::result_large_err)]
    let accept =
        |req: &Request, response: Response| -> std::result::Result<Response, ErrorResponse> {
            if !req.headers().contains_key("origin") {
                route = resolve(&req.uri().to_string());
                if route.is_some() {
                    return Ok(response);
                }
            }
            let mut error = ErrorResponse::new(None);
            *error.status_mut() = tokio_tungstenite::tungstenite::http::StatusCode::FORBIDDEN;
            Err(error)
        };
    let mut client = timeout(
        Duration::from_secs(5),
        tokio_tungstenite::accept_hdr_async(&mut io, accept),
    )
    .await
    .map_err(err)?
    .map_err(err)?;
    let (ep, mut cancel) = route.ok_or("INVALID_ROUTE")?;
    let mut browser = timeout(Duration::from_secs(5), async {
        let raw = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, ep.port))
            .await
            .map_err(err)?;
        tokio_tungstenite::client_async(&ep.ws_endpoint, raw)
            .await
            .map_err(err)
    })
    .await
    .map_err(err)??
    .0;
    loop {
        tokio::select! {
         _=cancel.changed()=>break,
         msg=client.next()=>match msg{
           Some(Ok(m)) if !m.is_close()=>browser.send(m).await.map_err(err)?,
           _=>break
         },
         msg=browser.next()=>match msg{
           Some(Ok(m)) if !m.is_close()=>client.send(m).await.map_err(err)?,
           _=>break
         }
        }
    }
    Ok(())
}
// Keep HTTP discovery scoped to the same capability as the WebSocket.
// Never relay untrusted headers, paths or destination hosts to Chromium.
async fn discovery(io: &mut BufReader<Client>, line: &[u8]) -> Result<()> {
    let uri = std::str::from_utf8(line)
        .map_err(err)?
        .strip_prefix("GET /cdp/")
        .and_then(|s| s.strip_suffix(" HTTP/1.1\r\n"))
        .ok_or("INVALID_ROUTE")?;
    let (port, rest) = uri.split_once('/').ok_or("INVALID_ROUTE")?;
    let (key, path) = rest.split_once('/').ok_or("INVALID_ROUTE")?;
    if !matches!(
        path,
        "json/version" | "json/version/" | "json/list" | "json/list/" | "json" | "json/"
    ) {
        return Err("INVALID_ROUTE".into());
    }
    let route = format!("/?port={port}&id={key}");
    let (ep, _) = resolve(&route).ok_or("INVALID_ROUTE")?;
    let mut host = None;
    let mut limited = (&mut *io).take(8192);
    loop {
        let mut header = String::new();
        if limited.read_line(&mut header).await.map_err(err)? == 0 {
            return Err("INVALID_HEADER".into());
        }
        if header == "\r\n" {
            break;
        }
        let (k, v) = header.split_once(':').ok_or("INVALID_HEADER")?;
        if k.eq_ignore_ascii_case("origin") {
            return Err("INVALID_HEADER".into());
        }
        if k.eq_ignore_ascii_case("host") {
            let v = v.trim();
            if host.is_some()
                || v.is_empty()
                || !v
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".:-[]".contains(&b))
            {
                return Err("INVALID_HEADER".into());
            }
            host = Some(v.to_owned());
        }
    }
    let scheme = if config().tls.is_some() { "wss" } else { "ws" };
    let host = host.ok_or("INVALID_HEADER")?;
    let body = if path.starts_with("json/version") {
        json!({"webSocketDebuggerUrl":format!("{scheme}://{host}{route}")})
    } else {
        // Expose metadata, not Chromium's private loopback debugger URLs.
        let targets = ep.targets().await?;
        Value::Array(
            targets
                .iter()
                .map(|t| {
                    json!({
                        "id":t["targetId"],"type":t["type"],"title":t["title"],"url":t["url"]
                    })
                })
                .collect(),
        )
    }
    .to_string();
    io.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",body.len()).as_bytes()).await.map_err(err)
}
