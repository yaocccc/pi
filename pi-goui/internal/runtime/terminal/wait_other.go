//go:build !linux

package terminal

import "os/exec"

func waitShell(cmd *exec.Cmd) { _ = cmd.Wait() }
