//go:build windows

package session

import (
	"errors"
	"golang.org/x/sys/windows"
	"os"
)

func tryActivityLock(f *os.File) (bool, error) {
	e := windows.LockFileEx(windows.Handle(f.Fd()), windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, new(windows.Overlapped))
	if errors.Is(e, windows.ERROR_LOCK_VIOLATION) {
		return true, nil
	}
	return false, e
}
