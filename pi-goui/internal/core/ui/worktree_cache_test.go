package ui

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"pi-goui/internal/core/render"
)

func TestWorktreeCacheScopeAndRefresh(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	agent, project := filepath.Join(home, "agent"), filepath.Join(home, "project")
	path := worktreeDiskPath(agent, project)
	if dir := filepath.Join(home, ".pi", "cache", "pi-goui", "worktree-v1"); filepath.Dir(path) != dir || filepath.Ext(path) != ".json" {
		t.Fatalf("cache path outside %s: %s", dir, path)
	}
	now := time.Date(2026, time.May, 10, 12, 0, 0, 0, time.UTC)
	status := &render.GitStatus{Branch: "feature/topic", ChangedFiles: 2, Staged: 1, Modified: 1, Untracked: 1, LinesKnown: true, AddedLines: 7, DeletedLines: 3}
	if err := saveWorktreeStatus(path, status, now); err != nil {
		t.Fatal(err)
	}
	if got := loadWorktreeStatus(path, now); !reflect.DeepEqual(got, status) {
		t.Fatalf("cached snapshot differs from saved snapshot: %+v", got)
	}
	if path != worktreeDiskPath(agent, project+string(filepath.Separator)+".") {
		t.Fatal("equivalent directory paths do not share a cache key")
	}
	for _, other := range []string{worktreeDiskPath(agent+"-other", project), worktreeDiskPath(agent, project+"-other")} {
		if other == path || loadWorktreeStatus(other, now) != nil {
			t.Fatal("cache leaks across agent roots or worktrees")
		}
	}
	if loadWorktreeStatus(path, now.Add(-time.Second)) != nil || loadWorktreeStatus(path, now.Add(worktreeCacheTTL)) != nil {
		t.Fatal("future or expired timestamp served")
	}
	checkRefresh := func(at, want time.Time) {
		t.Helper()
		if err := saveWorktreeStatus(path, status, at); err != nil {
			t.Fatal(err)
		}
		if got := readWorktreeSnapshot(path, at).CheckedAt; !got.Equal(want) {
			t.Fatalf("cache checkedAt = %v, want %v", got, want)
		}
	}
	checkRefresh(now.Add(5*time.Second), now)
	status.AddedLines++
	now = now.Add(10 * time.Second)
	checkRefresh(now, now) // A changed snapshot is written immediately.
	checkRefresh(now.Add(worktreeCacheRefresh), now.Add(worktreeCacheRefresh))
	if runtime.GOOS != "windows" {
		for p, want := range map[string]os.FileMode{path: 0600, filepath.Dir(path): 0700} {
			info, err := os.Stat(p)
			if err != nil || info.Mode().Perm() != want {
				t.Fatalf("expected private cache permissions at %s: %v, %v", p, info, err)
			}
		}
	}
}

func TestWorktreeCacheRejectsInvalidSnapshots(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "private")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "cache.json")
	now := time.Now()
	valid := &render.GitStatus{Branch: "main", LinesKnown: true}
	encode := func(g *render.GitStatus) string {
		t.Helper()
		data, err := json.Marshal(storedWorktree{CheckedAt: now, Status: g})
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	for name, payload := range map[string]string{
		"corrupt":    `{"checkedAt":`,
		"trailing":   encode(valid) + "{}",
		"oversized":  encode(valid) + strings.Repeat(" ", worktreeCacheLimit),
		"no status":  encode(nil),
		"truncated":  encode(&render.GitStatus{Branch: "main", LinesKnown: true, Truncated: true}),
		"bad totals": encode(&render.GitStatus{Branch: "main", LinesKnown: true, AddedLines: -1}),
		"bad counts": encode(&render.GitStatus{Branch: "main", LinesKnown: true, Untracked: 1}),
	} {
		t.Run(name, func(t *testing.T) {
			if err := os.WriteFile(path, []byte(payload), 0600); err != nil {
				t.Fatal(err)
			}
			if loadWorktreeStatus(path, now) != nil {
				t.Fatal("invalid snapshot was accepted")
			}
		})
	}
	if err := saveWorktreeStatus(path, valid, now); err != nil {
		t.Fatal(err)
	}
	if loadWorktreeStatus(dir, now) != nil || loadWorktreeStatus("", now) != nil {
		t.Fatal("accepted a non-file cache path")
	}
	if runtime.GOOS != "windows" {
		link := filepath.Join(dir, "link.json")
		if err := os.Symlink(path, link); err != nil {
			t.Fatal(err)
		}
		if loadWorktreeStatus(link, now) != nil {
			t.Fatal("accepted symlink as a cache file")
		}
		if err := os.Chmod(path, 0644); err != nil {
			t.Fatal(err)
		}
		if loadWorktreeStatus(path, now) != nil {
			t.Fatal("accepted non-private cache file")
		}
	}
}

func TestWorktreeCommandCachesOnlySuccessfulDetails(t *testing.T) {
	t.Setenv("GOUI_WORKTREE_TEST", "")
	fakeGit(t, `case "$*" in
 *"status --porcelain=v1"*)
   [ "$GOUI_WORKTREE_TEST" != status_failure ] || exit 1
   printf '## main\000 M tracked\000';;
 *"diff --numstat"*)
   [ "$GOUI_WORKTREE_TEST" != diff_failure ] || exit 1
   printf '2\t3\ttracked\000';;
 *) exit 90;;
esac`)
	cwd, dir := t.TempDir(), filepath.Join(t.TempDir(), "private")
	path := filepath.Join(dir, "cached.json")
	var r gitReader
	defer r.close()
	live := r.worktreeCommand(cwd, path)().(gitStatusMsg)
	snapshot := readWorktreeSnapshot(path, time.Now())
	if live.err != nil || live.info == nil || !live.info.LinesKnown || !reflect.DeepEqual(snapshot.Status, live.info) {
		t.Fatalf("successful live details not cached: %+v", live)
	}
	for _, state := range []string{"diff_failure", "status_failure"} {
		t.Setenv("GOUI_WORKTREE_TEST", state)
		result := r.worktreeCommand(cwd, path)().(gitStatusMsg)
		if state == "diff_failure" && (result.err != nil || result.info == nil || result.info.LinesKnown) {
			t.Fatalf("diff failure should leave live status usable: %+v", result)
		}
		if state == "status_failure" && (result.err == nil || result.info != nil) {
			t.Fatalf("status failure should not be replaced by cached status: %+v", result)
		}
		if got := readWorktreeSnapshot(path, time.Now()); !snapshot.CheckedAt.Equal(got.CheckedAt) || !reflect.DeepEqual(got.Status, live.info) {
			t.Fatal("failure changed last successful snapshot")
		}
	}
}
