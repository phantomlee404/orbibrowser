"""Exercise the actual three clients, Rust service and native CDP fixture on loopback."""
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import subprocess
import tempfile
import ssl
from urllib.error import URLError
from http.client import HTTPException
from urllib.request import build_opener, ProxyHandler, HTTPSHandler
from core_lifecycle import ROOT, EXE, CHILD, IPC_FILE, TEMP_ROOT, WIN, wait_for, gone
from orbibrowser import launch, connect


def run(*args, **kw):
    return subprocess.run(args, capture_output=True, text=True, timeout=40, **kw)


def check(root, tls):
    env = dict(os.environ, ORBI_CORE_HOME=str(root / "service"),
               ORBI_EXECUTABLE_PATH=str(CHILD), ORBI_SERVER_TOKEN=secrets.token_hex(24))
    os.environ.update(ORBI_SERVER_TOKEN=env["ORBI_SERVER_TOKEN"],
                      ORBI_CORE_PATH="invalid-local-executable", ORBI_CORE_HOME=str(root / "unused"))
    opts = []
    if tls:
        cert, key = root / "cert.pem", root / "server.key"
        run("openssl","req","-x509","-newkey","rsa:2048","-nodes","-days","1",
            "-subj","/CN=localhost","-addext","subjectAltName=IP:127.0.0.1",
            "-out",cert,"-keyout",key, check=True)
        os.environ.update(ORBI_SERVER_CA=str(cert), NODE_EXTRA_CA_CERTS=str(cert))
        opts = ["--cert",cert,"--key",key]
    process = subprocess.Popen([EXE,"serve","--listen","127.0.0.1:0",*opts],env=env)
    def cli(*args):
        return json.loads(run(EXE,*args,env=env,check=True).stdout)
    try:
        wait_for(lambda:(root / "service" / IPC_FILE).exists())
        info = cli("status")
        assert info["pid"] == process.pid and not info["managed"]
        url = ("tls://" if tls else "tcp://") + info["listen"]
        original = os.environ.pop("ORBI_SERVER_TOKEN")
        try:
            launch(core_url=url)
            raise AssertionError("missing server credential accepted")
        except RuntimeError as exc:
            assert "SERVER_AUTH_FAILED" in str(exc)
        finally:
            os.environ["ORBI_SERVER_TOKEN"] = original
        with launch(core_url=url) as instance:
            assert len(cli("list")) == 1
            assert run(EXE,"shutdown",env=env).returncode != 0
            context = ssl.create_default_context(cafile=str(cert)) if tls else None
            opener = build_opener(ProxyHandler({}), HTTPSHandler(context=context))
            def denied(base):
                try:
                    with opener.open(base+"/json/version",timeout=4) as response:
                        raise AssertionError("invalid or stale route resolved")
                except (URLError, HTTPException, ConnectionResetError):
                    pass
            denied(instance.cdp_url[:-1]+("0" if instance.cdp_url[-1]!="0" else "1"))
            with opener.open(instance.cdp_url+"/json/version",timeout=4) as response:
                assert json.load(response)["webSocketDebuggerUrl"] == instance.ws_endpoint
            with opener.open(instance.cdp_url+"/json/list",timeout=4) as response:
                assert json.load(response)==[dict(id="fixture",type="page",title="Fixture",url="about:blank")]
            js = """
            import {launch} from 'orbibrowser'
            import assert from 'node:assert/strict'
            const b=await launch({coreUrl:process.env.TEST_URL,profile:'fixture'})
            try {
              const res=await fetch(b.cdpUrl+'/json/version/')
              assert.equal((await res.json()).webSocketDebuggerUrl,b.wsEndpoint)
              assert.equal(new URL(b.wsEndpoint).host,new URL(process.env.TEST_URL).host)
              assert.equal(await new Promise((resolve,reject)=>{
                const ws=new WebSocket(b.wsEndpoint)
                ws.onopen=()=>ws.send(JSON.stringify({id:9,method:'SystemInfo.getProcessInfo'}))
                ws.onmessage=e=>{resolve(JSON.parse(e.data).result.processInfo[0].id);ws.close()}
                ws.onerror=()=>reject(Error('WebSocket handshake failed'))
              }),b.pid)
            } finally {await b.close()}
            """
            result = run("node","--input-type=module","-e",js,cwd=ROOT,env=dict(os.environ,TEST_URL=url))
            assert result.returncode==0, result.stderr
            go = root/"client.go"
            go.write_text('''package main
import ("os";"strings";sdk "github.com/phantomlee404/orbibrowser/go")
func main(){
 u:=os.Getenv("TEST_URL")
 b,e:=sdk.Launch(sdk.Options{CoreURL:u});if e!=nil{panic(e)}
 defer b.Close()
 if !strings.Contains(b.WSEndpoint,"/?port="){panic("route")}
 if e=b.Close();e!=nil{panic(e)}
 saved,e:=sdk.Launch(sdk.Options{CoreURL:u,Profile:"from-go",Detached:true});if e!=nil{panic(e)}
 again,e:=sdk.ConnectServer("from-go",u); if e!=nil||again.PID!=saved.PID{panic("reconnect")}
 if e=again.Close();e!=nil{panic(e)}
}
''')
            result=run("go","run",go,cwd=ROOT/"go",env=dict(os.environ,TEST_URL=url))
            assert result.returncode==0,result.stderr
            with launch(core_url=url) as sibling:
                assert len(cli("list")) == 2
                assert cli("stop",str(sibling.pid))
                wait_for(lambda:gone(sibling.pid))
                assert not gone(instance.pid)
            assert len(cli("list")) == 1
        wait_for(lambda:gone(instance.pid))
        denied(instance.cdp_url)
        detached = launch(profile="saved",detached=True,core_url=url)
        try:
            assert run(EXE,"shutdown",env=env).returncode != 0
            with connect("saved",core_url=url) as again:
                assert again.pid==detached.pid and again.ws_endpoint==detached.ws_endpoint
        finally:
            if not gone(detached.pid):
                try:
                    detached.close()
                except RuntimeError:
                    pass
        wait_for(lambda:gone(detached.pid))
        assert not (root/"unused").exists()
        assert not cli("list") and not list((root/"service").glob("tmp-*"))
        if tls and not WIN:
            process.send_signal(signal.SIGTERM)
        else:
            assert cli("shutdown")
        assert process.wait(8)==0
        print("PASS: three SDKs, server, CDP, named profiles, reconnect, cleanup; TLS", tls,flush=True)
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(10)


