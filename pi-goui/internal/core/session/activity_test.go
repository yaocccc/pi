package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func activityFixture(t *testing.T, root, project, file, parent string, entries ...string) string {
	t.Helper()
	header, err := json.Marshal(map[string]string{"type": "session", "cwd": "/" + project, "parentSession": parent})
	if err != nil {
		t.Fatal(err)
	}
	return writeSessionFixture(t, root, filepath.Join(project, file+".jsonl"), []byte(string(header)+"\n"+strings.Join(entries, "\n")+"\n"))
}

func activityEntry(id, stamp, role, body string) string {
	return fmt.Sprintf(`{"type":"message","id":%q,"timestamp":%q,"message":{"role":%q,"content":%q}}`, id, stamp, role, body)
}

func TestActivityAllProjectsAndInheritedPrompts(t *testing.T) {
	root := t.TempDir()
	now := time.Date(2026, 4, 18, 13, 0, 0, 0, time.UTC)
	stamp := "2026-04-18T01:00:00Z"
	user := activityEntry("user-1", stamp, "user", "original")
	legacy := activityEntry("", stamp, "user", "legacy")
	parent := activityFixture(t, root, "a", "origin", "", user, legacy,
		activityEntry("old", "2025-10-19T23:59:59Z", "user", "before window"),
		activityEntry("oldest", "2025-10-20T00:00:00Z", "user", "at first midnight"),
		activityEntry("assistant", stamp, "assistant", "not a prompt"),
		activityEntry("missing", "", "user", "undated"), "{broken")
	fork := activityFixture(t, root, "b", "fork", parent,
		activityEntry("user-1", "2026-04-18T03:00:00+02:00", "user", "original"),
		activityEntry("rewritten", stamp, "user", "legacy"),
		activityEntry("user-2", stamp, "user", "original"), // independent ID, same timestamp and text
		fmt.Sprintf(`{"type":"message","id":"numeric","message":{"role":"us\u0065r","timestamp":%d}}`, now.UnixMilli()))
	activityFixture(t, root, "c", "nested", fork, activityEntry("rewritten", stamp, "user", "legacy"))
	activityFixture(t, root, "d", "copy", "", user)
	writeSessionFixture(t, root, "not-session.jsonl", []byte(user+"\n"+user))
	window, _, err := (ActivityCache{}).Refresh(context.Background(), root, now)
	var want [ActivityDays]int
	want[0], want[180] = 1, 4
	if err != nil || window.Counts != want || !window.Start.Equal(time.Date(2025, 10, 20, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("unexpected window: %+v, %v", window, err)
	}
}

func TestActivityRefreshAndRollingWindow(t *testing.T) {
	root := t.TempDir()
	now := time.Date(2026, 4, 19, 13, 0, 0, 0, time.UTC)
	file := activityFixture(t, root, "a", "session", "",
		activityEntry("expired", "2025-10-19T00:00:00Z", "user", "earlier"),
		activityEntry("oldest", "2025-10-20T00:00:00Z", "user", "initial first day"),
		activityEntry("today", "2026-04-19T00:00:00Z", "user", "today"))
	activityFixture(t, root, "b", "future", "", activityEntry("future", "2026-04-20T00:00:00Z", "user", "tomorrow"))
	ctx := context.Background()
	_, first, err := (ActivityCache{}).Refresh(ctx, root, now)
	if err != nil || len(first.files[file].prompts) != 2 {
		t.Fatalf("cache retained out-of-window records or failed: %v", err)
	}
	window, second, err := first.Refresh(ctx, root, now)
	if err != nil || window.Counts[ActivityDays-1] != 1 || &first.files[file].prompts[0] != &second.files[file].prompts[0] {
		t.Fatalf("unchanged file was not reused: %+v, %v", window, err)
	}
	window, rolled, err := second.Refresh(ctx, root, now.AddDate(0, 0, 1))
	if err != nil || window.Counts[0] != 0 || window.Counts[174] != 1 || window.Counts[175] != 1 || len(rolled.files[file].prompts) != 1 {
		t.Fatalf("incorrect rollover: %+v, %v", window, err)
	}
	window, _, err = rolled.Refresh(ctx, root, now.AddDate(0, 0, -1))
	if err != nil || window.Counts[0] != 1 || window.Counts[1] != 0 || window.Counts[ActivityDays-1] != 0 {
		t.Fatalf("incorrect backward jump: %+v, %v", window, err)
	}
	if len(first.files[file].prompts) != 2 {
		t.Fatal("refresh mutated old snapshot")
	}
	file = activityFixture(t, root, "a", "session", "",
		activityEntry("updated", "2026-04-19T04:00:00Z", "user", "replacement"),
		activityEntry("new", "2026-04-19T23:00:00Z", "user", "another"))
	window, next, err := second.Refresh(ctx, root, now)
	if err != nil || window.Counts[0] != 0 || window.Counts[ActivityDays-1] != 2 {
		t.Fatalf("change not reflected: %+v, %v", window, err)
	}
	backup := filepath.Join(root, "backup")
	if err := os.Rename(file, backup); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(backup, file); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	window, _, err = next.Refresh(ctx, root, now)
	if err != nil || window.Counts[ActivityDays-1] != 0 {
		t.Fatalf("followed or cached a symlink replacement: %+v, %v", window, err)
	}
}

func TestActivityLocalDaysAcrossDST(t *testing.T) {
	zone, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Skipf("timezone data unavailable: %v", err)
	}
	root := t.TempDir()
	activityFixture(t, root, "a", "session", "",
		activityEntry("pre", "2026-03-08T04:59:59Z", "user", "March 7"),
		activityEntry("first", "2026-03-08T05:00:00Z", "user", "March 8 midnight"),
		activityEntry("after", "2026-03-09T03:59:59Z", "user", "March 8 before midnight"),
		activityEntry("next", "2026-03-09T04:00:00Z", "user", "March 9 midnight"))
	window, _, err := (ActivityCache{}).Refresh(context.Background(), root, time.Date(2026, 8, 30, 12, 0, 0, 0, zone))
	if err != nil || window.Counts[5] != 1 || window.Counts[6] != 2 || window.Counts[7] != 1 || window.Start != time.Date(2026, 3, 2, 0, 0, 0, 0, zone) {
		t.Fatalf("local DST boundary was not respected: %+v, %v", window, err)
	}
}

func TestActivityCancellationAndIOError(t *testing.T) {
	root := t.TempDir()
	now := time.Now()
	_, cached, err := (ActivityCache{}).Refresh(context.Background(), root, now)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	window, returned, err := cached.Refresh(ctx, root, now.AddDate(0, 0, 1))
	if !errors.Is(err, context.Canceled) || window != (ActivityWindow{}) || returned.start != cached.start {
		t.Fatalf("cancel returned partial result: %+v, %v", window, err)
	}
	if _, err := readActivityFile(context.Background(), io.MultiReader(strings.NewReader("{\"type\":\"session\"}\n"), activityErrorReader{}), time.UTC, 0, 29, nil); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("record I/O error discarded: %v", err)
	}
}

type activityErrorReader struct{}

func (activityErrorReader) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }
