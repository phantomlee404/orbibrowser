package orbibrowser

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestLaunchHost(t *testing.T) {
	for _, tc := range []struct{ platform, arch, want string }{
		{"darwin", "arm64", "darwin-arm64"},
		{"darwin", "amd64", "darwin-x64"},
		{"linux", "amd64", "linux-x64"},
		{"linux", "arm64", "linux-arm64"},
		{"windows", "amd64", "win32-x64"},
		{"windows", "arm64", ""},
		{"linux", "386", ""},
		{"freebsd", "amd64", ""},
	} {
		if got := launchHost(tc.platform, tc.arch); got != tc.want {
			t.Errorf("launchHost(%q, %q) = %q, want %q", tc.platform, tc.arch, got, tc.want)
		}
	}
}

func TestDefaultLicenseOrigin(t *testing.T) {
	t.Setenv("ORBI_PROFILE_ROOT", filepath.Join(t.TempDir(), "profiles"))
	t.Setenv("ORBI_LICENSE_KEY", "orbi_"+strings.Repeat("c", 64))
	t.Setenv("ORBI_LICENSE_ORIGIN", "")
	if _, err := license(); err == nil || err.Error() != "INVALID_LICENSE_ORIGIN" {
		t.Fatal(err)
	}
	if err := os.Unsetenv("ORBI_LICENSE_ORIGIN"); err != nil {
		t.Fatal(err)
	}
	a, err := license()
	if err != nil || a.origin != "https://api.orbibrowser.com" {
		t.Fatal("wrong default origin", err)
	}
}

func TestAuthorizedChannel(t *testing.T) {
	for _, build := range []string{"152.0.7977.82.1", "159.0.8154.112.1"} {
		t.Run(build, func(t *testing.T) {
			testAuthorizedChannel(t, build)
		})
	}
}

func testAuthorizedChannel(t *testing.T, build string) {
	key := "orbi_" + strings.Repeat("c", 64)
	sig := strings.Repeat("b", 128)
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body object
		if r.URL.Path != "/v2/launch" || r.Header.Get("Authorization") != "Bearer "+key ||
			json.NewDecoder(r.Body).Decode(&body) != nil || body["build"] != build ||
			body["host"] != launchHost(runtime.GOOS, runtime.GOARCH) || body["profileId"] != "-" || body["detached"] != false || len(body) != 6 {
			t.Error("incorrect launch scope")
			w.WriteHeader(400)
			return
		}
		json.NewEncoder(w).Encode(object{"expires": time.Now().Unix() + 60, "signature": sig})
	}))
	defer mock.Close()
	t.Setenv("ORBI_LICENSE_KEY", key)
	t.Setenv("ORBI_LICENSE_ORIGIN", mock.URL)
	t.Setenv("ORBI_PROFILE_ROOT", filepath.Join(t.TempDir(), "profiles"))
	a, err := license()
	if err != nil {
		t.Fatal(err)
	}
	again, err := license()
	if err != nil || again.device != a.device {
		t.Fatal("device changed")
	}
	server, client := net.Pipe()
	defer server.Close()
	defer client.Close()
	client.SetDeadline(time.Now().Add(5 * time.Second))
	result := make(chan error, 1)
	secret := nonce()
	go func() { result <- exchange(context.Background(), server, secret, 42, "", Options{}, a, object{}) }()
	for _, fragment := range []string{secret, "\x2a\x00\x00\x00", strings.Repeat("e", 64), string(byte(len(build))), build} {
		if _, err = io.WriteString(client, fragment); err != nil {
			t.Fatal(err)
		}
	}
	var size uint32
	if err = binary.Read(client, binary.LittleEndian, &size); err != nil || size > 65536 {
		t.Fatal(err)
	}
	data := make([]byte, size)
	if _, err = io.ReadFull(client, data); err != nil {
		t.Fatal(err)
	}
	var frame object
	if json.Unmarshal(data, &frame) != nil || strings.Contains(string(data), key) || frame["grant"].(object)["signature"] != sig {
		t.Fatal("invalid grant frame")
	}
	reply, _ := json.Marshal(object{"version": 2, "browserPid": 42, "status": "published", "requestId": frame["requestId"]})
	binary.Write(client, binary.LittleEndian, uint32(len(reply)))
	client.Write(reply)
	if err = <-result; err != nil {
		t.Fatal(err)
	}
}