if __name__=="__main__":
    for name in ("ORBI_LICENSE_KEY","ORBI_LICENSE_ORIGIN","ORBI_SERVER_TOKEN","ORBI_CORE_PATH","ORBI_SERVER_CA"):
        os.environ.pop(name,None)
    with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as tmp:
        root=Path(tmp)
        env=dict(os.environ,HOME=tmp,SHELL="/bin/zsh",ORBI_CORE_HOME=str(root/"unused"))
        assert run(EXE,env=env,check=True).stdout==run(EXE,"--help",env=env,check=True).stdout
        for command in ("update","serve","setup","status","list","stop","shutdown","rollback","doctor","version"):
            assert "Usage:" in run(EXE,command,"--help",env=env,check=True).stdout
        assert run(EXE,"--version",env=env,check=True).stdout.strip()=="Orbi 0.3.0"
        assert not (root/"unused").exists()
        # Windows setup writes the real user registry even with an isolated HOME.
        if not WIN:
            dest=root/".orbibrowser/bin/orbi"
            dest.parent.mkdir(mode=0o700,parents=True)
            shutil.copy2(EXE,dest)
            for _ in range(2):
                run(dest,"setup",env=env,check=True)
            assert (root/".zshrc").read_text().count(".orbibrowser/bin")==1
            print("PASS: idempotent shell setup")
        assert "TLS_REQUIRED" in run(EXE,"serve","--listen","0.0.0.0:0",env=env).stderr
        print("PASS: no-argument help, all subcommands, TLS requirement")
    for tls in (False,True):
        with tempfile.TemporaryDirectory(dir=TEMP_ROOT) as tmp:
            check(Path(tmp),tls)
