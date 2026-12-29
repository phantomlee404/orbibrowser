package orbibrowser

import (
	"archive/zip"
	"context"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"time"
)

// KernelOptions selects a published kernel bundle for InstallKernel.
type KernelOptions struct {
	BrowserVersion string
	ReleaseChannel string
}

var kernelDirectoryPattern = regexp.MustCompile(`^(.*)-(\d+(?:\.\d+){4})-([0-9a-f]{16})$`)

func linuxCacheBase() (string, error) {
	if base := os.Getenv("XDG_CACHE_HOME"); filepath.IsAbs(base) {
		return base, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cache"), nil
}

func kernelCacheRoot() (string, error) {
	root := os.Getenv("ORBI_CACHE_ROOT")
	if root == "" {
		switch runtime.GOOS {
		case "windows":
			root = filepath.Join(os.Getenv("LOCALAPPDATA"), "OrbiBrowser", "Cache")
		case "linux":
			base, err := linuxCacheBase()
			if err != nil {
				return "", err
			}
			root = filepath.Join(base, "OrbiBrowser")
		default:
			home, err := os.UserHomeDir()
			if err != nil {
				return "", err
			}
			root = filepath.Join(home, "Library", "Caches", "OrbiBrowser")
		}
	}
	if !filepath.IsAbs(root) || strings.Contains(filepath.ToSlash(root)+"/", "/../") {
		return "", errors.New("INVALID_KERNEL_CACHE")
	}
	kernels := filepath.Join(root, "kernels")
	if err := os.MkdirAll(kernels, 0700); err != nil {
		return "", errors.New("INVALID_KERNEL_CACHE")
	}
	for _, path := range []string{root, kernels} {
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return "", errors.New("INVALID_KERNEL_CACHE")
		}
	}
	return kernels, nil
}

func kernelExecutable(dir string, item releaseItem) (string, error) {
	exe := filepath.Join(dir, filepath.FromSlash(item.Executable))
	info, err := os.Lstat(exe)
	if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return "", errors.New("INVALID_KERNEL_EXECUTABLE")
	}
	realDir, err1 := filepath.EvalSymlinks(dir)
	realExe, err2 := filepath.EvalSymlinks(exe)
	if err1 != nil || err2 != nil || realExe != filepath.Join(realDir, filepath.FromSlash(item.Executable)) {
		return "", errors.New("INVALID_KERNEL_EXECUTABLE")
	}
	if runtime.GOOS != "windows" && info.Mode()&0100 == 0 {
		return "", errors.New("INVALID_KERNEL_EXECUTABLE")
	}
	digest, err := digestFile(exe)
	if err != nil || digest != item.ExecutableSHA256 {
		return "", errors.New("INVALID_KERNEL_EXECUTABLE")
	}
	return exe, nil
}

func kernelDirName(host string, item releaseItem) string {
	return host + "-" + item.Version + "-" + item.SHA256[:16]
}

// Respect pending installs from older SDKs; native locks never expire by age.
func waitLegacyKernel(dir string) error {
	lock := dir + ".install-lock"
	deadline := time.Now().Add(930 * time.Second)
	for {
		info, err := os.Lstat(lock)
		if os.IsNotExist(err) {
			return nil
		}
		if err != nil || !info.IsDir() {
			return errors.New("INVALID_KERNEL_CACHE")
		}
		if time.Now().After(deadline) {
			return errors.New("KERNEL_INSTALL_TIMEOUT")
		}
		if time.Since(info.ModTime()) > 15*time.Minute {
			entries, err := os.ReadDir(lock)
			if os.IsNotExist(err) {
				continue
			}
			if err != nil || len(entries) > 1 || (len(entries) == 1 && !validHexLower(entries[0].Name(), 32)) {
				return errors.New("INVALID_KERNEL_CACHE")
			}
			current, err := os.Lstat(lock)
			if err != nil || !os.SameFile(info, current) || !current.ModTime().Equal(info.ModTime()) {
				continue
			}
			if len(entries) == 1 {
				if err := os.Remove(filepath.Join(lock, entries[0].Name())); err != nil && !os.IsNotExist(err) {
					return err
				}
			}
			if err := os.Remove(lock); err != nil && !os.IsNotExist(err) {
				return err
			}
			continue
		}
		time.Sleep(150 * time.Millisecond)
	}
}

