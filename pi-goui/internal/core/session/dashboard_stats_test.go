package session

import (
	"context"
	"fmt"
	"reflect"
	"testing"
	"time"
)

func dashboardAssistant(id string, at time.Time, model, usage string) string {
	return fmt.Sprintf(`{"type":"message","id":%q,"timestamp":%q,"message":{"role":"assistant","model":%q,"usage":%s,"content":[{"type":"toolCall","arguments":{"type":"toolCall"}},{"type":"text","text":"toolCall"},{"type":"toolCall"}]}}`, id, at.Format(time.RFC3339), model, usage)
}
func TestDashboardRecordedStats(t *testing.T) {
	root := t.TempDir()
	ctx := context.Background()
	now := time.Date(2026, 4, 18, 13, 35, 0, 0, time.UTC)
	user := func(id string, at time.Time) string {
		return activityEntry(id, at.Format(time.RFC3339), "user", "prompt")
	}
	first := NewActivityWindow(now).Start.AddDate(0, 0, 7*(ActivityWeeks-DashboardWeeks))
	prompt := user("p1", now)
	reply := dashboardAssistant("a1", now, "z", `{"input":12,"output":3,"cacheRead":5,"cacheWrite":2,"cost":{"input":1}}`)
	file := activityFixture(t, root, "z/prj", "original", "", prompt, reply, dashboardAssistant("a0", first, "a", `{}`), dashboardAssistant("expired", first.Add(-time.Second), "expired", `{"input":500}`), user("seven", now.AddDate(0, 0, -6)), user("eight", now.AddDate(0, 0, -7)))
	activityFixture(t, root, "a/prj", "fork", file, prompt, reply, user("p2", now.Add(-23*time.Hour)), user("p3", now.Add(-24*time.Hour)), activityEntry("result", now.Format(time.RFC3339), "toolResult", "completed"))
	w, c, err := (ActivityCache{}).Refresh(ctx, root, now)
	if err != nil {
		t.Fatal(err)
	}
	s := w.Stats
	if s == nil || s.TodayTurns != 1 || s.TodaySessions != 2 || s.TodayProjects != 2 || s.TodayTools != 2 {
		t.Fatalf("today: %+v", s)
	}
	if !reflect.DeepEqual(s.Projects, []ActivityCount{{"/a/prj", 2}, {"/z/prj", 2}}) || !reflect.DeepEqual(s.Models, []ActivityCount{{"z", 1}}) {
		t.Fatalf("distributions: %+v", s)
	}
	if s.ActivityTotals == nil || *s.ActivityTotals != (ActivityTotals{Sessions: 2, Projects: 2}) {
		t.Fatal("heatmap contributors not deduplicated", s.ActivityTotals)
	}
	if !s.UsageRecorded || s.TokenKnown != AllTokenFields || s.Input != 12 || s.Output != 3 || s.CacheRead != 5 || s.CacheWrite != 2 {
		t.Fatalf("usage: %+v", s)
	}
	if got := w.Counts[w.TodayIndex-6 : w.TodayIndex+1]; !reflect.DeepEqual(got, []int{1, 0, 0, 0, 0, 2, 1}) {
		t.Fatalf("weekly turns: %v", got)
	}
	w2, c2, err := c.Refresh(ctx, root, now.Add(time.Hour))
	if err != nil || &c.files[file].messages[0] != &c2.files[file].messages[0] || w2.Counts != w.Counts {
		t.Fatalf("cache/hour rollover: %+v, %v", w2, err)
	}
	rolled, _, err := c2.Refresh(ctx, root, now.AddDate(0, 0, 2))
	if err != nil || rolled.Stats.TodayTools != 0 || rolled.Stats.TodaySessions != 0 || !reflect.DeepEqual(rolled.Stats.Models, []ActivityCount{{"z", 1}}) {
		t.Fatalf("daily/weekly rollover: %+v, %v", rolled, err)
	}
}
func TestDashboardTokenFieldCoverage(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		label, first, second string
		known                TokenFields
		input                int64
	}{
		{"zero", `{"input":0,"output":1,"cacheRead":0,"cacheWrite":0}`, `{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}`, AllTokenFields, 0},
		{"partial", `{"input":2,"cacheRead":0,"cacheWrite":3}`, `{"input":4,"output":6,"cacheRead":0,"cacheWrite":null}`, AllTokenFields, 6},
		{"absent first", `null`, `{"input":3}`, TokenInput, 3}, {"absent last", `{"input":3}`, `{}`, TokenInput, 3},
		{"malformed field", `{"input":2,"output":1,"cacheRead":"bad"}`, `{"input":0,"output":-2,"cacheRead":0}`, TokenInput | TokenOutput | TokenCacheRead, 2},
		{"overflow", `{"input":9223372036854775807,"output":0}`, `{"input":1,"output":7}`, TokenOutput, 0},
	} {
		t.Run(tc.label, func(t *testing.T) {
			root := t.TempDir()
			activityFixture(t, root, "p", "s", "", dashboardAssistant("a", now, "m", tc.first), dashboardAssistant("b", now, "m", tc.second))
			w, _, err := (ActivityCache{}).Refresh(context.Background(), root, now)
			if err != nil || w.Stats == nil || w.Stats.TokenKnown != tc.known || w.Stats.Input != tc.input {
				t.Fatalf("%v %+v", err, w.Stats)
			}
		})
	}
}
func TestDashboardActivityContributorsMatchVisibleWeeks(t *testing.T) {
	now := time.Date(2026, 11, 27, 12, 0, 0, 0, time.UTC)
	root := t.TempDir()
	for _, x := range []struct {
		id    string
		weeks int
	}{{"current", 0}, {"previous", 3}, {"old", 19}} {
		date := now.AddDate(0, 0, -7*x.weeks)
		activityFixture(t, root, x.id, x.id, "", activityEntry(x.id, date.Format(time.RFC3339), "user", "q"), activityEntry(x.id+"2", date.Add(time.Second).Format(time.RFC3339), "user", "q"))
	}
	w, _, err := (ActivityCache{}).Refresh(context.Background(), root, now)
	if err != nil {
		t.Fatal(err)
	}
	for weeks, num := range map[int]int{1: 1, 4: 2, 16: 2, 23: 3, 26: 3} {
		if got := w.Stats.TotalsForWeeks(weeks); got == nil || *got != (ActivityTotals{Sessions: num, Projects: num}) {
			t.Fatalf("%d weeks: %+v", weeks, got)
		}
	}
}

