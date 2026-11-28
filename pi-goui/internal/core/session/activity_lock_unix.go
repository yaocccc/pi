//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package session

import (
	"errors"
	"golang.org/x/sys/unix"
	"os"
)

func tryActivityLock(f *os.File) (bool, error) {
	e := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB)
	if errors.Is(e, unix.EWOULDBLOCK) {
		return true, nil
	}
	return false, e
}
