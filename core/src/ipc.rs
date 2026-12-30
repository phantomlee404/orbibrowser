use super::*;
use crate::platform::Listener;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
static CLIENTS: AtomicUsize = AtomicUsize::new(0);
#[derive(Default)]
struct Gate {
    generation: u64,
    attached: usize,
    review: Option<(String, u64, String, u64, Instant)>,
}
static GATE: std::sync::LazyLock<std::sync::Mutex<Gate>> =
    std::sync::LazyLock::new(Default::default);
static STOP: std::sync::LazyLock<tokio::sync::watch::Sender<bool>> =
    std::sync::LazyLock::new(|| tokio::sync::watch::channel(false).0);
struct Task;
impl Drop for Task {
    fn drop(&mut self) {
        let mut g = GATE.lock().unwrap();
        g.attached -= 1;
        g.generation += 1;
    }
}
fn register() -> Result<Task> {
    let mut g = GATE.lock().unwrap();
    if *STOP.borrow() {
        return Err("CORE_RESTARTING".into());
    }
    g.attached += 1;
    g.generation += 1;
    Ok(Task)
}
fn apply(root: &Path, p: &Value) -> Result<()> {
    let mut g = GATE.lock().unwrap();
    let (token, generation, v, seq, time) = g.review.take().ok_or("REVIEW_AGAIN")?;
    if p["review"] != token
        || generation != g.generation
        || time.elapsed() > Duration::from_secs(120)
        || (g.attached > 0 && p["confirmed"] != true)
        || *STOP.borrow()
    {
        return Err("REVIEW_AGAIN".into());
    }
    if gateway::has_detached() {
        return Err("CLOSE_DETACHED_FIRST".into());
    }
    resources::update::activate(root, &v, seq)?;
    STOP.send_replace(true);
    Ok(())
}
struct Connection;
impl Drop for Connection {
    fn drop(&mut self) {
        CLIENTS.fetch_sub(1, Ordering::Relaxed);
    }
}
fn metrics(slots: &Semaphore) -> Value {
    #[allow(unused_mut)]
    let mut data = json!({"otherClients":CLIENTS.load(Ordering::Relaxed).saturating_sub(1),
        "launchesInProgress":4-slots.available_permits(),"resourceBusy":resources::busy()});
    #[cfg(target_os = "linux")]
    {
        if let Ok(info) = fs::read_to_string("/proc/self/status") {
            for line in info.lines() {
                if let Some((key, n)) = line.split_once(':') {
                    let metric = match key {
                        "VmRSS" => "rssKiB",
                        "Threads" => "threads",
                        _ => continue,
                    };
                    data[metric] = json!(n
                        .split_whitespace()
                        .next()
                        .and_then(|n| n.parse::<u64>().ok()));
                }
            }
        }
        data["openDescriptors"] = json!(fs::read_dir("/proc/self/fd")
            .ok()
            .map(|it| it.count().saturating_sub(1)));
    }
    data
}

use tokio::sync::Semaphore;
use tokio::{
    task::JoinSet,
    time::{sleep_until, Instant},
};

