package session

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestActivityLedgerRepairsLegacyUsageWithoutRecounting(t *testing.T) {
	root, ledger := t.TempDir(), t.TempDir()
	now := time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC)
	activityFixture(t, root, "p", "s", "", dashboardAssistant("a", now, "model", `{"input":3,"output":2,"cacheRead":7,"cacheWrite":0}`), dashboardAssistant("unmetered", now, "model", "null"))
	scan := func() ActivityWindow {
		w, _, err := (ActivityCache{}).RefreshDashboard(context.Background(), root, ledger, now, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		return w
	}
	scan()
	path := filepath.Join(ledger, strconv.Itoa(activityDay(now))+".json")
	shard, _, err := loadShard(path)
	if err != nil {
		t.Fatal(err)
	}
	for key, event := range shard.Events {
		if event.Usage != nil {
			event.Usage = &dashboardUsage{}
			shard.Events[key] = event
		}
	}
	if err = saveLedgerJSON(path, shard); err != nil {
		t.Fatal(err)
	}
	// Existing files were already receipted by the version that lost presence.
	if err = os.Rename(filepath.Join(ledger, "sources-v2.json"), filepath.Join(ledger, "sources.json")); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		s := scan().Stats
		if s.Input != 3 || s.Output != 2 || s.CacheRead != 7 || s.TokenKnown != AllTokenFields || s.CacheHit == nil || *s.CacheHit != 0.7 || len(s.Models) != 1 || s.Models[0].Count != 2 {
			t.Fatalf("repair pass %d: %+v", i, s)
		}
	}
}

func TestActivityLedgerSurvivesRewriteRemovalRestartAndExpiry(t *testing.T) {
	ctx, root, ledger := context.Background(), t.TempDir(), t.TempDir()
	now := time.Date(2026, 4, 18, 12, 0, 0, 0, time.UTC)
	p := activityEntry("private-id", now.Format(time.RFC3339Nano), "user", "private-body")
	a := dashboardAssistant("assistant-id", now, "real-model", `{"input":2,"output":3,"cacheRead":4,"cacheWrite":0}`)
	path := activityFixture(t, root, "a", "s", "", p, a)
	scan := func(cache ActivityCache, at time.Time) (ActivityWindow, ActivityCache) {
		w, c, e := cache.RefreshDashboard(ctx, root, ledger, at, nil, nil)
		if e != nil {
			t.Fatal(e)
		}
		return w, c
	}
	first, cache := scan(ActivityCache{}, now)
	s := first.Stats
	if s.TodayTurns != 1 || s.TodaySessions != 1 || s.TodayProjects != 1 || s.TodayTools != 2 || s.TokenKnown != AllTokenFields || s.Input != 2 || s.CacheRead != 4 {
		t.Fatalf("first: %+v", s)
	}
	// A cold process only needs source receipts and the ledger for unchanged files.
	same, skip := scan(ActivityCache{}, now)
	if len(skip.files) != 0 || !reflect.DeepEqual(s, same.Stats) {
		t.Fatal("cold replay read unchanged source or altered stats")
	}
	b := activityEntry("second", now.Format(time.RFC3339Nano), "user", "addition")
	activityFixture(t, root, "a", "s", "", b)
	onlyNew, cache := scan(cache, now)
	if onlyNew.Stats.TodayTurns != 2 || onlyNew.Stats.Input != 2 {
		t.Fatal("truncation lost completed observations")
	}
	file, e := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0600)
	if e != nil {
		t.Fatal(e)
	}
	_, e = file.WriteString(p + "\n" + activityEntry("third", now.Format(time.RFC3339Nano), "user", "append") + "\n")
	file.Close()
	if e != nil {
		t.Fatal(e)
	}
	appended, _ := scan(cache, now)
	if appended.Stats.TodayTurns != 3 {
		t.Fatal("append/reimport double counted")
	}
	if e = os.Remove(path); e != nil {
		t.Fatal(e)
	}
	kept, _ := scan(ActivityCache{}, now)
	if !reflect.DeepEqual(kept, appended) {
		t.Fatal("same day delete changed published history")
	}
	tomorrow, _ := scan(ActivityCache{}, now.AddDate(0, 0, 1))
	s = tomorrow.Stats
	if tomorrow.Counts[tomorrow.TodayIndex-1] != 3 || s.TodayTurns != 0 || s.TodayTools != 0 || s.TokenKnown != AllTokenFields || s.CacheRead != 4 || s.Output != 3 || s.Models[0] != (ActivityCount{"real-model", 1}) || s.Projects[0] != (ActivityCount{"/a", 3}) || *s.ActivityTotals != (ActivityTotals{1, 1}) {
		t.Fatalf("restart after deletion: %+v", s)
	}
	activityFixture(t, root, "b", "fork", path, p, a)
	dup, _ := scan(ActivityCache{}, now.AddDate(0, 0, 1))
	if !reflect.DeepEqual(dup, tomorrow) {
		t.Fatal("fork resurrected events")
	}
	expired, _ := scan(ActivityCache{}, now.AddDate(0, 0, 7))
	if expired.Stats.UsageRecorded || expired.Stats.TokenKnown != 0 || len(expired.Stats.Projects) != 0 || len(expired.Stats.Models) != 0 {
		t.Fatal("7d expiry changed wrong metric")
	}
	dayFile := filepath.Join(ledger, strconv.Itoa(activityDay(now))+".json")
	data, e := os.ReadFile(dayFile)
	if e != nil || strings.Contains(string(data), "private-") || strings.Contains(string(data), "assistant-id") || strings.Contains(string(data), path) {
		t.Fatal("sensitive material or missing shard", e)
	}
	end, _ := scan(ActivityCache{}, now.AddDate(0, 0, 200))
	if len(end.Stats.Models) != 0 || end.Counts != ([ActivityDays]int{}) {
		t.Fatal("expired observations contributed")
	}
	if _, e = os.Stat(dayFile); !os.IsNotExist(e) {
		t.Fatal("old shard retained", e)
	}
}

