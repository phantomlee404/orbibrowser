package orbibrowser

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"golang.org/x/text/unicode/norm"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

var boot sync.Mutex

func corePath() string {
	if path, ok := os.LookupEnv("ORBI_CORE_PATH"); ok {
		return path
	}
	if pin, err := pinnedCore(); err != nil || len(pin.Targets) > 0 {
		return ""
	}
	// A compiled Go application must not resolve executables relative to
	// a source path embedded on a different build machine.
	if path := binaryPath(); isRegularFile(path) {
		return path
	}
	return ""
}

func useCore() (bool, error) {
	path := corePath()
	_, explicit := os.LookupEnv("ORBI_CORE_PATH")
	if path == "" && !explicit {
		return false, nil
	}
	if !filepath.IsAbs(path) || !isRegularFile(path) {
		return false, errors.New("INVALID_CORE_PATH")
	}
	return true, nil
}

func openCore(ctx context.Context) (net.Conn, error) {
	home, ok := os.LookupEnv("ORBI_CORE_HOME")
	if !ok {
		user, err := os.UserHomeDir()
		if err != nil {
			return nil, err
		}
		home = filepath.Join(user, ".orbibrowser", "runtime", "v1")
	}
	if !filepath.IsAbs(home) || strings.Contains(filepath.ToSlash(home)+"/", "/../") || privateDir(home, true) != nil {
		return nil, errors.New("INVALID_CORE_HOME")
	}
	local, err := useCore()
	if err != nil {
		return nil, err
	}
	boot.Lock()
	defer boot.Unlock()
	if c, err := dialCore(ctx, home); err == nil {
		return c, nil
	}
	exe := corePath()
	if !local {
		pin, e := pinnedCore()
		if e != nil {
			return nil, e
		}
		exe, err = installCore(ctx, pin)
		if err != nil {
			return nil, err
		}
	}
	cmd := exec.Command(exe, "managed")
	cmd.Dir = home
	cmd.Env = []string{}
	for _, key := range strings.Fields("PATH USER HOME LANG TMPDIR TEMP TMP SYSTEMROOT USERPROFILE APPDATA LOCALAPPDATA DISPLAY WAYLAND_DISPLAY XDG_RUNTIME_DIR XAUTHORITY DBUS_SESSION_BUS_ADDRESS ORBI_CORE_HOME ORBI_CORE_PATH ORBI_TEST_RANDOM_PORT") {
		if val, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+val)
		}
	}
	detachCore(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	go func() { _ = cmd.Wait() }()
	for i := 0; i < 200; i++ {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
		if c, err := dialCore(ctx, home); err == nil {
			return c, nil
		}
	}
	return nil, errors.New("CORE_UNAVAILABLE")
}

func coreGreeting() object {
	req := object{"method": "core.hello", "id": 0, "protocol": 1, "minimum": "0.3.0"}
	if v, ok := os.LookupEnv("ORBI_CORE_VERSION"); ok {
		req["exact"] = v
	}
	return req
}

type coreReply struct {
	Host, Latest, Version          string
	Resources                      int
	Resource, Stage                string
	Received, Total, Elapsed       uint64
	Shared                         bool
	ID                             int
	Protocol                       int
	Event, Error, Challenge, Build string
	Result                         json.RawMessage
}

func rpc(c net.Conn, req object) (coreReply, error) {
	var response coreReply
	data, err := json.Marshal(req)
	if err != nil || len(data) > 262144 {
		return response, errors.New("INVALID_FRAME")
	}
	frame := binary.LittleEndian.AppendUint32(nil, uint32(len(data)))
	if _, err = c.Write(append(frame, data...)); err != nil && req["method"] != "browser.close" {
		return response, err
	}
	for {
		response = coreReply{}
		var n uint32
		if err = binary.Read(c, binary.LittleEndian, &n); err != nil {
			return response, err
		}
		if n == 0 || n > 262144 {
			return response, errors.New("INVALID_FRAME")
		}
		buf := make([]byte, n)
		if _, err = io.ReadFull(c, buf); err != nil {
			return response, err
		}
		if err = json.Unmarshal(buf, &response); err != nil {
			return response, err
		}
		if response.Event == "progress" {
			response.progress()
			continue
		}
		if response.Error != "" {
			return response, errors.New(response.Error)
		}
		return response, nil
	}
}

func (r coreReply) progress() {
	label := map[string]string{"fonts": "Fonts", "kernel": "Kernel", "geoip": "GeoIP"}[r.Resource]
	if label == "" {
		return
	}
	detail := ""
	switch r.Stage {
	case "checking", "waiting", "verify", "extract", "ready", "failed":
	case "download":
		if r.Total > 0 {
			detail = fmt.Sprintf(" %d%%", r.Received*100/r.Total)
		} else {
			detail = fmt.Sprintf(" %d bytes", r.Received)
		}
	default:
		return
	}
	if r.Shared && r.Stage != "ready" && r.Stage != "failed" {
		label = "Waiting for shared " + label
	}
	stage(fmt.Sprintf("%s: %s%s (%ds)", label, r.Stage, detail, r.Elapsed))
}

