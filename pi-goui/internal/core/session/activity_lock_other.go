//go:build !windows && !linux && !darwin && !freebsd && !netbsd && !openbsd && !dragonfly

package session

import (
	"errors"
	"os"
)

func tryActivityLock(*os.File) (bool, error) {
	return false, errors.New("activity ledger locking unsupported")
}
