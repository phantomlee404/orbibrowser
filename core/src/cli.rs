use super::*;
use std::io::{IsTerminal, Write};
const HELP: &str = "Orbi — Browser Runtime & CLI

Usage: orbi <command> [options]

Commands:
  setup       Enable the global 'orbi' command
  serve       Run a persistent server
  status      Show runtime status
  list        List browser instances
  stop        Stop one attached instance by PID
  shutdown    Shut down an idle runtime
  update      Check for or install a signed update
  rollback    Restore the previous verified release
  doctor      Check the local installation
  version     Show the runtime version

Options:
  -h, --help      Show help
  -v, --version   Show version

Examples:
  orbi serve
  orbi list
  orbi update --check

Run 'orbi <command> --help' for more information.";
fn usage(command: &str) -> Result<()> {
    let line = HELP
        .lines()
        .find(|s| {
            s.split_whitespace().next() == Some(command) && s.starts_with("  ") && command != "orbi"
        })
        .ok_or("UNKNOWN_COMMAND")?;
    let opts=match command{
  "serve"=>" [--listen IP:PORT] [--cert CERT.pem --key KEY.pem]\n\nDefaults to 127.0.0.1:9222. Remote control requires ORBI_SERVER_TOKEN and ORBI_EXECUTABLE_PATH. Non-loopback listeners also require TLS.",
  "update"=>" [--check]\n\n  --check   Check only; do not download or stop tasks.",
  "stop"=>" <PID>",
  _=>""
 };
    println!(
        "Usage: orbi {command}{opts}\n\n{}",
        line.trim_start().trim_start_matches(command).trim()
    );
    Ok(())
}
pub fn bin() -> Result<PathBuf> {
    #[cfg(windows)]
    let p =
        PathBuf::from(std::env::var_os("LOCALAPPDATA").ok_or("NO_HOME")?).join("OrbiBrowser/bin");
    #[cfg(unix)]
    let p = PathBuf::from(std::env::var_os("HOME").ok_or("NO_HOME")?).join(".orbibrowser/bin");
    if !p.is_absolute() {
        return Err("NO_HOME".into());
    }
    Ok(p)
}
pub fn installed() -> Result<PathBuf> {
    Ok(bin()?.join(format!("orbi{}", std::env::consts::EXE_SUFFIX)))
}
fn setup() -> Result<()> {
    if installed()?.canonicalize().map_err(err)?
        != std::env::current_exe()
            .map_err(err)?
            .canonicalize()
            .map_err(err)?
    {
        return Err("RUN_INSTALLED_ORBI".into());
    }
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_default();
        let user = PathBuf::from(std::env::var_os("HOME").ok_or("NO_HOME")?);
        let (file, line) = match shell.rsplit('/').next() {
            Some("zsh") => (
                user.join(".zshrc"),
                r#"export PATH="$HOME/.orbibrowser/bin:$PATH""#,
            ),
            Some("fish") => {
                let d = user.join(".config/fish/conf.d");
                fs::create_dir_all(&d).map_err(err)?;
                (
                    d.join("orbi.fish"),
                    r#"fish_add_path "$HOME/.orbibrowser/bin""#,
                )
            }
            Some("bash") => (
                user.join(if cfg!(target_os = "macos") {
                    ".bash_profile"
                } else {
                    ".bashrc"
                }),
                r#"export PATH="$HOME/.orbibrowser/bin:$PATH""#,
            ),
            _ => (
                user.join(".profile"),
                r#"export PATH="$HOME/.orbibrowser/bin:$PATH""#,
            ),
        };
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let lock = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .custom_flags(libc::O_NOFOLLOW)
            .open(bin()?.join(".setup.lock"))
            .map_err(err)?;
        lock.lock().map_err(err)?;
        let mut content = String::new();
        let mut mode = 0o600;
        if let Ok(m) = file.symlink_metadata() {
            if !m.is_file() || m.uid() != unsafe { libc::geteuid() } || m.nlink() != 1 {
                return Err("UNSAFE_SHELL_PROFILE".into());
            }
            content = fs::read_to_string(&file).map_err(err)?;
            if content.lines().any(|s| s.trim() == line) {
                return Ok(());
            }
            mode = m.mode() & 0o777;
            fs::copy(&file, file.with_extension(format!("orbi-{}.bak", nonce()))).map_err(err)?;
        }
        let tmp = file.with_extension(nonce());
        let mut f = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(mode)
            .open(&tmp)
            .map_err(err)?;
        writeln!(f, "{content}\n# OrbiBrowser\n{line}").map_err(err)?;
        f.sync_all().map_err(err)?;
        fs::rename(tmp, file).map_err(err)?;
    }
    #[cfg(windows)]
    {
        let exe = PathBuf::from(std::env::var_os("SYSTEMROOT").ok_or("NO_SYSTEMROOT")?)
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        let status=std::process::Command::new(exe).args(["-NoProfile","-NonInteractive","-Command",r#"$ErrorActionPreference='Stop'; $p=[Environment]::GetEnvironmentVariable('Path','User');$b=Join-Path $env:LOCALAPPDATA 'OrbiBrowser\bin';if(($p -split ';') -notcontains $b){[Environment]::SetEnvironmentVariable('Path',($b+';'+$p),'User')}"#]).status().map_err(err)?;
        if !status.success() {
            return Err("PATH_UPDATE_FAILED".into());
        }
    }
    println!("Orbi enabled. Open a new terminal to use orbi.");
    Ok(())
}
async fn dial(dir: &Path) -> Result<gateway::Client> {
    #[cfg(unix)]
    let io = tokio::net::UnixStream::connect(dir.join("core.sock"))
        .await
        .map_err(|_| "NOT_RUNNING")?;
    #[cfg(windows)]
    let io = {
        let id = profile::small(&dir.join("pipe"), 32).map_err(|_| "NOT_RUNNING")?;
        if id.len() != 32 || !id.bytes().all(|x| x.is_ascii_hexdigit()) {
            return Err("INVALID_ENDPOINT".into());
        }
        tokio::net::windows::named_pipe::ClientOptions::new()
            .open(format!(r"\\.\pipe\orbi-core-{id}"))
            .map_err(|_| "NOT_RUNNING")?
    };
    Ok(Box::new(io))
}
async fn rpc(dir: &Path, method: &str, p: Value) -> Result<Value> {
    let mut io = dial(dir).await?;
    write(
        &mut io,
        json!({"id":0,"method":"core.hello","protocol":1,"minimum":"0.3.0"}),
    )
    .await?;
    let hello = timeout(Duration::from_secs(5), read(&mut io))
        .await
        .map_err(err)??;
    if hello["protocol"] != 1 {
        return Err("INCOMPATIBLE_CORE".into());
    }
    write(&mut io, json!({"id":1,"method":method,"params":p})).await?;
    let reply = timeout(Duration::from_secs(210), read(&mut io))
        .await
        .map_err(err)??;
    if let Some(e) = reply["error"].as_str() {
        return Err(e.into());
    }
    Ok(reply["result"].clone())
}
async fn update(dir: &Path, action: &str) -> Result<()> {
    let params = json!({"action":action});
    let plan = match rpc(dir, "core.prepare", params.clone()).await {
        Ok(plan) => plan,
        Err(e) if e == "NOT_RUNNING" => {
            let lock = fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(false)
                .open(dir.join("core.lock"))
                .map_err(err)?;
            lock.try_lock().map_err(|_| "CORE_BUSY")?;
            let plan = resources::update::request(dir.to_owned(), action.into(), None).await?;
            if action != "check-update" && plan["change"] == true {
                resources::update::activate(
                    dir,
                    plan["target"].as_str().ok_or("INVALID_TARGET")?,
                    plan["sequence"].as_u64().ok_or("INVALID_TARGET")?,
                )?;
            }
            println!("{plan}");
            return Ok(());
        }
        Err(e) => return Err(e),
    };
    let mut summary = plan.clone();
    if let Some(object) = summary.as_object_mut() {
        object.remove("review");
    }
    println!("{summary}");
    if action == "check-update" || plan["change"] != true {
        return Ok(());
    }
    let tasks = plan["tasks"].as_u64().ok_or("REVIEW_AGAIN")?;
    if tasks > 0 {
        if !std::io::stdin().is_terminal() {
            return Err("CONFIRMATION_REQUIRED".into());
        }
        eprint!("Updating will close {tasks} running browser(s). Continue? [y/N] ");
        std::io::stderr().flush().map_err(err)?;
        let mut answer = String::new();
        std::io::stdin().read_line(&mut answer).map_err(err)?;
        if !answer.trim().eq_ignore_ascii_case("y") {
            return Err("CANCELLED".into());
        }
    }
    rpc(
        dir,
        "core.apply",
        json!({"review":plan["review"],"confirmed":tasks>0}),
    )
    .await?;
    println!("Updated. Restart any persistent server.");
    Ok(())
}
pub async fn execute(args: &[String]) -> Result<()> {
    let command = args.first().map(String::as_str).unwrap_or("--help");
    if args.len() == 2 && matches!(&*args[1], "-h" | "--help") {
        return usage(command);
    }
    match command {
        "-h" | "--help" if args.len() <= 1 => {
            if std::io::stdout().is_terminal() {
                println!(
                    "{}",
                    HELP.replace("Orbi —", "\x1b[1;96mOrbi\x1b[0m —")
                        .replace("Commands:", "\x1b[1;96mCommands:\x1b[0m")
                )
            } else {
                println!("{HELP}")
            }
        }
        "-v" | "--version" | "version" if args.len() == 1 => {
            println!("Orbi {}", env!("CARGO_PKG_VERSION"))
        }
        "setup" if args.len() == 1 => setup()?,
        "serve" | "managed" => return run(command == "managed", &args[1..]).await,
        "doctor" if args.len() == 1 => println!(
            "{}",
            json!({"host":resources::update::host(),"installed":installed()?.is_file(),"version":env!("CARGO_PKG_VERSION"),"state":home()?.is_dir()})
        ),
        "update" if args.len() == 2 && args[1] == "--check" => {
            update(&home()?, "check-update").await?
        }
        "update" | "rollback" if args.len() == 1 => update(&home()?, command).await?,
        "stop" if args.len() == 2 => {
            let pid = args[1].parse::<u32>().map_err(|_| "INVALID_PID")?;
            println!("{}", rpc(&home()?, "core.stop", json!({"pid":pid})).await?)
        }
        "list" | "status" | "shutdown" if args.len() == 1 => {
            match rpc(&home()?, &format!("core.{command}"), json!({})).await {
                Ok(v) => println!("{v}"),
                Err(e) if e == "NOT_RUNNING" => println!(
                    "{}",
                    if command == "list" {
                        json!([])
                    } else {
                        json!({"running":false})
                    }
                ),
                Err(e) => return Err(e),
            }
        }
        _ => return Err("Invalid arguments. Run orbi --help.".into()),
    }
    Ok(())
}
