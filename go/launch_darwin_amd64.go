package orbibrowser

import "golang.org/x/sys/unix"

func runningTranslated() bool {
	value, err := unix.SysctlUint32("sysctl.proc_translated")
	return err == nil && value == 1
}
