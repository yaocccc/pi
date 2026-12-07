package session

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func summaryFixture(cwd, name, parent, first string) []byte {
	header, _ := json.Marshal(Header{Type: "session", ID: "source", Cwd: cwd, ParentSession: parent,
		Fork: &ForkProvenance{Version: 1, SourceID: "parent", UserEntryID: "u", CutoffEntryID: "a", Turn: 1}})
	user, _ := json.Marshal(map[string]any{"type": "message", "id": "u", "message": map[string]any{"role": "user", "content": first}})
	info, _ := json.Marshal(map[string]any{"type": "session_info", "id": "name", "name": name})
	return []byte(string(header) + "\n" + string(user) + "\n" + string(info) + "\n")
}

func writeSessionFixture(t testing.TB, root, name string, raw []byte) string {
	t.Helper()
	path := filepath.Join(root, "sessions", name+".jsonl")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func onlySummary(t *testing.T, root string) Summary {
	t.Helper()
	got, err := List(root, "")
	if err != nil || len(got) != 1 {
		t.Fatalf("List: len=%d err=%v", len(got), err)
	}
	return got[0]
}

func TestListSummaryFastPathMetadata(t *testing.T) {
	for _, tc := range []struct {
		name, record, want string
	}{
		{"plain rename", `{"type":"session_info","name":"latest"}`, "latest"},
		{"escaped type", `{"type":"session_\u0069nfo","name":"escaped"}`, "escaped"},
		{"escaped key", `{"\u0074ype":"session_info","name":"escaped key"}`, "escaped key"},
		{"empty name", `{"type":"session_info","name":""}`, ""},
		{"message mentioning type", `{"type":"message","name":"wrong","message":{"role":"assistant","content":"session_info"}}`, "Original"},
		{"ordinary payload", `{"type":"message","name":"wrong","message":{"role":"toolResult","content":"large output"}}`, "Original"},
		{"duplicate type", `{"type":"message","type":"session_\u0069nfo","name":"last type"}`, "last type"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			raw := append(summaryFixture(t.TempDir(), "Original", "/parent", "first"), []byte(tc.record+"\n")...)
			writeSessionFixture(t, root, "cwd/session", raw)
			if got := onlySummary(t, root); got.Name != tc.want || got.FirstMessage != "first" {
				t.Fatalf("summary = %+v, want name %q", got, tc.want)
			}
		})
	}
}

// One record beyond the 64 MiB limit, followed by ordinary records. The sparse
// region avoids holding a second copy of the oversized record in the test.
func oversizedRecordFixture(t *testing.T, root, name string, before, after []string) string {
	t.Helper()
	header := `{"type":"session","version":3,"id":"big","cwd":"/big"}` + "\n" + strings.Join(before, "\n") + "\n"
	path := writeSessionFixture(t, root, name, []byte(header))
	f, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err = f.WriteAt([]byte("\n"+strings.Join(after, "\n")+"\n"), int64(len(header))+64*1024*1024+1); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestScansIsolateOversizedRecordToItsFile(t *testing.T) {
	root := t.TempDir()
	now := time.Date(2026, 4, 18, 13, 0, 0, 0, time.UTC)
	stamp := now.Format(time.RFC3339)
	writeSessionFixture(t, root, "healthy/one", []byte(`{"type":"session","id":"healthy","cwd":"/healthy"}`+"\n"+activityEntry("h1", stamp, "user", "healthy prompt")+"\n"))
	big := oversizedRecordFixture(t, root, "big/one",
		[]string{activityEntry("b1", stamp, "user", "before the record")},
		[]string{`{"type":"session_info","id":"n","name":"named after"}`, activityEntry("b2", stamp, "user", "after the record")})

	list, cache, err := (SummaryCache{}).Refresh(root, "")
	if err != nil {
		t.Fatalf("one oversized record failed the whole listing: %v", err)
	}
	got := map[string]Summary{}
	for _, s := range list {
		got[s.ID] = s
	}
	if len(list) != 2 || got["healthy"].FirstMessage != "healthy prompt" {
		t.Fatalf("healthy session missing: %+v", list)
	}
	// The affected session stays selectable and its later records are read.
	if s := got["big"]; s.Path != big || s.FirstMessage != "before the record" || s.Name != "named after" {
		t.Fatalf("oversized session summary: %+v", s)
	}
	if again, _, err := cache.Refresh(root, ""); err != nil || len(again) != 2 {
		t.Fatalf("cached listing: len=%d err=%v", len(again), err)
	}

	window, _, err := (ActivityCache{}).Refresh(context.Background(), root, now)
	if err != nil {
		t.Fatalf("one oversized record failed the whole activity scan: %v", err)
	}
	if window.Counts[window.TodayIndex] != 3 || window.Stats.TodaySessions != 2 {
		t.Fatalf("activity around the oversized record: turns=%d stats=%+v", window.Counts[window.TodayIndex], window.Stats)
	}

	// Loading that one session remains strict.
	if _, err = ReadFile(big); err == nil || !strings.Contains(err.Error(), "record exceeds 64 MiB") {
		t.Fatalf("single-session load accepted an oversized record: %v", err)
	}
	if _, err = InspectMutationFile(big, "big"); err == nil || !strings.Contains(err.Error(), "record exceeds 64 MiB") {
		t.Fatalf("mutation validation accepted an oversized record: %v", err)
	}
}

func TestScansSkipFileWithOversizedHeader(t *testing.T) {
	root := t.TempDir()
	writeSessionFixture(t, root, "healthy/one", []byte(`{"type":"session","id":"healthy","cwd":"/healthy"}`+"\n"))
	path := writeSessionFixture(t, root, "broken/one", nil)
	if err := os.Truncate(path, 64*1024*1024+1); err != nil {
		t.Fatal(err)
	}
	if got := onlySummary(t, root); got.ID != "healthy" {
		t.Fatalf("listing: %+v", got)
	}
	if _, _, err := (ActivityCache{}).Refresh(context.Background(), root, time.Now()); err != nil {
		t.Fatalf("activity scan: %v", err)
	}
}