func TestActivityLedgerMigratedForkOfDeletedLegacySession(t *testing.T) {
	root, ledger, now := t.TempDir(), t.TempDir(), time.Now().UTC()
	prompt := activityEntry("", now.Format(time.RFC3339Nano), "user", "private prompt")
	assistant := dashboardAssistant("", now, "model", `{"input":5,"output":0,"cacheRead":0,"cacheWrite":0}`)
	path := activityFixture(t, root, "parent", "s", "", prompt, assistant)
	scan := func() ActivityWindow {
		w, _, err := (ActivityCache{}).RefreshDashboard(context.Background(), root, ledger, now, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		return w
	}
	original := scan()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	activityFixture(t, root, "fork", "s", path, strings.Replace(prompt, `"id":""`, `"id":"new-p"`, 1), strings.Replace(assistant, `"id":""`, `"id":"new-a"`, 1))
	if got := scan(); !reflect.DeepEqual(got, original) {
		t.Fatalf("migrated copies were counted twice: %+v", got.Stats)
	}
}

func TestActivityLedgerWaitHonorsCancel(t *testing.T) {
	dir := t.TempDir()
	release, err := activityLock(context.Background(), filepath.Join(dir, "ledger.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	_, _, err = (ActivityCache{}).RefreshDashboard(ctx, t.TempDir(), dir, time.Now(), nil, nil)
	if err != context.DeadlineExceeded {
		t.Fatal(err)
	}
}

func TestActivityLedgerConcurrentMergeAndCorruption(t *testing.T) {
	ledger, now := t.TempDir(), time.Now().UTC()
	roots := []string{t.TempDir(), t.TempDir()}
	var wg sync.WaitGroup
	for i, r := range roots {
		activityFixture(t, r, "p", "s", "", activityEntry(strconv.Itoa(i), now.Format(time.RFC3339Nano), "user", "different"))
		wg.Add(1)
		go func(root string) {
			defer wg.Done()
			_, _, e := (ActivityCache{}).RefreshDashboard(context.Background(), root, ledger, now, nil, nil)
			if e != nil {
				t.Error(e)
			}
		}(r)
	}
	wg.Wait()
	w, _, e := (ActivityCache{}).RefreshDashboard(context.Background(), t.TempDir(), ledger, now, nil, nil)
	if e != nil || w.Stats.TodayTurns != 2 {
		t.Fatalf("lost concurrent update: %v %+v", e, w.Stats)
	}
	shard := filepath.Join(ledger, strconv.Itoa(activityDay(now))+".json")
	if e = os.WriteFile(shard, []byte(`{"events":`), 0600); e != nil {
		t.Fatal(e)
	}
	_, _, e = (ActivityCache{}).RefreshDashboard(context.Background(), roots[0], ledger, now, nil, func(ActivityWindow) error { t.Fatal("published corrupt ledger"); return nil })
	if e == nil {
		t.Fatal("corruption ignored")
	}
	if b, _ := os.ReadFile(shard); string(b) != `{"events":` {
		t.Fatal("overwrote corrupt shard")
	}
}

func TestActivityLedgerLegacyCountsAndLateDiscovery(t *testing.T) {
	now := time.Now().UTC()
	seed := NewActivityWindow(now)
	seed.Counts[seed.TodayIndex-1] = 4
	ledger, root := t.TempDir(), t.TempDir()
	scan := func() *ActivityWindow {
		w, _, e := (ActivityCache{}).RefreshDashboard(context.Background(), root, ledger, now, &seed, nil)
		if e != nil {
			t.Fatal(e)
		}
		return &w
	}
	w := scan()
	if w.Counts[w.TodayIndex-1] != 4 || len(w.Stats.Projects) > 0 {
		t.Fatal("legacy attribution fabricated")
	}
	var entries []string
	for i := 0; i < 5; i++ {
		entries = append(entries, activityEntry(strconv.Itoa(i), now.AddDate(0, 0, -1).Format(time.RFC3339Nano), "user", "late"))
	}
	activityFixture(t, root, "p", "old", "", entries...)
	w = scan()
	if w.Counts[w.TodayIndex-1] != 5 || w.Stats.Projects[0].Count != 5 {
		t.Fatal("legacy floor added to recovered counts or late events skipped")
	}
}

func TestActivityLedgerMergesEveryCopyWhenLegacyParentArrivesLate(t *testing.T) {
	root, now := t.TempDir(), time.Date(2026, 4, 18, 12, 0, 0, 0, time.UTC)
	prompt := activityEntry("", now.Format(time.RFC3339Nano), "user", "private prompt")
	assistant := dashboardAssistant("", now, "model", `{"input":5,"output":0,"cacheRead":0,"cacheWrite":0}`)
	scan := func(ledger string) ActivityWindow {
		t.Helper()
		w, _, err := (ActivityCache{}).RefreshDashboard(context.Background(), root, ledger, now, nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		return w
	}
	check := func(stage string, w ActivityWindow, n int) {
		t.Helper()
		s := w.Stats
		if w.Counts[w.TodayIndex] != n || s.TodayTurns != n || s.TodayTools != 2*n || s.Input != int64(5*n) || len(s.Models) != 1 || s.Models[0].Count != n {
			t.Fatalf("%s: want %d event(s), got turns=%d stats=%+v", stage, n, w.Counts[w.TodayIndex], s)
		}
	}
	// Migrated copies get new entry IDs. Their ID-less parent is not on disk yet.
	parent := filepath.Join(root, "sessions", "parent", "s.jsonl.jsonl") // activityFixture's spelling
	for _, name := range []string{"a", "b", "c"} {
		activityFixture(t, root, "fork-"+name, "s", parent,
			strings.Replace(prompt, `"id":""`, `"id":"prompt-`+name+`"`, 1), strings.Replace(assistant, `"id":""`, `"id":"reply-`+name+`"`, 1))
	}
	ledger := t.TempDir()
	check("copies without a known parent stay independent", scan(ledger), 3)
	if got := activityFixture(t, root, "parent", "s", "", prompt, assistant); got != parent {
		t.Fatalf("fixture path %s, want %s", got, parent)
	}
	// Only the parent is replayed: the copies are already receipted.
	check("late parent", scan(ledger), 1)
	check("replay", scan(ledger), 1)
	check("rebuilt ledger", scan(t.TempDir()), 1)
	shard, _, err := loadShard(filepath.Join(ledger, strconv.Itoa(activityDay(now))+".json"))
	if err != nil || len(shard.Events) != 2 || len(shard.Awaiting) != 0 || len(shard.AwaitingMore) != 0 {
		t.Fatalf("merged shard: events=%d awaiting=%d more=%d err=%v", len(shard.Events), len(shard.Awaiting), len(shard.AwaitingMore), err)
	}
}

// A shard written before copies were tracked keeps the extra copy's event. It
// is folded into the parent's event the next time that copy is replayed.
func TestActivityLedgerFoldsStoredCopyOnReplay(t *testing.T) {
	stamp := time.Date(2026, 4, 18, 12, 0, 0, 0, time.UTC)
	usage := func(input int64, known TokenFields) *dashboardUsage {
		return &dashboardUsage{Values: [4]int64{input}, Known: known}
	}
	kept := observedEvent{Stamp: stamp, Session: "first", Assistant: true}
	shard := activityShard{
		Events:  map[string]observedEvent{"first": kept, "copy": {Stamp: stamp, Session: "second", Assistant: true, Calls: 2, Usage: usage(5, TokenInput)}},
		Aliases: map[string]string{"parent": "first"},
	}
	replay := observation{key: "copy", parentAlias: "parent", e: shard.Events["copy"]}
	if !shard.merge(replay) {
		t.Fatal("fold did not mark the shard dirty")
	}
	got, exists := shard.Events["first"]
	if _, orphan := shard.Events["copy"]; orphan || !exists || len(shard.Events) != 1 {
		t.Fatalf("copy still stored separately: %+v", shard.Events)
	}
	if got.Session != "first" || got.Calls != 2 || got.Usage == nil || got.Usage.Values[0] != 5 || shard.Aliases["copy"] != "first" {
		t.Fatalf("folded event: %+v aliases=%v", got, shard.Aliases)
	}
	if shard.merge(replay) || len(shard.Events) != 1 || shard.Events["first"].Calls != 2 {
		t.Fatal("second replay changed the merged event")
	}
}

func TestActivityLedgerToolCallsFollowTimezoneChange(t *testing.T) {
	// 23:30 is yesterday for the first scan and today two hours further east.
	for _, tc := range []struct{ name, first, second string }{
		{"receipts reused", "Local", "Local"}, // time.Local keeps its name across a system timezone change
		{"sources replayed", "before", "after"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, ledger := t.TempDir(), t.TempDir()
			now := time.Date(2026, 4, 18, 1, 0, 0, 0, time.FixedZone(tc.first, 0))
			moved := now.In(time.FixedZone(tc.second, 2*3600))
			activityFixture(t, root, "p", "s", "", dashboardAssistant("reply", now.Add(-90*time.Minute), "model", `{"input":1}`))
			scan := func(dir string, at time.Time) *DashboardStats {
				t.Helper()
				w, _, err := (ActivityCache{}).RefreshDashboard(context.Background(), root, dir, at, nil, nil)
				if err != nil {
					t.Fatal(err)
				}
				return w.Stats
			}
			if s := scan(ledger, now); s.TodayTools != 0 || s.TodaySessions != 0 {
				t.Fatalf("yesterday's calls counted today: %+v", s)
			}
			rebuilt := scan(t.TempDir(), moved)
			if got := scan(ledger, moved); got.TodayTools != 2 || got.TodayTools != rebuilt.TodayTools || got.TodaySessions != rebuilt.TodaySessions {
				t.Fatalf("persistent ledger: %+v, rebuilt: %+v", got, rebuilt)
			}
		})
	}
	// A shard stored by a reader that skipped the count is repaired on replay.
	root, ledger := t.TempDir(), t.TempDir()
	now := time.Date(2026, 4, 18, 1, 0, 0, 0, time.FixedZone("before", 0))
	activityFixture(t, root, "p", "s", "", dashboardAssistant("reply", now.Add(-90*time.Minute), "model", `{"input":1}`))
	if _, _, err := (ActivityCache{}).RefreshDashboard(context.Background(), root, ledger, now, nil, nil); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(ledger, strconv.Itoa(activityDay(now.Add(-90*time.Minute)))+".json")
	shard, _, err := loadShard(path)
	if err != nil || len(shard.Events) != 1 {
		t.Fatalf("shard: %+v, %v", shard, err)
	}
	for key, event := range shard.Events {
		event.Calls = 0
		shard.Events[key] = event
	}
	if err = saveLedgerJSON(path, shard); err != nil {
		t.Fatal(err)
	}
	moved := now.In(time.FixedZone("after", 2*3600))
	for i := 0; i < 2; i++ {
		w, _, err := (ActivityCache{}).RefreshDashboard(context.Background(), root, ledger, moved, nil, nil)
		if err != nil || w.Stats.TodayTools != 2 {
			t.Fatalf("repair pass %d: %+v, %v", i, w.Stats, err)
		}
	}
}