func cleanupKernels(kernels, protectedName string) {
	entries, err := os.ReadDir(kernels)
	if err != nil {
		return
	}
	type entry struct {
		name    string
		version string
	}
	host, _ := releaseHost()
	var found []entry
	for _, item := range entries {
		match := kernelDirectoryPattern.FindStringSubmatch(item.Name())
		if match == nil || match[1] != host || !item.IsDir() {
			continue
		}
		found = append(found, entry{item.Name(), match[2]})
	}
	byMajor := map[string]map[string]bool{}
	for _, item := range found {
		major := strings.SplitN(item.version, ".", 2)[0]
		if byMajor[major] == nil {
			byMajor[major] = map[string]bool{}
		}
		byMajor[major][item.version] = true
	}
	keep := map[string]bool{}
	for _, versions := range byMajor {
		var ordered []string
		for version := range versions {
			ordered = append(ordered, version)
		}
		sort.Slice(ordered, func(i, j int) bool {
			return compareKernelVersions(ordered[i], ordered[j]) > 0
		})
		for i := 0; i < len(ordered) && i < 2; i++ {
			keep[ordered[i]] = true
		}
	}
	for _, item := range found {
		if keep[item.version] || item.name == protectedName {
			continue
		}
		_ = os.RemoveAll(filepath.Join(kernels, item.name))
	}
}

const (
	kernelDownloadMax  = time.Hour
	kernelDownloadIdle = 2 * time.Minute
)

// Observe actual reads rather than file sizes or rounded progress percentages.
type kernelActivity struct {
	timer *time.Timer
	idle  time.Duration
}

func (a kernelActivity) Write(data []byte) (int, error) {
	if len(data) > 0 {
		a.timer.Reset(a.idle)
	}
	return len(data), nil
}

func downloadKernelArchive(item releaseItem, destination string, progress *downloadProgress) error {
	return transferKernelArchive(item, destination, progress, kernelDownloadIdle, kernelDownloadMax)
}

func transferKernelArchive(item releaseItem, destination string, progress *downloadProgress, idle, total time.Duration) error {
	ctx, cancel := context.WithTimeout(context.Background(), total)
	timer := time.AfterFunc(idle, cancel)
	defer timer.Stop()
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, item.URL, nil)
	if err != nil {
		return errors.New("KERNEL_DOWNLOAD_FAILED")
	}
	client := http.Client{CheckRedirect: noReleaseRedirect}
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		if resp != nil {
			resp.Body.Close()
		}
		return errors.New("KERNEL_DOWNLOAD_FAILED")
	}
	defer resp.Body.Close()
	file, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
	if err != nil {
		return errors.New("KERNEL_DOWNLOAD_FAILED")
	}
	body := io.TeeReader(io.LimitReader(resp.Body, item.Bytes+1), kernelActivity{timer, idle})
	written, copyErr := io.Copy(file, progress.reader(body))
	timer.Stop()
	closeErr := file.Close()
	if ctx.Err() != nil {
		return errors.New("KERNEL_DOWNLOAD_FAILED")
	}
	if copyErr != nil || closeErr != nil || written != item.Bytes {
		return errors.New("INVALID_KERNEL_ARCHIVE")
	}
	stage("Verifying kernel archive")
	digest, err := digestFile(destination)
	if err != nil || digest != item.SHA256 {
		return errors.New("INVALID_KERNEL_ARCHIVE")
	}
	return nil
}

func validArchiveName(name string) bool {
	return fs.ValidPath(name) && name != "." && !strings.ContainsAny(name, "\\:\x00") && filepath.IsLocal(filepath.FromSlash(name))
}

