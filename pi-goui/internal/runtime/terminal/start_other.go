//go:build !linux && !darwin && !freebsd && !netbsd && !openbsd && !dragonfly

package terminal

import (
	"errors"
	"os"
)

var errUnavailable = errors.New("PTY is unsupported on this platform")

func Start(string, int, int) (*Session, error) { return nil, errUnavailable }
func resizePTY(*os.File, size) error           { return errUnavailable }
