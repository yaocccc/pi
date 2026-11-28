package ui

import (
	"bytes"
	"context"
	"math"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/render"
)

const gitQueryTimeout = 2 * time.Second
const gitOutputLimit = 256 << 10

type worktreePreviewMsg struct {
	cwd  string
	info *render.GitStatus
}

type gitStatusMsg struct {
	withLines bool
	cwd       string
	info      *render.GitStatus
	err       error
}

// A query owns the lock until its bounded child has been reaped. Close waits for
// that query and prevents commands queued by Bubble Tea from starting later.
type gitReader struct {
	mu     sync.Mutex
	closed atomic.Bool
}

func (r *gitReader) close() {
	r.closed.Store(true)
	r.mu.Lock()
	r.mu.Unlock()
}
func (r *gitReader) command(cwd string) tea.Cmd {
	return r.statusCommand(cwd, false, "")
}

// worktreeCommand refreshes the live Dashboard snapshot, then caches it on a
// best-effort basis. Cache I/O never changes the returned Git status.
func (r *gitReader) worktreeCommand(cwd, cachePath string) tea.Cmd {
	return r.statusCommand(cwd, true, cachePath)
}

func (r *gitReader) statusCommand(cwd string, collectLines bool, cachePath string) tea.Cmd {
	return func() tea.Msg {
		r.mu.Lock()
		defer r.mu.Unlock()
		result := gitStatusMsg{cwd: cwd, withLines: collectLines}
		if r.closed.Load() {
			return result
		}
		ctx, cancel := context.WithTimeout(context.Background(), gitQueryTimeout)
		defer cancel()
		untracked := "--untracked-files=normal"
		if collectLines {
			untracked = "--untracked-files=all" // Count files, not collapsed untracked directories.
		}
		data, truncated, err := gitQuery(ctx, cwd, "status", "--porcelain=v1", "--branch", "-z", untracked)
		if err != nil {
			result.err = err
			return result
		}
		result.info = parseGitStatus(data, truncated)
		if result.info != nil && result.info.Branch == "HEAD (detached)" {
			hash, cut, e := gitQuery(ctx, cwd, "rev-parse", "--short=8", "HEAD")
			if e == nil && !cut {
				short := strings.TrimSpace(string(hash))
				if isGitHash(short) {
					result.info.Branch = "detached " + short
				}
			}
		}
		if collectLines && result.info != nil {
			readGitLines(ctx, cwd, result.info)
			if cachePath != "" && ctx.Err() == nil && !r.closed.Load() {
				_ = saveWorktreeStatus(cachePath, result.info, time.Now())
			}
		}
		return result
	}
}

