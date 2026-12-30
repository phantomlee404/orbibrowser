package orbibrowser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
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
	invalidGrant   = errors.New("INVALID_GRANT")
	unavailable    = errors.New("LICENSE_UNAVAILABLE")
	validKey       = regexp.MustCompile(`^orbi_[a-f0-9]{64}$`)
	validID        = regexp.MustCompile(`^[a-f0-9]{32}$`)
	validOrigin    = regexp.MustCompile(`^(?:https://[a-zA-Z0-9.-]+|http://127\.0\.0\.1)(?::([1-9]\d{0,4}))?$`)
	validChallenge = regexp.MustCompile(`^[a-f0-9]{64}$`)
	validBuild     = regexp.MustCompile(`^\d+(?:\.\d+){4}$`)
	validSignature = regexp.MustCompile(`^[a-f0-9]{128}$`)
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

func (a *authorization) grant(ctx context.Context, challenge, build, profile string, detached bool, target ...string) (object, error) {
	if !validChallenge.MatchString(challenge) || !validBuild.MatchString(build) {
		return nil, invalidGrant
	}
	ctx, cancel := context.WithTimeout(ctx, 7*time.Second)
	defer cancel()
	host := launchHost(runtime.GOOS, runtime.GOARCH)
	if len(target) > 0 && target[0] != "" {
		switch target[0] {
		case "linux-arm64", "linux-x64", "darwin-arm64", "darwin-x64", "win32-x64":
			host = target[0]
		default:
			return nil, errors.New("UNSUPPORTED_HOST")
		}
	}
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
