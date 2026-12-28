package orbibrowser

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"time"
)

type object = map[string]any

var (
	badChannel     = errors.New("LAUNCH_CHANNEL_FAILED")
	invalidGrant   = errors.New("INVALID_GRANT")
	unavailable    = errors.New("LICENSE_UNAVAILABLE")
	validKey       = regexp.MustCompile(`^orbi_[a-f0-9]{64}$`)
	validID        = regexp.MustCompile(`^[a-f0-9]{32}$`)
	validOrigin    = regexp.MustCompile(`^(?:https://[a-zA-Z0-9.-]+|http://127\.0\.0\.1)(?::([1-9]\d{0,4}))?$`)
	validChallenge = regexp.MustCompile(`^[a-f0-9]{64}$`)
	validBuild     = regexp.MustCompile(`^\d+(?:\.\d+){4}$`)
	validSignature = regexp.MustCompile(`^[a-f0-9]{128}$`)
	validError     = regexp.MustCompile(`^[A-Z_]{1,64}$`)
	// No environment proxy or redirects for license credentials or local CDP.
	direct = &http.Client{Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
)

type authorization struct{ origin, key, device string }

func license() (*authorization, error) {
	key, ok := os.LookupEnv("ORBI_LICENSE_KEY")
	if !ok {
		return nil, nil
	} // unsigned development kernels only
	if !validKey.MatchString(key) {
		return nil, errors.New("INVALID_LICENSE")
	}
	origin, configured := os.LookupEnv("ORBI_LICENSE_ORIGIN")
	if !configured {
		origin = "https://api.orbibrowser.com"
	}
	m := validOrigin.FindStringSubmatch(origin)
	if m == nil {
		return nil, errors.New("INVALID_LICENSE_ORIGIN")
	}
	if port, _ := strconv.Atoi(m[1]); port > 65535 || (origin == "http://127.0.0.1") {
		return nil, errors.New("INVALID_LICENSE_ORIGIN")
	}
	root, err := profileRoot(true)
	if err != nil {
		return nil, err
	}
	file := filepath.Join(root, ".orbi-device")
	if _, err = os.Lstat(file); os.IsNotExist(err) {
		tmp := file + "." + nonce()
		f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return nil, err
		}
		defer os.Remove(tmp)
		_, err = f.WriteString(nonce())
		closeErr := f.Close()
		if err != nil {
			return nil, err
		}
		if closeErr != nil {
			return nil, closeErr
		}
		if err = os.Link(tmp, file); err != nil && !os.IsExist(err) {
			return nil, err
		}
	}
	data, err := readSmall(file, 32)
	if err != nil || !validID.Match(data) {
		return nil, errors.New("INVALID_INSTALLATION")
	}
	return &authorization{origin, key, string(data)}, nil
}

// A supported native launch host does not imply managed archive availability.
func launchHost(platform, arch string) string {
	return map[string]string{
		"darwin/arm64":  "darwin-arm64",
		"darwin/amd64":  "darwin-x64",
		"linux/amd64":   "linux-x64",
		"linux/arm64":   "linux-arm64",
		"windows/amd64": "win32-x64",
	}[platform+"/"+arch]
}

func (a *authorization) grant(ctx context.Context, challenge, build, profile string, detached bool) (object, error) {
	if !validChallenge.MatchString(challenge) || !validBuild.MatchString(build) {
		return nil, invalidGrant
	}
	ctx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	host := launchHost(runtime.GOOS, runtime.GOARCH)
	if host == "" {
		return nil, errors.New("UNSUPPORTED_HOST")
	}
	data, _ := json.Marshal(object{"challenge": challenge, "build": build, "host": host, "device": a.device, "profileId": profile, "detached": detached})
	req, err := http.NewRequestWithContext(ctx, "POST", a.origin+"/v2/launch", bytes.NewReader(data))
	if err != nil {
		return nil, unavailable
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+a.key)
	resp, err := direct.Do(req)
	if err != nil {
		return nil, unavailable
	}
	defer resp.Body.Close()
	var reply struct {
		Signature, Error string
		Expires          int64
	}
	data, err = io.ReadAll(io.LimitReader(resp.Body, 4097))
	if err != nil || len(data) > 4096 || json.Unmarshal(data, &reply) != nil {
		return nil, unavailable
	}
	if resp.StatusCode != 200 {
		switch reply.Error {
		case "INVALID_LICENSE", "SUBSCRIPTION_INACTIVE", "ACCOUNT_SUSPENDED", "CONCURRENCY_LIMIT", "INVALID_SCOPE":
			return nil, errors.New(reply.Error)
		default:
			return nil, unavailable
		}
	}
	if !validSignature.MatchString(reply.Signature) || reply.Expires <= 0 {
		return nil, invalidGrant
	}
	return object{"device": a.device, "origin": a.origin, "viaProxy": false, "expires": reply.Expires, "signature": reply.Signature}, nil
}

func exchange(ctx context.Context, c net.Conn, secret string, pid int, dir string, o Options, auth *authorization, stableOptions object) error {
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	c.SetDeadline(time.Now().Add(15 * time.Second))
	var hello [36]byte
	if _, err := io.ReadFull(c, hello[:]); err != nil || subtle.ConstantTimeCompare(hello[:32], []byte(secret)) != 1 {
		return badChannel
	}
	if int(binary.LittleEndian.Uint32(hello[32:])) != pid {
		return errors.New("PROCESS_MISMATCH")
	}
	id := nonce()
	body := object{"version": 2, "mode": "ephemeral", "op": "launch", "transport": "cdp", "requestId": id,
		"browserPid": pid, "stableOptions": stableOptions, "runtime": object{}, "observation": object{}}
	profile := "-"
	if o.Profile != "" {
		profile = filepath.Base(dir)
		body["profileId"] = profile
		body["mode"] = "persistent"
		if o.Detached {
			body["detached"] = true
		}
	}
	if auth != nil {
		var challenge [65]byte
		if _, err := io.ReadFull(c, challenge[:]); err != nil || challenge[64] > 64 {
			return badChannel
		}
		build := make([]byte, int(challenge[64]))
		if _, err := io.ReadFull(c, build); err != nil {
			return badChannel
		}
		grant, err := auth.grant(ctx, string(challenge[:64]), string(build), profile, o.Detached)
		if err != nil {
			return err
		}
		body["grant"] = grant
	}
	// encoding/json sorts map keys recursively, as required by the v2 reader.
	data, err := json.Marshal(body)
	if err != nil || len(data) > 65536 {
		return badChannel
	}
	var header [4]byte
	binary.LittleEndian.PutUint32(header[:], uint32(len(data)))
	if _, err = c.Write(append(header[:], data...)); err != nil {
		return badChannel
	}
	if _, err = io.ReadFull(c, header[:]); err != nil {
		return badChannel
	}
	n := binary.LittleEndian.Uint32(header[:])
	if n == 0 || n > 65536 {
		return badChannel
	}
	response := make([]byte, n)
	var ack struct {
		Version, BrowserPID     int
		Status, RequestID, Code string
	}
	if _, err = io.ReadFull(c, response); err != nil || json.Unmarshal(response, &ack) != nil || ack.Version != 2 || ack.BrowserPID != pid {
		return badChannel
	}
	if ack.RequestID != "" && ack.RequestID != id {
		return badChannel
	}
	if ack.Status == "error" && validError.MatchString(ack.Code) {
		return errors.New(ack.Code)
	}
	if ack.Status != "published" || ack.RequestID != id {
		return badChannel
	}
	return nil
}