// Sum HEAD→index and index→worktree text counts (not the net diff from HEAD).
// This works on unborn branches and excludes untracked files and submodules.
func readGitLines(ctx context.Context, cwd string, info *render.GitStatus) {
	if info.Conflicts > 0 {
		return // An unmerged index has no single staged baseline.
	}
	var added, deleted int
	for i, count := range [2]int{info.Staged, info.Modified} {
		if count == 0 && !info.Truncated {
			continue
		}
		args := []string{"diff", "--numstat", "-z", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--ignore-submodules=all", "--find-renames", "-l256"}
		if i == 0 {
			args = append(args, "--cached")
		}
		data, cut, err := gitQuery(ctx, cwd, append(args, "--")...)
		if err != nil || cut || !addGitNumstat(data, &added, &deleted) {
			return // Keep the status snapshot; do not expose partial line totals.
		}
	}
	info.AddedLines, info.DeletedLines, info.LinesKnown = added, deleted, true
}

func addGitNumstat(data []byte, added, deleted *int) bool {
	for len(data) > 0 {
		record, rest, ok := bytes.Cut(data, []byte{0})
		if !ok {
			return false
		}
		a, fields, hasAdded := bytes.Cut(record, []byte{'\t'})
		d, path, hasDeleted := bytes.Cut(fields, []byte{'\t'})
		if !hasAdded || !hasDeleted {
			return false
		}
		if len(path) == 0 {
			// A rename/copy has an empty path field followed by two NUL paths.
			for range 2 {
				path, rest, ok = bytes.Cut(rest, []byte{0})
				if !ok || len(path) == 0 {
					return false
				}
			}
		}
		data = rest
		if string(a) == "-" && string(d) == "-" { // binary file
			continue
		}
		an, ae := strconv.Atoi(string(a))
		dn, de := strconv.Atoi(string(d))
		if ae != nil || de != nil || an < 0 || dn < 0 || an > math.MaxInt-*added || dn > math.MaxInt-*deleted {
			return false
		}
		*added += an
		*deleted += dn
	}
	return true
}

// Keep draining after the cap: a large status result cannot deadlock Git or
// grow memory without bound. Only complete NUL records are parsed below.
type cappedGitOutput struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (b *cappedGitOutput) Write(p []byte) (int, error) {
	n := len(p)
	remaining := max(0, b.limit-b.buf.Len())
	if len(p) > remaining {
		b.truncated = true
		p = p[:remaining]
	}
	_, _ = b.buf.Write(p)
	return n, nil
}
func gitQuery(ctx context.Context, cwd string, args ...string) ([]byte, bool, error) {
	argv := []string{"--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-C", cwd}
	argv = append(argv, args...)
	cmd := exec.CommandContext(ctx, "git", argv...)
	// Parent repository overrides must not redirect a query away from cwd.
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if !strings.HasPrefix(strings.ToUpper(name), "GIT_") {
			cmd.Env = append(cmd.Env, entry)
		}
	}
	cmd.Env = append(cmd.Env, "GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "LC_ALL=C")
	if len(args) > 0 && args[0] == "diff" {
		// Do not fetch missing blobs when counting lines in partial clones.
		cmd.Env = append(cmd.Env, "GIT_NO_LAZY_FETCH=1")
	}
	stdout := &cappedGitOutput{limit: gitOutputLimit}
	stderr := &cappedGitOutput{limit: 4096}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	cmd.WaitDelay = 250 * time.Millisecond
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, false, ctx.Err()
		}
		// Do not include stderr: it may contain private paths or user Git settings.
		return nil, false, err
	}
	return stdout.buf.Bytes(), stdout.truncated, nil
}
func isGitHash(s string) bool {
	if len(s) < 4 || len(s) > 64 {
		return false
	}
	for _, c := range s {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}
func parseGitStatus(data []byte, truncated bool) *render.GitStatus {
	records := bytes.Split(data, []byte{0})
	// The final item is either empty or a capped, incomplete record.
	if len(records) < 2 {
		return nil
	}
	records = records[:len(records)-1]
	header := string(records[0])
	if !strings.HasPrefix(header, "## ") {
		return nil
	}
	branch := strings.TrimPrefix(header, "## ")
	for _, prefix := range []string{"No commits yet on ", "Initial commit on "} {
		branch = strings.TrimPrefix(branch, prefix)
	}
	if branch == "HEAD (no branch)" {
		branch = "HEAD (detached)"
	} else {
		branch, _, _ = strings.Cut(branch, "...")
	}
	info := &render.GitStatus{Branch: branch, Truncated: truncated}
	for i := 1; i < len(records); i++ {
		record := records[i]
		if len(record) < 3 || record[2] != ' ' {
			continue
		}
		x, y := record[0], record[1]
		switch string(record[:2]) {
		case "??":
			info.Untracked++
		case "!!":
			continue
		case "DD", "AU", "UD", "UA", "DU", "AA", "UU":
			info.Conflicts++
		default:
			if x != ' ' {
				info.Staged++
			}
			if y != ' ' {
				info.Modified++
			}
		}
		// Count each status entry once even if its index and worktree both changed.
		// Normal untracked mode reports an untracked directory as one entry.
		info.ChangedFiles++
		// In porcelain v1 -z, rename/copy destination precedes its source path.
		if x == 'R' || x == 'C' || y == 'R' || y == 'C' {
			i++
		}
	}
	return info
}
