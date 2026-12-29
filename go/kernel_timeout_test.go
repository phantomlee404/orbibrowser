package orbibrowser

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

func TestKernelTransferLimits(t *testing.T) {
	if kernelDownloadIdle != 2*time.Minute || kernelDownloadMax != time.Hour {
		t.Fatal("unexpected ZIP transfer limits")
	}
	for _, tc := range []struct {
		name               string
		pause, idle, total time.Duration
		stall              bool
		want               string
	}{
		{"progress", 80 * time.Millisecond, 400 * time.Millisecond, 4 * time.Second, false, ""},
		{"stalled", 0, 200 * time.Millisecond, 3 * time.Second, true, "KERNEL_DOWNLOAD_FAILED"},
		{"hard-cap", 70 * time.Millisecond, time.Second, 300 * time.Millisecond, false, "KERNEL_DOWNLOAD_FAILED"},
		{"digest", 0, time.Second, 3 * time.Second, false, "INVALID_KERNEL_ARCHIVE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const body = "abcdefghij"
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				for i := 0; i < len(body); i++ {
					if _, err := w.Write([]byte{body[i]}); err != nil {
						return
					}
					w.(http.Flusher).Flush()
					if tc.stall {
						<-r.Context().Done()
						return
					}
					select {
					case <-r.Context().Done():
						return
					case <-time.After(tc.pause):
					}
				}
			}))
			defer server.Close()
			item := releaseItem{URL: server.URL, Bytes: int64(len(body)), SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(body)))}
			if tc.name == "digest" {
				item.SHA256 = "wrong"
			}
			start := time.Now()
			err := transferKernelArchive(item, filepath.Join(t.TempDir(), "bundle.zip"), nil, tc.idle, tc.total)
			if tc.stall && time.Since(start) >= tc.total/2 {
				t.Fatal("idle reader waited for the hard cap")
			}
			if (tc.want == "" && err != nil) || (tc.want != "" && (err == nil || err.Error() != tc.want)) {
				t.Fatalf("got %v, want %q", err, tc.want)
			}
		})
	}
}
