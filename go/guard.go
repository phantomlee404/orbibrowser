package orbibrowser

import (
	"errors"
	"fmt"
	"os"
	"time"
)

// Keep the inode stable across writers. Byte 0 is locked and byte 1 reports
// 1 + percent (zero means idle). Never infer ownership from the file contents.
type cacheGuard struct {
	file   *os.File
	shared bool
}

func acquireGuard(path, label string, shared, background, kernel bool) (*cacheGuard, error) {
	timeout, timeoutCode, invalid := 630*time.Second, "FONT_SYNC_TIMEOUT", "INVALID_FONT_ROOT"
	if kernel {
		timeout, timeoutCode, invalid = kernelDownloadMax+330*time.Second, "KERNEL_INSTALL_TIMEOUT", "INVALID_KERNEL_CACHE"
	}
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		return nil, errors.New(invalid)
	} else if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0600)
	if err != nil {
		return nil, err
	}
	owned := false
	defer func() {
		if !owned {
			file.Close()
		}
	}()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || !singleLink(file, info) {
		return nil, errors.New(invalid)
	}
	guard := &cacheGuard{file, shared}
	deadline := time.Now().Add(timeout)
	last := -1
	for {
		acquired, err := tryCacheLock(file, shared)
		if err != nil {
			return nil, err
		}
		if acquired {
			owned = true
			if !shared {
				guard.publish(0)
			}
			return guard, nil
		}
		if background {
			return nil, nil
		}
		var status [1]byte
		if n, _ := file.ReadAt(status[:], 1); n == 1 && status[0] >= 1 && status[0] <= 101 {
			percent := int(status[0]) - 1
			if percent != last {
				if last < 0 || percent/10 != last/10 {
					stage(fmt.Sprintf("Shared download: %s %d%%", label, percent))
				}
				deadline = time.Now().Add(timeout)
				last = percent
			}
		}
		if time.Now().After(deadline) {
			return nil, errors.New(timeoutCode)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func (g *cacheGuard) publish(status byte) {
	_, _ = g.file.WriteAt([]byte{status}, 1)
}

func (g *cacheGuard) release() {
	if !g.shared {
		g.publish(0)
	}
	g.file.Close()
}