func resource(parent context.Context, method string, params object, result any) error {
	ctx, cancel := context.WithTimeout(parent, 20*time.Minute)
	defer cancel()
	c, err := openCore(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	hello, err := rpc(c, coreGreeting())
	if err != nil {
		return err
	}
	if hello.Protocol != 1 || hello.Resources != 1 {
		return errors.New("INCOMPATIBLE_CORE")
	}
	reply, err := rpc(c, object{"method": method, "id": 1, "params": params})
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		return err
	}
	if reply.ID != 1 || len(reply.Result) == 0 {
		return errors.New("INVALID_FRAME")
	}
	if result != nil {
		return json.Unmarshal(reply.Result, result)
	}
	return nil
}

func coreDeadline(ctx context.Context, method string, now time.Time) time.Time {
	limit := now.Add(90 * time.Second)
	// LaunchContext bounds startup and cancels the connection on earlier deadlines.
	if deadline, ok := ctx.Deadline(); ok && method == "browser.launch" && deadline.After(limit) {
		return deadline
	}
	return limit
}

func coreRequest(ctx context.Context, method string, p object, auth *authorization, profile string, detached bool) (*Instance, error) {
	return requestAt(ctx, method, p, auth, profile, detached, "")
}
func requestAt(ctx context.Context, method string, p object, auth *authorization, profile string, detached bool, server string) (*Instance, error) {
	var c net.Conn
	var err error
	if server != "" {
		c, err = dialServer(ctx, server)
	} else {
		c, err = openCore(ctx)
	}
	if err != nil {
		return nil, err
	}
	keep := false
	defer func() {
		if !keep {
			c.Close()
		}
	}()
	c.SetDeadline(coreDeadline(ctx, method, time.Now()))
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	hello, err := rpc(c, serverGreeting(server))
	if err != nil {
		return nil, err
	}
	if hello.Protocol != 1 || hello.Resources != 1 {
		return nil, errors.New("INCOMPATIBLE_CORE")
	}
	if server == "" && method == "browser.launch" && hello.Latest != "" {
		notice(hello.Version, hello.Latest)
	}
	reply, err := rpc(c, object{"method": method, "id": 1, "params": p})
	if err != nil {
		return nil, err
	}
	if reply.Event == "grant" && auth != nil {
		var target string
		if server != "" {
			target = hello.Host
		}
		grant, err := auth.grant(ctx, reply.Challenge, reply.Build, profile, detached, target)
		if err != nil {
			return nil, err
		}
		reply, err = rpc(c, object{"grant": grant})
		if err != nil {
			return nil, err
		}
	}
	b := new(Instance)
	if reply.ID != 1 || json.Unmarshal(reply.Result, b) != nil || b.PID < 2 {
		return nil, errors.New("INVALID_FRAME")
	}
	if !stop() || ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if method == "browser.close" {
		return b, nil
	}
	if server != "" {
		if err := routeServer(b, server); err != nil {
			return nil, err
		}
	}
	if detached {
		closeParams := object{"profile": p["profile"], "root": p["root"], "pid": b.PID, "wsEndpoint": b.WSEndpoint}
		b.stop = func() error {
			if server != "" {
				delete(closeParams, "root")
			}
			_, err := requestAt(context.Background(), "browser.close", closeParams, nil, "", true, server)
			return err
		}
	} else {
		c.SetDeadline(time.Time{})
		b.stop = func() error {
			defer c.Close()
			c.SetDeadline(time.Now().Add(30 * time.Second))
			reply, err := rpc(c, object{"method": "browser.close", "id": 2})
			if err != nil {
				return err
			}
			if reply.Event != "browser.exited" && reply.ID != 2 {
				return errors.New("INVALID_FRAME")
			}
			return nil
		}
		keep = true
	}
	return b, nil
}

func coreLaunch(ctx context.Context, o Options, selection runtimeSelection, dir string, auth *authorization) (*Instance, error) {
	stable := object{}
	if o.Platform != "" {
		stable["platform"] = o.Platform
	}
	req := object{"stableOptions": stable, "runtime": object{}, "observation": object{}}
	params := object{"headless": !o.Headed, "executable": selection.executable, "request": req, "authorized": auth != nil}
	profile := "-"
	if o.Profile != "" {
		profile = filepath.Base(dir)
		params["root"] = filepath.Dir(dir)
		params["profile"] = o.Profile
		req["profileId"] = profile
		if o.Detached {
			req["detached"] = true
		}
	}
	if o.CoreURL != "" {
		delete(params, "root")
		delete(params, "executable")
		if o.Profile != "" {
			profile = fmt.Sprintf("%x", sha256.Sum256([]byte(norm.NFC.String(o.Profile))))
			req["profileId"] = profile
		}
	}
	b, err := requestAt(ctx, "browser.launch", params, auth, profile, o.Detached, o.CoreURL)
	if err != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return b, err
}
