//go:build linux

package terminal

import (
	"errors"
	"os"
	"os/exec"
	"strconv"

	"golang.org/x/sys/unix"
)

// Interactive jobs can occupy separate process groups. Hangup alone does not
// reliably terminate background jobs, especially when the shell exits on its
// own. Hold the shell's unreaped PID/SID while visiting its live members, and
// signal only a pinned process rechecked as belonging to this session. Never
// chase descendants which have deliberately detached into another session.
func waitShell(cmd *exec.Cmd) {
	sid := cmd.Process.Pid
	var info unix.Siginfo
	var err error
	for {
		err = unix.Waitid(unix.P_PID, sid, &info, unix.WEXITED|unix.WNOWAIT, nil)
		if !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err == nil {
		finishSessionJobs(sid)
	}
	_ = cmd.Wait()
}
func finishSessionJobs(sid int) {
	d, err := os.Open("/proc")
	if err != nil {
		return
	}
	defer d.Close()
	for {
		names, err := d.Readdirnames(128)
		for _, name := range names {
			pid, e := strconv.Atoi(name)
			if e != nil || pid <= 1 || pid == sid {
				continue
			}
			if id, e := unix.Getsid(pid); e != nil || id != sid {
				continue
			}
			fd, e := unix.PidfdOpen(pid, 0)
			if e != nil {
				continue
			}
			if id, e := unix.Getsid(pid); e == nil && id == sid {
				_ = unix.PidfdSendSignal(fd, unix.SIGKILL, nil, 0)
			}
			_ = unix.Close(fd)
		}
		if err != nil {
			return
		}
	}
}
