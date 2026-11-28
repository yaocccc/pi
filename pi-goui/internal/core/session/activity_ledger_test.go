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
