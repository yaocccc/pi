package ui

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"pi-goui/internal/core/render"
)

const (
	worktreeCacheTTL     = 15 * time.Minute
	worktreeCacheRefresh = time.Minute
	worktreeCacheLimit   = 96 << 10
)

func worktreeDiskPath(agentRoot, cwd string) string {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) || agentRoot == "" || cwd == "" ||
		strings.ContainsRune(agentRoot, 0) || strings.ContainsRune(cwd, 0) {
		return ""
	}
	agent, err := filepath.Abs(agentRoot)
	if err != nil {
		return ""
	}
	directory, err := filepath.Abs(cwd)
	if err != nil {
		return ""
	}
	key := sha256.Sum256([]byte(agent + "\x00" + directory))
	return filepath.Join(home, ".pi", "cache", "pi-goui", "worktree-v1", fmt.Sprintf("%x.json", key))
}

type storedWorktree struct {
	CheckedAt time.Time         `json:"checkedAt"`
	Status    *render.GitStatus `json:"status"`
}

func privateWorktreeMode(mode os.FileMode) bool {
	return runtime.GOOS == "windows" || mode.Perm()&0077 == 0
}

func privateWorktreeDir(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir() && privateWorktreeMode(info.Mode())
}

func validWorktreeStatus(g *render.GitStatus) bool {
	if g == nil || g.Branch == "" || strings.ContainsRune(g.Branch, 0) || g.Truncated ||
		g.ChangedFiles < 0 || g.ChangedFiles > gitOutputLimit/4 ||
		g.AddedLines < 0 || g.DeletedLines < 0 {
		return false
	}
	// Missing totals without a conflict indicate an incomplete details query.
	if (!g.LinesKnown && (g.Conflicts == 0 || g.AddedLines != 0 || g.DeletedLines != 0)) || (g.LinesKnown && g.Conflicts > 0) {
		return false
	}
	for _, count := range []int{g.Staged, g.Modified, g.Untracked, g.Conflicts} {
		if count < 0 || count > g.ChangedFiles {
			return false
		}
	}
	return true
}

func readWorktreeSnapshot(path string, now time.Time) storedWorktree {
	miss := storedWorktree{}
	if path == "" || !privateWorktreeDir(filepath.Dir(path)) {
		return miss
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !privateWorktreeMode(info.Mode()) || info.Size() > worktreeCacheLimit {
		return miss
	}
	f, err := os.Open(path)
	if err != nil {
		return miss
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || !privateWorktreeMode(opened.Mode()) {
		return miss
	}
	raw, err := io.ReadAll(io.LimitReader(f, worktreeCacheLimit+1))
	var snapshot storedWorktree
	if err != nil || len(raw) > worktreeCacheLimit || json.Unmarshal(raw, &snapshot) != nil ||
		snapshot.CheckedAt.IsZero() || snapshot.CheckedAt.After(now) || now.Sub(snapshot.CheckedAt) >= worktreeCacheTTL ||
		!validWorktreeStatus(snapshot.Status) {
		return miss
	}
	return snapshot
}

// loadWorktreeStatus returns a provisional snapshot, not a live Git result.
// A missing, expired, or unreadable snapshot is a normal cache miss.
func loadWorktreeStatus(path string, now time.Time) *render.GitStatus {
	return readWorktreeSnapshot(path, now).Status
}

func saveWorktreeStatus(path string, info *render.GitStatus, now time.Time) error {
	if path == "" {
		return nil
	}
	if now.IsZero() || !validWorktreeStatus(info) {
		return errors.New("invalid worktree snapshot")
	}
	if old := readWorktreeSnapshot(path, now); now.Sub(old.CheckedAt) < worktreeCacheRefresh && old.Status != nil && *old.Status == *info {
		return nil
	}
	data, err := json.Marshal(storedWorktree{CheckedAt: now, Status: info})
	if err != nil {
		return err
	}
	if len(data) > worktreeCacheLimit {
		return errors.New("worktree snapshot exceeds cache limit")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if !privateWorktreeDir(dir) {
		return errors.New("worktree cache directory is not private")
	}
	f, err := os.CreateTemp(dir, ".worktree-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, writeErr := f.Write(data)
	closeErr := f.Close()
	if writeErr != nil {
		return writeErr
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(f.Name(), path)
}
