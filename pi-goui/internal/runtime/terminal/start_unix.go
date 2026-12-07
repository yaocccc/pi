//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package terminal

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

// Start runs the user's interactive shell directly (no sh -c interpolation)
// in cwd. An explicitly configured but invalid SHELL is reported.
func Start(cwd string, w, h int) (*Session, error) {
	shell := os.Getenv("SHELL")
	if shell == "" {
		shell = "/bin/sh"
	}
	cmd := exec.Command(shell, "-i")
	cmd.Dir = cwd
	cmd.Env = append(cmd.Environ(), "TERM=xterm-256color")
	z := dimensions(w, h)
	raw, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: uint16(z.w), Rows: uint16(z.h)})
	if err != nil {
		return nil, fmt.Errorf("start shell: %w", err)
	}
	master, err := pollableMaster(raw)
	_ = raw.Close()
	if err != nil {
		_ = cmd.Process.Kill()
		waitShell(cmd)
		return nil, fmt.Errorf("configure PTY: %w", err)
	}
	return launch(cmd, master, filepath.Base(cmd.Path), z), nil
}

// pty.Open does not promise a pollable master. A blocking read on its raw
// descriptor may outlive Close if a child keeps the slave open. Register a
// nonblocking duplicate with Go's poller before handing it to any worker.
func pollableMaster(raw *os.File) (*os.File, error) {
	fd, err := unix.FcntlInt(raw.Fd(), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	if err = unix.SetNonblock(fd, true); err != nil {
		_ = unix.Close(fd)
		return nil, err
	}
	f := os.NewFile(uintptr(fd), "shell-pty")
	// A platform poller can reject a particular descriptor even when
	// O_NONBLOCK succeeded. Don't start I/O unless Close can interrupt it.
	if err := f.SetDeadline(time.Time{}); err != nil {
		_ = f.Close()
		return nil, err
	}
	return f, nil
}
func resizePTY(f *os.File, z size) error {
	raw, err := f.SyscallConn()
	if err != nil {
		return err
	}
	// Do not call Fd(): that would put a pollable descriptor back in blocking mode.
	var ioerr error
	if err := raw.Control(func(fd uintptr) {
		ioerr = unix.IoctlSetWinsize(int(fd), unix.TIOCSWINSZ, &unix.Winsize{Col: uint16(z.w), Row: uint16(z.h)})
	}); err != nil {
		return err
	}
	return ioerr
}