func TestDashboardCacheHitUsesSameResponseCoverage(t *testing.T) {
	now, root := time.Now(), t.TempDir()
	activityFixture(t, root, "p", "s", "", dashboardAssistant("complete", now, "m", `{"input":5,"cacheRead":5,"cacheWrite":0}`),
		dashboardAssistant("partial", now, "m", `{"input":100,"output":3}`), dashboardAssistant("unmetered", now, "m", "null"))
	w, _, e := (ActivityCache{}).Refresh(context.Background(), root, now)
	if e != nil || w.Stats.Input != 105 || w.Stats.Output != 3 || w.Stats.CacheHit == nil || *w.Stats.CacheHit != 0.5 {
		t.Fatalf("missing input categories poisoned totals or distorted cache hits: %+v, %v", w.Stats, e)
	}
}
func TestDashboardTokensUseLastSevenLocalDays(t *testing.T) {
	ctx, root := context.Background(), t.TempDir()
	zone := time.FixedZone("UTC+8", 8*60*60)
	now := time.Date(2026, 5, 2, 14, 0, 0, 0, zone)
	first := time.Date(2026, 4, 26, 0, 0, 0, 0, zone)
	usage := `{"input":1,"output":2,"cacheRead":3,"cacheWrite":4}`
	activityFixture(t, root, "p", "s", "",
		dashboardAssistant("old", first.Add(-time.Second).UTC(), "older model", usage),
		dashboardAssistant("first", first.UTC(), "model", usage),
		dashboardAssistant("today", now, "model", usage))
	cache := ActivityCache{}
	for i, want := range []int64{2, 1, 0} {
		day := []int{0, 1, 7}[i]
		w, next, err := cache.Refresh(ctx, root, now.AddDate(0, 0, day))
		if err != nil {
			t.Fatal(err)
		}
		s := w.Stats
		if s.UsageRecorded != (want > 0) || s.Input != want || s.Output != 2*want || s.CacheRead != 3*want || s.CacheWrite != 4*want {
			t.Fatalf("token totals on day +%d: %+v", day, s)
		}
		if (want == 0 && len(s.Models) != 0) || (want > 0 && !reflect.DeepEqual(s.Models, []ActivityCount{{"model", int(want)}})) {
			t.Fatal("model usage includes responses outside the weekly window", s.Models)
		}
		cache = next
	}
}

func TestDashboardUsageDegradationAndDSTFold(t *testing.T) {
	root := t.TempDir()
	zone, err := time.LoadLocation("America/New_York")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 1, 6, 40, 0, 0, time.UTC).In(zone)
	activityFixture(t, root, "p", "session", "", activityEntry("u1", "2026-11-01T01:25:00-04:00", "user", "one"), activityEntry("u2", "2026-11-01T01:10:00-05:00", "user", "two"), dashboardAssistant("bad", now, "m", `{"input":"missing"}`), dashboardAssistant("null", now, "m", `null`))
	w, _, err := (ActivityCache{}).Refresh(context.Background(), root, now)
	if err != nil || w.Stats == nil || w.Stats.UsageRecorded || w.Counts[w.TodayIndex] != 2 || w.Stats.TodayTurns != 2 || !reflect.DeepEqual(w.Stats.Models, []ActivityCount{{"m", 2}}) {
		t.Fatalf("fold / malformed usage: %+v, %v", w.Stats, err)
	}
	if NewActivityWindow(now).Stats != nil {
		t.Fatal("placeholder should not impersonate a scanned snapshot")
	}
}
