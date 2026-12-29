package orbibrowser

import (
	"cmp"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	releaseBase        = "https://download.orbibrowser.com/kernels/"
	releaseManifestURL = releaseBase + "releases.json"
	manifestLimit      = 2 << 20
)

//go:embed releases.json
var embeddedReleaseManifest []byte

type releaseItem struct {
	Host             string `json:"host"`
	Channel          string `json:"channel"`
	Version          string `json:"version"`
	URL              string `json:"url"`
	Bytes            int64  `json:"bytes"`
	SHA256           string `json:"sha256"`
	Executable       string `json:"executable"`
	ExecutableSHA256 string `json:"executableSha256"`
}

var (
	archiveLabels = map[string]string{
		"darwin-arm64": "mac-arm64", "darwin-x64": "mac-x64",
		"win32-x64": "win-x64", "linux-x64": "linux-x64", "linux-arm64": "linux-arm64",
	}
	releaseManifestPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._ -]*$`)
	errInvalidManifest     = errors.New("INVALID_RELEASE_MANIFEST")
	errManifestUnavailable = errors.New("RELEASE_MANIFEST_UNAVAILABLE")
	errInvalidKernelURL    = errors.New("INVALID_KERNEL_URL")
)

func releaseHost() (string, error) {
	host := launchHost(runtime.GOOS, runtime.GOARCH)
	if host == "" {
		return "", errors.New("UNSUPPORTED_HOST")
	}
	return host, nil
}

// Compare decimal components without machine-sized integer overflow.
func compareKernelVersions(a, b string) int {
	left, right := strings.Split(a, "."), strings.Split(b, ".")
	for i := range left {
		x, y := strings.TrimLeft(left[i], "0"), strings.TrimLeft(right[i], "0")
		if n := cmp.Compare(len(x), len(y)); n != 0 {
			return n
		}
		if n := strings.Compare(x, y); n != 0 {
			return n
		}
	}
	return 0
}

func selectRelease(requested, channel string) (releaseItem, error) {
	host, err := releaseHost()
	if err != nil {
		return releaseItem{}, err
	}
	if channel == "" {
		channel = "stable"
	}
	if (channel != "stable" && channel != "preview") ||
		(requested != "" && !kernelVersionPattern.MatchString(requested) && !kernelMajorPattern.MatchString(requested)) {
		return releaseItem{}, errors.New("INVALID_KERNEL_VERSION")
	}
	override, explicit := os.LookupEnv("ORBI_RELEASE_MANIFEST")
	if explicit && override == "" {
		return releaseItem{}, errInvalidManifest
	}
	items, err := loadReleases(override, embeddedReleaseManifest, nil)
	if err != nil {
		return releaseItem{}, err
	}
	return newestRelease(items, host, channel, requested)
}

func newestRelease(items []releaseItem, host, channel, requested string) (releaseItem, error) {
	var selected releaseItem
	for _, item := range items {
		if item.Host != host || item.Channel != channel {
			continue
		}
		if requested != "" && item.Version != requested && strings.SplitN(item.Version, ".", 2)[0] != requested {
			continue
		}
		if selected.Version == "" || compareKernelVersions(item.Version, selected.Version) > 0 {
			selected = item
		}
	}
	if selected.Version == "" {
		return releaseItem{}, errors.New("KERNEL_NOT_PUBLISHED")
	}
	return selected, nil
}

func noReleaseRedirect(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

func readManifest(r io.Reader) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, manifestLimit+1))
	if len(data) > manifestLimit {
		return nil, errInvalidManifest
	}
	return data, err
}

func fetchManifest(transport http.RoundTripper) ([]byte, error) {
	client := http.Client{Transport: transport, Timeout: 10 * time.Second, CheckRedirect: noReleaseRedirect}
	res, err := client.Get(releaseManifestURL)
	if err == nil && res.StatusCode == http.StatusNotFound {
		res.Body.Close()
		res, err = client.Get(releaseBase + "releases-v1.json")
	}
	if err != nil {
		return nil, errManifestUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode >= 400 {
		return nil, errManifestUnavailable
	}
	if res.StatusCode != http.StatusOK || res.ContentLength > manifestLimit {
		return nil, errInvalidManifest
	}
	data, err := readManifest(res.Body)
	if err != nil && !errors.Is(err, errInvalidManifest) {
		return nil, errManifestUnavailable
	}
	return data, err
}

func loadReleases(override string, fallback []byte, transport http.RoundTripper) ([]releaseItem, error) {
	if override != "" {
		if !filepath.IsAbs(override) {
			return nil, errInvalidManifest
		}
		info, err := os.Stat(override)
		if err != nil || !info.Mode().IsRegular() || info.Size() > manifestLimit {
			return nil, errInvalidManifest
		}
		f, err := os.Open(override)
		if err != nil {
			return nil, errInvalidManifest
		}
		defer f.Close()
		data, err := readManifest(f)
		if err != nil {
			return nil, errInvalidManifest
		}
		return parseReleases(data, true)
	}
	// A malformed or empty publisher response is never an offline signal.
	stage("Checking kernel releases")
	data, err := fetchManifest(transport)
	if errors.Is(err, errManifestUnavailable) {
		items, parseErr := parseReleases(fallback, false)
		if parseErr == nil && len(items) == 0 {
			return nil, err
		}
		return items, parseErr
	}
	if err != nil {
		return nil, err
	}
	return parseReleases(data, false)
}

func parseReleases(data []byte, local bool) ([]releaseItem, error) {
	var manifest struct {
		Version  int           `json:"version"`
		Releases []releaseItem `json:"releases"`
	}
	if len(data) > manifestLimit || !utf8.Valid(data) || json.Unmarshal(data, &manifest) != nil || manifest.Version != 1 || manifest.Releases == nil {
		return nil, errInvalidManifest
	}
	seen := make(map[[3]string]bool)
	for _, item := range manifest.Releases {
		if err := item.validate(local); err != nil {
			return nil, err
		}
		id := [3]string{item.Host, item.Channel, item.Version}
		if seen[id] {
			return nil, errInvalidManifest
		}
		seen[id] = true
	}
	return manifest.Releases, nil
}

func (item releaseItem) validate(local bool) error {
	label := archiveLabels[item.Host]
	if label == "" || (item.Channel != "stable" && item.Channel != "preview") ||
		!kernelVersionPattern.MatchString(item.Version) || !validHexLower(item.SHA256, 64) ||
		!validHexLower(item.ExecutableSHA256, 64) || item.Bytes <= 0 || item.Bytes > 2<<30 {
		return errInvalidManifest
	}
	for _, part := range strings.Split(item.Executable, "/") {
		if !releaseManifestPattern.MatchString(part) || strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
			return errInvalidManifest
		}
	}
	if item.URL == "" {
		return errInvalidManifest
	}
	if !local {
		if item.URL != releaseBase+item.Version+"/OrbiBrowser-"+label+".zip" {
			return errInvalidKernelURL
		}
		return nil
	}
	u, err := url.Parse(item.URL)
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return errInvalidKernelURL
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || n == 0 {
			return errInvalidKernelURL
		}
	}
	loopback := u.Hostname() == "127.0.0.1" || strings.EqualFold(u.Hostname(), "localhost") || u.Hostname() == "::1"
	if u.Scheme != "https" && !(u.Scheme == "http" && loopback) {
		return errInvalidKernelURL
	}
	return nil
}
