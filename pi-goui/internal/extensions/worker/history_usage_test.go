package worker

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"pi-goui/internal/core/session"
)

func TestHistoryUsageOnlyReportedFinalTasks(t *testing.T) {
	raw := json.RawMessage(`{"kind":"worker-ui","originToolCallId":"original","finishedAt":1786873893852,"tasks":[
 {"index":0,"status":"running","usage":{"turns":5,"output":300}},
 {"index":1,"status":"failed","modelId":"provider/family/model","usage":{"turns":2,"input":10}},
 {"index":2,"status":"blocked","usage":{"turns":0,"input":0}},
 {"index":3,"status":"completed","usage":{"turns":999},"result":{"execution":{"actual_model_id":"provider/real","usage":{"turns":3,"cacheRead":12}}}}]}`)
	tasks := HistoryUsage("worker", "continue", raw)
	if len(tasks) != 2 || tasks[0].ID != "original:1" || tasks[0].Turns != 2 || tasks[0].Model != "family/model" || tasks[1].Turns != 3 || tasks[1].Model != "real" || tasks[1].At.UnixMilli() != 1786873893852 {
		t.Fatal(tasks)
	}
	if got := HistoryUsage("other", "id", raw); len(got) != 0 {
		t.Fatal(got)
	}
	if got := HistoryUsage("worker", "original", json.RawMessage(`{"kind":"worker-ui","tasks":[{"index":0,"status":"completed","usage":{"turns":1}}]}`)); len(got) != 1 || got[0].ID != "original:0" || !got[0].At.IsZero() {
		t.Fatal(got)
	}
}

func TestWorkerHistoryBackfillAndReplay(t *testing.T) {
	root, ledger := t.TempDir(), t.TempDir()
	project := "/parent"
	dir := filepath.Join(root, "sessions", "p")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 5, 10, 0, 5, 0, 0, time.FixedZone("local", 8*3600))
	prev := now.Add(-10 * time.Minute)
	file := filepath.Join(dir, "session.jsonl")
	header := `{"type":"session","id":"parent","cwd":"/parent"}`
	record := func(id string, msg string) string {
		return fmt.Sprintf(`{"type":"message","id":%q,"timestamp":%q,"message":%s}`, id, now.Format(time.RFC3339), msg)
	}
	result := func(call string, index int, at time.Time, turns, input int) string {
		return fmt.Sprintf(`{"role":"toolResult","toolName":"worker","toolCallId":%q,"details":{"kind":"worker-ui","batchId":"stable","tasks":[{"index":%d,"finishedAt":%d,"status":"completed","usage":{"turns":999,"input":99999},"result":{"execution":{"actual_model_id":"provider/child","usage":{"turns":%d,"input":%d,"output":1,"cacheRead":10,"cacheWrite":2}}}}]}}`, call, index, at.UnixMilli(), turns, input)
	}
	entries := []string{record("q", `{"role":"user","content":"hello"}`), record("a", `{"role":"assistant","model":"parent-model","usage":{"input":2,"output":2,"cacheRead":0,"cacheWrite":0}}`), record("r1", result("call", 0, prev, 6, 3)), record("r2", result("call", 1, now, 9, 7)), record("again", result("continue", 1, now, 9, 7))}
	write := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(file, header+"\n"+strings.Join(entries, "\n"))
	// Same IDs inherited by a fork; the originating parent receives attribution.
	fork := filepath.Join(dir, "fork.jsonl")
	write(fork, fmt.Sprintf(`{"type":"session","id":"fork","cwd":"/fork","parentSession":%q}`, file)+"\n"+strings.Join(entries, "\n"))
	scan := func(reader session.ToolActivityReader, day time.Time) session.ActivityWindow {
		t.Helper()
		w, _, err := (session.ActivityCache{ToolActivity: reader}).RefreshDashboard(context.Background(), root, ledger, day, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		return w
	}
	if base := scan(nil, now); base.Stats.TodayTurns != 1 || base.Stats.Input != 2 {
		t.Fatal(base.Stats)
	}
	check := func(w session.ActivityWindow) {
		t.Helper()
		s := w.Stats
		if w.Counts[w.TodayIndex] != 10 || w.Counts[w.TodayIndex-1] != 6 || s.TodayTurns != 10 || s.TodaySessions != 1 || s.TodayProjects != 1 || !reflect.DeepEqual(s.Projects, []session.ActivityCount{{Name: project, Count: 16}}) || !reflect.DeepEqual(s.Models, []session.ActivityCount{{Name: "child", Count: 15}, {Name: "parent-model", Count: 1}}) || s.Input != 12 || s.Output != 4 || s.CacheRead != 20 || s.CacheWrite != 4 || s.CacheHit == nil || *s.CacheHit != float64(20)/36 {
			t.Fatalf("turns %v; stats %+v", w.Counts[w.TodayIndex-1:w.TodayIndex+1], s)
		}
	}
	check(scan(HistoryUsage, now))
	memory, _, err := (session.ActivityCache{ToolActivity: HistoryUsage}).Refresh(context.Background(), root, now)
	if err != nil {
		t.Fatal(err)
	}
	check(memory)
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	check(scan(HistoryUsage, now))
	later := scan(HistoryUsage, now.AddDate(0, 0, 7))
	if later.Stats.UsageRecorded || len(later.Stats.Models) != 0 || later.Counts[later.TodayIndex-7] != 10 {
		t.Fatal("weekly expiry changed heatmap or retained tokens", later.Stats)
	}
}
