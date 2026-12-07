//go:build linux

package terminal

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestShellDoesNotLeaveAttachedBackgroundJob(t *testing.T) {
	for _, natural := range []bool{false, true} {
		t.Run(fmt.Sprint("exit=", natural), func(t *testing.T) {
			s, cwd := shellFixture(t)
			line(s, `sleep 30 & echo $! > jobpid; printf 'job-%s\n' ready`)
			waitText(t, s, "job-ready")
			raw, err := os.ReadFile(filepath.Join(cwd, "jobpid"))
			if err != nil {
				t.Fatal(err)
			}
			pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
			if err != nil {
				t.Fatal(err)
			}
			fd, err := unix.PidfdOpen(pid, 0)
			if err != nil {
				t.Fatalf("pin fixture job: %v", err)
			}
			defer unix.Close(fd)
			defer unix.PidfdSendSignal(fd, unix.SIGKILL, nil, 0)
			if natural {
				line(s, "exit")
			} else {
				s.Close()
			}
			waitEnd(t, s)
			deadline := time.Now().Add(time.Second)
			for time.Now().Before(deadline) {
				n, err := unix.Poll([]unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}, 50)
				if err == nil && n > 0 {
					return
				}
			}
			t.Fatal("background job survived shell")
		})
	}
}
