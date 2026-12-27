package orbibrowser

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"time"

	"github.com/gorilla/websocket"
)

var (
	portFile       = regexp.MustCompile(`^([1-9]\d{0,4})\r?\n(/devtools/browser/[a-f0-9-]{36})\s*$`)
	mismatch       = errors.New("CDP_ENDPOINT_MISMATCH")
	invalidSession = errors.New("INVALID_CDP_SESSION")
)

func readSmall(path string, max int64) ([]byte, error) {
	st, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || st.Size() > max {
		return nil, invalidSession
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(st, opened) {
		return nil, invalidSession
	}
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	if int64(len(b)) > max {
		return nil, invalidSession
	}
	return b, err
}

func endpoint(ctx context.Context, dir string, pid int) (*Instance, error) {
	data, err := readSmall(filepath.Join(dir, "DevToolsActivePort"), 128)
	if err != nil {
		return nil, err
	}
	match := portFile.FindStringSubmatch(string(data))
	if match == nil {
		return nil, mismatch
	}
	port, _ := strconv.Atoi(match[1])
	if port > 65535 {
		return nil, mismatch
	}
	addr := "127.0.0.1:" + match[1]
	b := &Instance{PID: pid, Port: port, CDPURL: "http://" + addr, WSEndpoint: "ws://" + addr + match[2]}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", b.CDPURL+"/json/version", nil)
	if err != nil {
		return nil, err
	}
	res, err := direct.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var version struct{ WebSocketDebuggerURL string }
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 65536)).Decode(&version) != nil || version.WebSocketDebuggerURL != b.WSEndpoint {
		return nil, mismatch
	}
	return b, nil
}

func ready(ctx context.Context, dir string, pid int, done <-chan struct{}) (*Instance, error) {
	tick := time.NewTicker(40 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-done:
			return nil, errors.New("BROWSER_DISCONNECTED")
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-tick.C:
			b, err := endpoint(ctx, dir, pid)
			if err == nil {
				if err = control(ctx, b, false); err != nil {
					if ctx.Err() != nil {
						return nil, ctx.Err()
					}
					return nil, err
				}
				return b, nil
			}
			if errors.Is(err, invalidSession) {
				return nil, err
			}
		}
	}
}

func verifyRecord(dir string, b *Instance) error {
	data, err := readSmall(filepath.Join(dir, ".orbi-session"), 1024)
	if err != nil {
		return err
	}
	var r struct {
		PID, Port                     int
		ProfileID, CDPURL, WSEndpoint string
	}
	if json.Unmarshal(data, &r) != nil || r.ProfileID != filepath.Base(dir) || r.PID <= 1 {
		return invalidSession
	}
	if r.Port != b.Port || r.CDPURL != b.CDPURL || r.WSEndpoint != b.WSEndpoint {
		return mismatch
	}
	if b.PID != 0 && r.PID != b.PID {
		return errors.New("PROCESS_MISMATCH")
	}
	b.PID = r.PID
	return nil
}

// Connect reconnects to a live detached profile, including one launched
// by Python or JavaScript. It never launches a replacement browser.
func Connect(profile string) (*Instance, error) {
	dir, err := profilePath(profile, false)
	if err != nil {
		return nil, err
	}
	b, err := endpoint(context.Background(), dir, 0)
	if err != nil {
		return nil, err
	}
	if err = verifyRecord(dir, b); err != nil {
		return nil, err
	}
	if err = control(context.Background(), b, false); err != nil {
		return nil, err
	}
	b.stop = func() error { return control(context.Background(), b, true) }
	return b, nil
}

func control(ctx context.Context, b *Instance, closeBrowser bool) error {
	dialer := websocket.Dialer{HandshakeTimeout: 5 * time.Second}
	conn, _, err := dialer.DialContext(ctx, b.WSEndpoint, nil)
	if err != nil {
		return err
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	conn.SetReadLimit(1 << 20)
	deadline := time.Now().Add(5 * time.Second)
	conn.SetWriteDeadline(deadline)
	conn.SetReadDeadline(deadline)
	send := func(id int, method string, out any) error {
		if err := conn.WriteJSON(object{"id": id, "method": method}); err != nil {
			return err
		}
		for {
			var reply struct {
				ID     int
				Result json.RawMessage
			}
			if err := conn.ReadJSON(&reply); err != nil {
				return err
			}
			if reply.ID == 0 {
				continue
			}
			if reply.ID != id || len(reply.Result) == 0 {
				return fmt.Errorf("invalid CDP reply to %s", method)
			}
			return json.Unmarshal(reply.Result, out)
		}
	}
	var result struct {
		ProcessInfo []struct {
			ID   int
			Type string
		}
	}
	if err = send(1, "SystemInfo.getProcessInfo", &result); err != nil {
		return err
	}
	for _, p := range result.ProcessInfo {
		if p.Type == "browser" && p.ID == b.PID {
			if !closeBrowser {
				return nil
			}
			if err = send(2, "Browser.close", &struct{}{}); err != nil {
				return err
			}
			for {
				_, _, err = conn.ReadMessage()
				if websocket.IsCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway, websocket.CloseAbnormalClosure) {
					return nil
				}
				if err != nil {
					return err
				}
			}
		}
	}
	return errors.New("PROCESS_MISMATCH")
}