// macOS framework bundles require relative symlinks and Apple metadata. Check
// the ZIP paths before handing the verified archive to the system extractor.
func extractMacArchive(files []*zip.File, archive, destination string) error {
	links := make(map[string]bool)
	for _, file := range files {
		name := strings.TrimSuffix(file.Name, "/")
		if !validArchiveName(name) {
			return errors.New("INVALID_KERNEL_ARCHIVE")
		}
		if file.Mode()&os.ModeSymlink == 0 {
			if !file.Mode().IsRegular() && !file.Mode().IsDir() {
				return errors.New("INVALID_KERNEL_ARCHIVE")
			}
			continue
		}
		in, err := file.Open()
		if err != nil {
			return errors.New("INVALID_KERNEL_ARCHIVE")
		}
		data, err := io.ReadAll(io.LimitReader(in, 4097))
		in.Close()
		target := string(data)
		if err != nil || len(data) == 0 || len(data) > 4096 || strings.ContainsAny(target, "\\:\x00") ||
			filepath.IsAbs(target) || !filepath.IsLocal(filepath.Join(filepath.Dir(name), target)) {
			return errors.New("INVALID_KERNEL_ARCHIVE")
		}
		links[strings.ToLower(name)] = true
	}
	// Never extract a member through a link defined by another member.
	for _, file := range files {
		for dir := filepath.Dir(strings.ToLower(strings.TrimSuffix(file.Name, "/"))); dir != "."; dir = filepath.Dir(dir) {
			if links[dir] {
				return errors.New("INVALID_KERNEL_ARCHIVE")
			}
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 240*time.Second)
	defer cancel()
	if err := exec.CommandContext(ctx, "/usr/bin/ditto", "-x", "-k", archive, destination).Run(); err != nil {
		return errors.New("INVALID_KERNEL_ARCHIVE")
	}
	return nil
}

func extractKernelArchive(archive, destination, executable string) error {
	reader, err := zip.OpenReader(archive)
	if err != nil {
		return errors.New("INVALID_KERNEL_ARCHIVE")
	}
	defer reader.Close()
	if err := os.MkdirAll(destination, 0700); err != nil {
		return errors.New("INVALID_KERNEL_ARCHIVE")
	}
	if runtime.GOOS == "darwin" {
		return extractMacArchive(reader.File, archive, destination)
	}
	return extractPortableArchive(reader.File, destination, executable)
}

func extractPortableArchive(files []*zip.File, destination, executable string) error {
	for _, file := range files {
		name := strings.TrimSuffix(file.Name, "/")
		if !validArchiveName(name) || (!file.Mode().IsRegular() && !file.Mode().IsDir()) {
			return errors.New("INVALID_KERNEL_ARCHIVE")
		}
		target := filepath.Join(destination, filepath.FromSlash(name))
		if file.FileInfo().IsDir() {
			if err := os.MkdirAll(target, 0700); err != nil {
				return errors.New("INVALID_KERNEL_ARCHIVE")
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			return errors.New("INVALID_KERNEL_ARCHIVE")
		}
		mode := os.FileMode(0600)
		if name == executable || (runtime.GOOS != "windows" && file.Mode().Perm()&0111 != 0) {
			mode = 0700
		}
		in, err := file.Open()
		if err != nil {
			return errors.New("INVALID_KERNEL_ARCHIVE")
		}
		out, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
		if err != nil {
			in.Close()
			return errors.New("INVALID_KERNEL_ARCHIVE")
		}
		written, copyErr := io.Copy(out, io.LimitReader(in, (2<<30)+1))
		closeIn := in.Close()
		closeOut := out.Close()
		if copyErr != nil || closeIn != nil || closeOut != nil || written > 2<<30 || uint64(written) != file.UncompressedSize64 {
			return errors.New("INVALID_KERNEL_ARCHIVE")
		}
	}
	return nil
}

func installKernelItem(item releaseItem) (string, error) {
	host, err := releaseHost()
	if err != nil {
		return "", err
	}
	kernels, err := kernelCacheRoot()
	if err != nil {
		return "", err
	}
	name := kernelDirName(host, item)
	dir := filepath.Join(kernels, name)
	if _, err := os.Lstat(dir); err == nil {
		exe, err := kernelExecutable(dir, item)
		if err != nil {
			return "", err
		}
		cleanupKernels(kernels, name)
		return exe, nil
	}
	label := "kernel " + item.Version + " (" + host + ")"
	guard, err := acquireGuard(filepath.Join(filepath.Dir(kernels), "."+name+".guard"), label, false, false, true)
	if err != nil {
		return "", err
	}
	defer guard.release()
	if err := waitLegacyKernel(dir); err != nil {
		return "", err
	}
	if _, err := os.Lstat(dir); err == nil {
		exe, err := kernelExecutable(dir, item)
		if err != nil {
			return "", err
		}
		cleanupKernels(kernels, name)
		return exe, nil
	}
	staging, err := os.MkdirTemp(kernels, ".install-")
	if err != nil {
		return "", errors.New("INVALID_KERNEL_CACHE")
	}
	defer os.RemoveAll(staging)
	archive := filepath.Join(staging, "kernel.zip")
	bundle := filepath.Join(staging, "bundle")
	progress := newProgress(label, item.Bytes, guard, false)
	defer progress.closeLine()
	if err := downloadKernelArchive(item, archive, progress); err != nil {
		return "", err
	}
	stage("Extracting kernel")
	if err := extractKernelArchive(archive, bundle, item.Executable); err != nil {
		return "", err
	}
	if _, err := kernelExecutable(bundle, item); err != nil {
		return "", err
	}
	if err := os.Rename(bundle, dir); err != nil {
		if _, statErr := os.Lstat(dir); statErr != nil {
			return "", err
		}
	}
	exe, err := kernelExecutable(dir, item)
	if err != nil {
		return "", err
	}
	cleanupKernels(kernels, name)
	stage("Kernel ready")
	return exe, nil
}

func installRelease(browserVersion, releaseChannel string) (string, releaseItem, error) {
	item, err := selectRelease(browserVersion, releaseChannel)
	if err != nil {
		return "", item, err
	}
	exe, err := installKernelItem(item)
	return exe, item, err
}

// InstallKernel downloads and verifies a published kernel bundle, returning
// its executable path. It keeps the latest two patches per major line.
func InstallKernel(options ...KernelOptions) (string, error) {
	if len(options) > 1 {
		return "", errors.New("INVALID_OPTIONS")
	}
	var option KernelOptions
	if len(options) == 1 {
		option = options[0]
	}
	exe, _, err := installRelease(option.BrowserVersion, option.ReleaseChannel)
	return exe, err
}
