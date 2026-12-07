//go:build linux

package runtime

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestDescendantHelper(t *testing.T) {
	if os.Getenv("GOUI_DESCENDANT_TEST") == "" {
		return
	}
	exe, _ := os.Executable()
	cmd := exec.Command(exe, "-test.run=^TestRPCChild$", "--")
	cmd.Env = append(os.Environ(), "GOUI_RPC_TEST_CHILD=blocked")
	if err := cmd.Start(); err != nil {
		os.Exit(5)
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"type": "descendant", "pid": cmd.Process.Pid})
	for {
		time.Sleep(time.Hour)
	}
}
func TestCloseReclaimsDescendants(t *testing.T) {
	t.Setenv("GOUI_DESCENDANT_TEST", "1")
	exe, _ := os.Executable()
	c, err := Start(Config{NoSession: true, Bin: exe, Args: []string{"-test.run=^TestDescendantHelper$", "--"}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	var pid int
	select {
	case event := <-c.Events():
		var v struct{ PID int }
		if err = json.Unmarshal(event.Data, &v); err != nil {
			t.Fatal(err)
		}
		pid = v.PID
	case <-time.After(5 * time.Second):
		t.Fatal("no descendant event")
	}
	if pid <= 0 {
		t.Fatal("invalid descendant PID")
	}
	if err = c.Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if os.IsNotExist(err) || errors.Is(err, syscall.ESRCH) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		_, suffix, _ := strings.Cut(string(data), ") ")
		if strings.HasPrefix(suffix, "Z ") {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("live descendant after Close")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// descendantFixture starts a process this package does not own, with one child.
func descendantFixture(t *testing.T) (*exec.Cmd, int) {
	t.Helper()
	t.Setenv("GOUI_DESCENDANT_TEST", "1")
	exe, _ := os.Executable()
	parent := exec.Command(exe, "-test.run=^TestDescendantHelper$", "--")
	out, err := parent.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = parent.Start(); err != nil {
		t.Fatal(err)
	}
	var v struct{ PID int }
	t.Cleanup(func() {
		_ = parent.Process.Kill()
		_ = parent.Wait()
		if v.PID > 0 {
			_ = syscall.Kill(v.PID, syscall.SIGKILL)
		}
	})
	if err = json.NewDecoder(out).Decode(&v); err != nil || v.PID <= 0 {
		t.Fatalf("descendant fixture: %+v %v", v, err)
	}
	return parent, v.PID
}

// A reaped launcher's PID can be recycled. Close, however late, must not treat
// the children of whatever now carries that PID as Pi descendants.
func TestCloseSparesRecycledLauncherPID(t *testing.T) {
	unrelated, child := descendantFixture(t)
	c := &Client{cmd: unrelated, stdin: locallyClosedPipe{}, stdout: locallyClosedPipe{}, done: make(chan struct{}), stop: make(chan struct{}), writeDone: make(chan struct{}), closeDone: make(chan struct{})}
	close(c.done) // The launcher this client started was reaped long ago,
	close(c.writeDone)
	c.killOnce.Do(func() {}) // and its group was signalled at that time.
	if err := c.Close(); err != nil {
		t.Fatal(err)
	}
	if !processLive(child) || !processLive(unrelated.Process.Pid) {
		t.Fatal("Close killed the tree of a process that reused the launcher PID")
	}
}

func TestCaptureDescendantsRequiresLauncherIdentity(t *testing.T) {
	parent, child := descendantFixture(t)
	pid := parent.Process.Pid
	birth := processBirth(pid)
	if got, err := captureDescendants(pid, birth); err != nil || got[child] == "" {
		t.Fatalf("verified launcher lost its descendant: %v %v", got, err)
	}
	for name, stale := range map[string]string{"unknown": "", "recycled": "proc:previous-boot:1"} {
		if got, err := captureDescendants(pid, stale); err == nil || errors.Is(err, errLauncherExited) || len(got) != 0 {
			t.Fatalf("%s launcher identity selected cleanup targets: %v %v", name, got, err)
		}
	}
	_ = parent.Process.Kill()
	_ = parent.Wait()
	if got, err := captureDescendants(pid, birth); !errors.Is(err, errLauncherExited) || len(got) != 0 {
		t.Fatalf("exited launcher: %v %v", got, err)
	}
	if !processLive(child) {
		t.Fatal("inspection signalled a process")
	}
}
