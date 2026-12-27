package orbibrowser

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

const environmentFileName = ".orbi-environment.json"

var (
	kernelVersionPattern = regexp.MustCompile(`^\d+(?:\.\d+){4}$`)
	kernelMajorPattern   = regexp.MustCompile(`^\d+$`)
	legacyVersionPattern = regexp.MustCompile(`^(\d+)\.\d+\.\d+\.\d+$`)
)

type Environment struct {
	Version        int    `json:"version"`
	TargetPlatform string `json:"targetPlatform"`
	KernelVersion  string `json:"kernelVersion"`
}

type legacyKernel struct {
	Major   string
	Version string
}

func validTargetPlatform(value string) bool {
	return value == "windows" || value == "macos" || value == "android"
}

func fontPlatform(value string) string {
	switch value {
	case "macos":
		return "mac"
	default:
		return value
	}
}

func defaultTargetPlatform() string {
	if runtime.GOOS == "darwin" {
		return "macos"
	}
	return "windows"
}

func kernelMajor(version string) (string, error) {
	if !kernelVersionPattern.MatchString(version) {
		return "", errors.New("INVALID_KERNEL_VERSION")
	}
	return strings.SplitN(version, ".", 2)[0], nil
}

func validateEnvironment(environment Environment) (Environment, error) {
	if environment.Version != 1 || !validTargetPlatform(environment.TargetPlatform) ||
		!kernelVersionPattern.MatchString(environment.KernelVersion) {
		return Environment{}, errors.New("INVALID_ENVIRONMENT_METADATA")
	}
	return environment, nil
}

func decodeEnvironment(data []byte) (Environment, error) {
	var environment Environment
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&environment); err != nil {
		return Environment{}, errors.New("INVALID_ENVIRONMENT_METADATA")
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return Environment{}, errors.New("INVALID_ENVIRONMENT_METADATA")
	}
	return validateEnvironment(environment)
}

func readEnvironment(directory string) (*Environment, error) {
	path := filepath.Join(directory, environmentFileName)
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() <= 0 || info.Size() > 4096 {
		return nil, errors.New("INVALID_ENVIRONMENT_METADATA")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, errors.New("INVALID_ENVIRONMENT_METADATA")
	}
	environment, err := decodeEnvironment(data)
	if err != nil {
		return nil, err
	}
	return &environment, nil
}

func writeEnvironment(directory string, environment Environment) (Environment, error) {
	value, err := validateEnvironment(environment)
	if err != nil {
		return Environment{}, err
	}
	if err = os.MkdirAll(directory, 0700); err != nil {
		return Environment{}, errors.New("INVALID_PROFILE_DIRECTORY")
	}
	info, err := os.Lstat(directory)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return Environment{}, errors.New("INVALID_PROFILE_DIRECTORY")
	}
	entries, err := os.ReadDir(directory)
	if err == nil {
		for _, entry := range entries {
			if strings.HasPrefix(entry.Name(), environmentFileName+".") && strings.HasSuffix(entry.Name(), ".tmp") {
				os.Remove(filepath.Join(directory, entry.Name()))
			}
		}
	}
	target := filepath.Join(directory, environmentFileName)
	if existing, err := os.Lstat(target); err == nil {
		if !existing.Mode().IsRegular() || existing.Mode()&os.ModeSymlink != 0 {
			return Environment{}, errors.New("INVALID_ENVIRONMENT_METADATA")
		}
	}
	data, err := json.Marshal(value)
	if err != nil {
		return Environment{}, err
	}
	temp := filepath.Join(directory, environmentFileName+"."+nonce()+".tmp")
	file, err := os.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return Environment{}, err
	}
	_, writeErr := file.Write(data)
	closeErr := file.Close()
	if writeErr != nil || closeErr != nil {
		os.Remove(temp)
		if writeErr != nil {
			return Environment{}, writeErr
		}
		return Environment{}, closeErr
	}
	if err = os.Rename(temp, target); err != nil {
		os.Remove(temp)
		return Environment{}, err
	}
	return value, nil
}

func identityTargetPlatform(directory string) (string, error) {
	path := filepath.Join(directory, ".orbi-identity")
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() <= 64 || info.Size() > 65536 {
		return "", errors.New("PROFILE_IDENTITY_INVALID")
	}
	data, err := os.ReadFile(path)
	if err != nil || len(data) <= 64 {
		return "", errors.New("PROFILE_IDENTITY_INVALID")
	}
	digest := data[:64]
	body := data[64:]
	sum := sha256.Sum256(body)
	if !validHexLower(string(digest), 64) || hex.EncodeToString(sum[:]) != string(digest) {
		return "", errors.New("PROFILE_IDENTITY_INVALID")
	}
	var record struct {
		StableOptions struct {
			Platform string `json:"platform"`
		} `json:"stableOptions"`
	}
	if json.Unmarshal(body, &record) != nil {
		return "", errors.New("PROFILE_IDENTITY_INVALID")
	}
	if validTargetPlatform(record.StableOptions.Platform) {
		return record.StableOptions.Platform, nil
	}
	return "", nil
}

// legacyKernelVersion distinguishes no identity (exists=false) from an
// identity without a usable Last Version file (exists=true, value=nil).
func legacyKernelVersion(directory string) (value *legacyKernel, exists bool) {
	if _, err := os.Lstat(filepath.Join(directory, ".orbi-identity")); err != nil {
		return nil, false
	}
	data, err := readSmall(filepath.Join(directory, "Last Version"), 64)
	if err != nil {
		return nil, true
	}
	match := legacyVersionPattern.FindStringSubmatch(strings.TrimSpace(string(data)))
	if match == nil {
		return nil, true
	}
	return &legacyKernel{Major: match[1], Version: match[0]}, true
}

func kernelMismatch(environmentVersion, requestedVersion, profile string) error {
	if profile == "" {
		profile = "<profile>"
	}
	return errors.New("ENV_KERNEL_MISMATCH: environment kernel " + environmentVersion +
		", requested kernel " + requestedVersion + ". Run \"orbi upgrade " + profile +
		" --kernel " + requestedVersion + "\" before launching.")
}

func validHexLower(value string, size int) bool {
	if len(value) != size {
		return false
	}
	for _, c := range value {
		if !(c >= '0' && c <= '9') && !(c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
