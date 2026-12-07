//go:build linux || darwin || freebsd || netbsd || openbsd || dragonfly

package terminal

import (
	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func shellFixture(t *testing.T) (*Session, string) {
	t.Helper()
	home := t.TempDir()
	cwd := filepath.Join(home, "workspace with spaces")
	if err := os.Mkdir(cwd, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("SHELL", "/bin/sh")
	t.Setenv("ENV", "")
	t.Setenv("INPUTRC", os.DevNull)
	t.Setenv("PS1", "PTY-READY$ ")
	t.Setenv("LC_ALL", "C")
	s, err := Start(cwd, 100, 12)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	waitText(t, s, "PTY-READY$")
	return s, cwd
}
func waitText(t *testing.T, s *Session, want string) string {
	t.Helper()
	timeout := time.After(4 * time.Second)
	for {
		v := ansi.Strip(s.Snapshot())
		if strings.Contains(v, want) {
			return v
		}
		select {
		case _, ok := <-s.Updates():
			if !ok {
				t.Fatalf("closed waiting for %q: %q", want, v)
			}
		case <-timeout:
			t.Fatalf("timeout waiting for %q: %q", want, v)
		}
	}
}
func line(s *Session, text string) { s.Paste(text); s.SendKey(tea.KeyPressMsg{Code: tea.KeyEnter}) }
func waitEnd(t *testing.T, s *Session) {
	t.Helper()
	select {
	case <-s.done:
	case <-time.After(4 * time.Second):
		t.Fatal("shell didn't terminate")
	}
	for range s.Updates() {
	}
}
func TestShellRoundTrip(t *testing.T) {
	s, _ := shellFixture(t)
	if s.ShellName() != "sh" {
		t.Fatalf("shell %q", s.ShellName())
	}
	line(s, `printf 'cwd:<%s>\n' "${PWD##*/}"`)
	waitText(t, s, "cwd:<workspace with spaces>")
	s.Resize(45, 8)
	// Check the final requested PTY and the emulator are sized together.
	deadline := time.Now().Add(3 * time.Second)
	for len(strings.Split(s.Snapshot(), "\n")) != 8 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if len(strings.Split(s.Snapshot(), "\n")) != 8 {
		t.Fatal("resize not applied")
	}
	line(s, `printf 'size:%s\n' "$(stty size)"`)
	waitText(t, s, "size:8 45")
	// An immediate shell exit after printing must still publish its final frame.
	line(s, `printf 'good-%s\n' final; exit`)
	waitEnd(t, s)
	if !strings.Contains(ansi.Strip(s.Snapshot()), "good-final") {
		t.Fatal("lost final output")
	}
	s.Close()
	s.SendKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	s.Paste("after exit")
	s.Resize(1, 1)
}
func TestInputOverflowPausesWithoutKillingShell(t *testing.T) {
	s, cwd := shellFixture(t)
	s.Paste("touch must-not-run") // leave an incomplete line in the shell
	s.Paste(strings.Repeat("x", maxInput+1))
	s.SendKey(tea.KeyPressMsg{Code: tea.KeyEnter})
	waitText(t, s, "Input paused")
	s.SendKey(tea.KeyPressMsg{Mod: tea.ModCtrl, Code: 'c'})
	// Let the interactive shell handle the interrupt and restore its prompt
	// before typing a new command (the tty may flush input on SIGINT).
	deadline := time.Now().Add(3 * time.Second)
	for !strings.Contains(ansi.Strip(s.Snapshot()), "\nPTY-READY$ ") && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	line(s, `printf 'shell-%s\n' survived`)
	waitText(t, s, "shell-survived")
	if _, err := os.Stat(filepath.Join(cwd, "must-not-run")); !os.IsNotExist(err) {
		t.Fatalf("partial line was submitted: %v", err)
	}
}

func TestCloseDuringBusyPTY(t *testing.T) {
	s, _ := shellFixture(t)
	line(s, `trap '' HUP; printf 'busy-%s\n' ready; sleep 8`)
	waitText(t, s, "busy-ready")
	var wg sync.WaitGroup
	for range 4 {
		wg.Go(func() {
			for n := range 40 {
				s.Resize(20+n, 4+n)
				_ = s.Snapshot()
				s.SendKey(tea.KeyPressMsg{Code: 'a', Text: "a"})
			}
			s.Close()
		})
	}
	waitEnd(t, s)
	wg.Wait()
}
func TestInvalidShellAndDirectory(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("SHELL", filepath.Join(home, "missing"))
	if s, err := Start(home, 20, 3); err == nil {
		s.Close()
		t.Fatal("explicit invalid shell fell back")
	}
	t.Setenv("SHELL", "/bin/sh")
	if s, err := Start(filepath.Join(home, "missing"), 20, 3); err == nil {
		s.Close()
		t.Fatal("invalid cwd ignored")
	}
}
