package orbibrowser

import (
	"os"

	"golang.org/x/sys/unix"
)

func tryCacheLock(file *os.File, shared bool) (bool, error) {
	lock := unix.Flock_t{Type: unix.F_WRLCK, Len: 1}
	if shared {
		lock.Type = unix.F_RDLCK
	}
	err := unix.FcntlFlock(file.Fd(), unix.F_OFD_SETLK, &lock)
	if err == unix.EAGAIN || err == unix.EACCES {
		return false, nil
	}
	return err == nil, err
}
