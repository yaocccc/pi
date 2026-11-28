package ui

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"

	"pi-goui/internal/core/session"
)

func TestActivityWarmStart(t *testing.T) {
	m := testModel(t, "")
	now := time.Now()
	yesterday := now.AddDate(0, 0, -1)
	root := m.cfg.AgentDir
	dir := filepath.Join(root, "sessions")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(dir, "a.jsonl")
	data := fmt.Sprintf("{\"type\":\"session\"}\n{\"type\":\"message\",\"id\":\"private-id\",\"timestamp\":%q,\"message\":{\"role\":\"user\",\"content\":\"private-body\"}}\n", yesterday.Format(time.RFC3339Nano))
	if err := os.WriteFile(file, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	m.Update(m.requestActivity(yesterday)())
	path := activityDiskPath(root)
	raw, err := os.ReadFile(path)
	if err != nil || strings.Contains(string(raw), "private-") {
		t.Fatal("missing or non-aggregate cache", err)
	}
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	warm := New(m.opts, m.cfg)
	defer warm.Close()
	text := ansi.Strip(warm.View().Content)
	if w := warm.activity.window; w == nil || w.Stats != nil || w.Start.AddDate(0, 0, w.TodayIndex).Format(time.DateOnly) != yesterday.Format(time.DateOnly) ||
		w.Counts[w.TodayIndex] != 1 || !strings.Contains(text, "■") || strings.Contains(warm.current().doc.FullText(), "Cached ") || strings.Contains(text, "Loading activity") {
		t.Fatal("first frame did not show last snapshot", text)
	}
	cmd := warm.requestActivity(now)
	if cmd == nil || warm.activity.window == nil {
		t.Fatal("warm snapshot lost before refresh")
	}
	warm.Update(cmd())
	text = ansi.Strip(warm.View().Content)
	if w := warm.activity.window; w == nil || w.Stats == nil || w.Counts[w.TodayIndex-1] != 1 || w.Counts[w.TodayIndex] != 0 || w.Stats.TodayTurns != 0 || strings.Contains(warm.current().doc.FullText(), "Cached ") {
		t.Fatal("refresh lost yesterday’s observed history", text)
	}
	if loadActivityWindow(activityDiskPath(root+"-other"), now) != nil {
		t.Fatal("leaked across agent directories")
	}
	if err := os.WriteFile(path, []byte(`{"day":"broken"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if loadActivityWindow(path, now) != nil {
		t.Fatal("corrupt cache was used")
	}
}

func TestActivityStatsCacheRoundTrip(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", os.Getenv("HOME"))
	path := activityDiskPath(t.TempDir())
	if filepath.Dir(path) != filepath.Join(os.Getenv("HOME"), ".pi", "cache", "pi-goui", "dashboard-v1") {
		t.Fatalf("unexpected cache location: %s", path)
	}
	now := time.Date(2026, 5, 15, 23, 42, 0, 0, time.UTC)
	w := activityWindowFixture(now)
	if err := saveActivityWindow(path, w); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm()&0077 != 0 {
		t.Fatal("cache file not private", err)
	}
	got := loadActivityWindow(path, now.Add(time.Minute))
	if !sameActivityData(got, &w) || !got.AsOf.Equal(now) {
		t.Fatalf("warm widget snapshot differs: %+v", got)
	}
	for _, when := range []time.Time{now.Add(18 * time.Minute), now.AddDate(0, 0, 1), now.In(time.FixedZone("Different Zone", 0))} {
		stale := loadActivityWindow(path, when)
		if stale == nil || stale.Stats != nil || stale.Counts != w.Counts || stale.TodayIndex != w.TodayIndex {
			t.Fatalf("stale stats displayed or historical tiles lost at %s: %+v", when, stale)
		}
	}
	if got := loadActivityWindow(path, now.Add(-time.Second)); got != nil {
		t.Fatal("accepted a snapshot from the future")
	}
}

func TestActivityStatsWarmFrame(t *testing.T) {
	m := testModel(t, "")
	now := time.Now()
	if err := saveActivityWindow(activityDiskPath(m.cfg.AgentDir), activityWindowFixture(now)); err != nil {
		t.Fatal(err)
	}
	warm := New(m.opts, m.cfg)
	defer warm.Close()
	if !sameActivityDate(now, time.Now()) {
		t.Skip("local day changed during startup")
	}
	if warm.activity.pending {
		t.Fatal("expected stats before background refresh")
	}
	doc := strings.Join(strings.Fields(ansi.Strip(warm.current().doc.FullText())), " ")
	for _, metric := range []string{"32 sessions · 5 active projects", "Turns 7", "Tool calls 9", "provider/model 100%", "project", "8 100%", "Reused input 32", "0 0 0 0 0 0 7"} {
		if !strings.Contains(doc, metric) {
			t.Fatalf("cached frame missing %q: %s", metric, doc)
		}
	}
}

func activityWindowFixture(now time.Time) session.ActivityWindow {
	w := session.NewActivityWindow(now)
	w.AsOf = now
	w.Counts[w.TodayIndex] = 7
	w.Stats = &session.DashboardStats{
		ActivityTotals: &session.ActivityTotals{Sessions: 32, Projects: 5},
		TodaySessions:  2, TodayTurns: 7, TodayProjects: 1, TodayTools: 9,
		Models: []session.ActivityCount{{Name: "provider/model", Count: 6}}, Projects: []session.ActivityCount{{Name: "/a/project", Count: 8}},
		Input: 101, Output: 57, CacheRead: 32, CacheWrite: 10, UsageRecorded: true, TokenKnown: session.AllTokenFields,
	}
	w.Stats.ByWeeks = make([]session.ActivityTotals, session.ActivityWeeks)
	for i := range w.Stats.ByWeeks {
		w.Stats.ByWeeks[i] = *w.Stats.ActivityTotals
	}
	return w
}

func TestActivityCacheLegacyAndBounds(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", os.Getenv("HOME"))
	path := activityDiskPath(t.TempDir())
	legacy := filepath.Join(filepath.Dir(filepath.Dir(path)), "activity-v1", filepath.Base(path))
	now := time.Date(2026, 5, 15, 23, 42, 0, 0, time.UTC)
	w := activityWindowFixture(now)
	w.AsOf = time.Time{}
	if err := saveActivityWindow(legacy, w); err != nil {
		t.Fatal(err)
	}
	if got := loadActivityWindow(path, now); got == nil || got.Stats != nil || got.Counts != w.Counts || !got.AsOf.IsZero() {
		t.Fatal("could not load old heatmap without stats")
	}
	w.AsOf = now
	w.Stats.Projects[0].Name = strings.Repeat("\\", activityCacheLimit/2)
	if err := saveActivityWindow(path, w); err != nil {
		t.Fatal(err)
	}
	if got := loadActivityWindow(path, now); got == nil || got.Stats != nil || got.Counts != w.Counts {
		t.Fatal("oversized stats should not displace the heatmap")
	}
	if err := os.WriteFile(path, make([]byte, activityCacheLimit+1), 0600); err != nil {
		t.Fatal(err)
	}
	if got := loadActivityWindow(path, now); got != nil {
		t.Fatal("accepted cache exceeding its byte budget")
	}
	w = activityWindowFixture(now)
	s := storedActivity{
		Day: now.Format(time.DateOnly), Counts: w.Counts[:], AsOf: now, Zone: "UTC",
		TokenDays: session.TokenUsageDays, Stats: &session.DashboardStats{TodaySessions: -1},
	}
	raw, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if got := loadActivityWindow(path, now); got == nil || got.Stats != nil || got.Counts != w.Counts {
		t.Fatal("invalid statistics should not be displayed")
	}
	s.Stats, s.TokenCoverage = w.Stats, false
	raw, err = json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if got := loadActivityWindow(path, now); got == nil || got.Stats == nil || got.Stats.TokenKnown != 0 || got.Stats.Input != 0 || got.Stats.TodayTurns != w.Stats.TodayTurns || got.Stats.Models != nil {
		t.Fatal("legacy cache reused unverifiable tokens or 16-week models, or lost weekly counts")
	}
	// The previous format had no token window tag and held 16-week totals.
	s.Stats, s.TokenDays = w.Stats, 0
	raw, err = json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if got := loadActivityWindow(path, now); got == nil || got.Stats != nil || got.Counts != w.Counts {
		t.Fatal("old token totals must not appear as weekly usage")
	}
}

func TestActivityStatsExpireDuringBackgroundRefresh(t *testing.T) {
	m := testModel(t, "")
	now := time.Date(2026, 5, 15, 23, 59, 55, 0, time.UTC)
	before := activityWindowFixture(now.Add(-2 * time.Minute))
	m.activity.window = &before
	cmd := m.requestActivity(now)
	if cmd == nil || !reflect.DeepEqual(m.activity.window.Stats, before.Stats) {
		t.Fatal("current stats should still display during the refresh")
	}
	next := now.Add(10 * time.Second)
	if cmd2 := m.requestActivity(next); cmd2 != nil || m.activity.window.Stats != nil || before.Stats == nil {
		t.Fatal("expired stats were not cleared without modifying the old snapshot")
	}
	m.Update(cmd())
	if m.activity.window == nil || m.activity.window.Stats != nil {
		t.Fatal("late result reintroduced expired stats")
	}
	cmd = m.requestActivity(next)
	if cmd == nil {
		t.Fatal("rollover refresh was throttled")
	}
	m.Update(cmd())
	if w := m.activity.window; w == nil || w.Stats == nil || !w.AsOf.Equal(next) {
		t.Fatal("did not publish the fresh stats")
	}
}

func TestActivityScanCancelledOnCloseKeepsCache(t *testing.T) {
	m := testModel(t, "")
	now := time.Date(2026, 5, 15, 23, 42, 0, 0, time.UTC)
	w := activityWindowFixture(now)
	path := activityDiskPath(m.cfg.AgentDir)
	if err := saveActivityWindow(path, w); err != nil {
		t.Fatal(err)
	}
	m.activity.window = &w
	cmd := m.requestActivity(now)
	if cmd == nil {
		t.Fatal("missing refresh")
	}
	m.activity.close()
	m.Update(cmd())
	if !sameActivityData(m.activity.window, &w) || !sameActivityData(loadActivityWindow(path, now), &w) {
		t.Fatal("cancelled scan replaced last good data")
	}
}

func TestActivityStatsRetainedWithinSameLocalDay(t *testing.T) {
	zone, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Skip(err)
	}
	before := time.Date(2026, 11, 1, 5, 20, 0, 0, time.UTC).In(zone)
	after := before.Add(time.Hour)
	w := activityWindowFixture(before)
	if before.Hour() != after.Hour() || activityWindowAt(&w, after).Stats == nil {
		t.Fatal("weekly and daily counts remain valid across a clock change on the same day")
	}
}