pub async fn serve(dir: &Path, tcp: tokio::net::TcpListener) -> Result<()> {
    let mut listener = Listener::service(dir)?;
    resources::update::ready(dir)?;
    let mut stop = STOP.subscribe();
    let mut clients = JoinSet::new();
    let mut connections = JoinSet::new();
    let managed = gateway::config().managed;
    let signal = async {
        #[cfg(unix)]
        {
            let mut term =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).unwrap();
            tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
    };
    tokio::pin!(signal);
    let idle = Duration::from_secs(30);
    let mut timer = tokio::time::interval(Duration::from_secs(60));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut deadline = Instant::now() + idle;
    let slots = Arc::new(Semaphore::new(4));
    loop {
        tokio::select! {
            _= &mut signal, if !*STOP.borrow()=>{STOP.send_replace(true);},
            Ok((socket,_))=tcp.accept(),if connections.len()<256=>{
             let root=dir.to_owned();let slots=slots.clone();
             connections.spawn(async move{let _=gateway::incoming(socket,&root,slots).await;});
            }
            Some(_)=connections.join_next(), if !connections.is_empty()=>{},
            _ = stop.changed() => {
                drop(listener);
                while clients.join_next().await.is_some(){}
                let _=timeout(Duration::from_secs(25),async{while GATE.lock().unwrap().attached!=0 {tokio::time::sleep(Duration::from_millis(25)).await;}}).await;
                break;
            }
            _ = timer.tick() => {
                resources::update::tick(dir);
                if !clients.is_empty() { resources::tick(); }
            }
            stream = listener.accept(), if clients.len() < 256 => {
                let mut stream:gateway::Client = Box::new(stream?);
                let root = dir.to_owned();
                let slots = slots.clone();
                clients.spawn(async move {
                    CLIENTS.fetch_add(1,Ordering::Relaxed);
                    let _connection=Connection;
                    let mut id = 0;
                    if let Err(code) = session(&mut stream, &root, &mut id, slots,false).await {
                        let _ = write(&mut stream, json!({"id":id,"error":code})).await;
                    }
                });
            }
            Some(_) = clients.join_next(), if !clients.is_empty() => {
                deadline = Instant::now() + idle;
            }
            _ = sleep_until(deadline), if managed && clients.is_empty() => {
                if !resources::busy() && gateway::list()==json!([]){break;}
                deadline = Instant::now() + idle;
            },
        }
    }
    Ok(())
}
// One connection owns at most one browser. No command can target a different
// connection by guessing its pid, profile or request number.
pub async fn session(
    peer: &mut gateway::Client,
    root: &Path,
    id: &mut u64,
    slots: Arc<Semaphore>,
    remote: bool,
) -> Result<()> {
    let hello = timeout(Duration::from_secs(5), read(peer))
        .await
        .map_err(err)??;
    if remote {
        gateway::authenticate(&hello)?;
    }
    if hello["method"] != "core.hello"
        || hello["protocol"] != 1
        || !resources::update::compatible(&hello)
    {
        return Err("INCOMPATIBLE_CORE".into());
    }
    let mut info = json!({
        "protocol": 1, "pid": std::process::id(), "version": env!("CARGO_PKG_VERSION")
    });
    info["host"] = json!(resources::update::host());
    info["listen"] = json!(gateway::config().addr.to_string());
    info["managed"] = json!(gateway::config().managed);
    let mut greeting = info.clone();
    let update = resources::update::status(root);
    greeting["latest"] = update["latest"].clone();
    greeting["id"] = json!(0);
    greeting["resources"] = json!(1);
    greeting["session"] = json!(nonce());
    write(peer, greeting).await?;
    let mut msg = timeout(Duration::from_secs(10), read(peer))
        .await
        .map_err(err)??;
    *id = msg["id"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("INVALID_FRAME")?;
    if remote {
        gateway::restrict(&mut msg, root)?;
    }
    let params = &msg["params"];
    match msg["method"].as_str() {
        Some("core.list") => write(peer, json!({"id":*id,"result":gateway::list()})).await,
        Some("core.stop") => {
            let pid = params["pid"]
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or("INVALID_PID")?;
            gateway::stop(pid)?;
            write(peer, json!({"id":*id,"result":true})).await
        }
        Some("core.shutdown") => {
            {
                let gate = GATE.lock().unwrap();
                if gate.attached != 0 || gateway::has_detached() {
                    return Err("ACTIVE_TASKS".into());
                }
                STOP.send_replace(true);
            }
            write(peer, json!({"id":*id,"result":true})).await
        }
        Some("core.prepare") => {
            let action = params["action"].as_str().ok_or("INVALID_REQUEST")?;
            if !matches!(action, "update" | "rollback" | "check-update") || *STOP.borrow() {
                return Err("INVALID_REQUEST".into());
            }
            let mut result = resources::update::request(
                root.to_owned(),
                action.into(),
                params["version"].as_str().map(String::from),
            )
            .await?;
            if action != "check-update" && result["change"] == true {
                let mut g = GATE.lock().unwrap();
                let token = nonce();
                result["review"] = json!(token);
                result["tasks"] = json!(g.attached);
                g.review = Some((
                    token,
                    g.generation,
                    result["target"].as_str().ok_or("INVALID_REQUEST")?.into(),
                    result["sequence"].as_u64().ok_or("INVALID_REQUEST")?,
                    Instant::now(),
                ));
            }
            write(peer, json!({"id":*id,"result":result})).await
        }
        Some("core.apply") => {
            apply(root, params)?;
            write(peer, json!({"id":*id,"result":true})).await
        }
        Some("core.status") => {
            info["attached"] = json!(GATE.lock().unwrap().attached);
            info["update"] = resources::update::status(root);
            info["metrics"] = metrics(&slots);
            info["resources"] = json!(1);
            write(peer, json!({"id":*id,"result":info})).await
        }
        Some(method @ ("runtime.kernel" | "runtime.fonts" | "runtime.geoip")) => {
            let result = resources::request(method, params, peer, *id).await?;
            write(peer, json!({"id":*id,"result":result})).await
        }
        Some("browser.launch") => {
            if remote {
                if let Some(latest) = update["latest"].as_str() {
                    eprintln!(
                        "Orbi update available: {} -> {latest}. Run orbi update on this server.",
                        env!("CARGO_PKG_VERSION")
                    );
                }
            }
            let mut stop = STOP.subscribe();
            let _task = register()?;
            let permit = tokio::select! {
                _=stop.changed()=>return Err("CORE_RESTARTING".into()),
                _ = peer.read_u8() => return Ok(()),
                p = slots.acquire_owned() => p.map_err(err)?
            };
            browser::launch(peer, root, *id, params, permit, stop).await
        }
        Some("browser.connect" | "browser.close") => {
            let dir = profile::persistent(params, false)?;
            let mut endpoint = cdp::discover(&dir).await?;
            let closing = msg["method"] == "browser.close";
            if closing {
                // Close the instance already verified by this caller. Metadata
                // may have been edited since connect; never adopt a new PID.
                endpoint.pid = params["pid"]
                    .as_u64()
                    .and_then(|x| u32::try_from(x).ok())
                    .filter(|p| *p > 1)
                    .ok_or("PROCESS_MISMATCH")?;
                if !gateway::matches(&endpoint, params["wsEndpoint"].as_str().unwrap_or("")) {
                    return Err("CDP_ENDPOINT_MISMATCH".into());
                }
            }
            endpoint.control(closing, &[]).await?;
            let public = if closing {
                gateway::unregister(endpoint.pid);
                json!({"pid":endpoint.pid})
            } else {
                json!(gateway::register(&endpoint, true, Some(dir)).0)
            };
            write(peer, json!({"id":*id,"result":public})).await
        }
        _ => Err("UNKNOWN_METHOD".into()),
    }
}
