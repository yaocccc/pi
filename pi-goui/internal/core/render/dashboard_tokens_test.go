package render

import (
	"math"
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

func TestDashboardNumberPromotion(t *testing.T) {
	for n, want := range map[int64]string{0: "0", 999: "999", 1000: "1K", 1250: "1.3K", 999949: "999.9K", 999950: "1M", 999949999: "999.9M", 999950000: "1B", 1_995_000_000: "2B", 999950000000: "1e+12", math.MaxInt64: "9.22e+18"} {
		if got := dashboardNumber(n); got != want {
			t.Errorf("%d -> %s, want %s", n, got, want)
		}
	}
}
func TestDashboardTokenRailAndCoverage(t *testing.T) {
	s := session.DashboardStats{Input: 9, CacheWrite: 1, TokenKnown: session.AllTokenFields, UsageRecorded: true}
	d := Dashboard{Activity: &session.ActivityWindow{Stats: &s}}
	for _, tc := range []struct {
		read  int64
		known session.TokenFields
		want  string
		fills int
	}{{0, session.AllTokenFields, "0.0%", 0}, {10, session.AllTokenFields, "50.0%", -1}, {10, session.AllTokenFields &^ session.TokenOutput, "50.0%", -1}, {10, session.AllTokenFields &^ session.TokenCacheWrite, "—", 0}, {10, 0, "—", 0}} {
		s.CacheRead, s.TokenKnown, s.CacheHit = tc.read, tc.known, nil
		if tc.want != "—" {
			r := float64(tc.read) / float64(tc.read+10)
			s.CacheHit = &r
		}
		rows := d.tokenWidget(42, testTheme()).rows
		if len(rows) != 5 || rows[2] != "" || strings.Contains(strings.Join(rows, "\n"), "Cache write") {
			t.Fatalf("expected traffic and cache-reuse groups: %q", rows)
		}
		for i, row := range rows {
			if i != 2 && ansi.StringWidth(row) != 42 {
				t.Fatal("misaligned value", row)
			}
		}
		reused := "—"
		if tc.known&session.TokenCacheRead != 0 {
			reused = dashboardNumber(tc.read)
		}
		if got := strings.Fields(ansi.Strip(rows[3])); strings.Join(got, " ") != "Reused input "+reused {
			t.Fatal("wrong reuse amount", got)
		}
		if tc.known&session.TokenOutput == 0 && !strings.HasSuffix(ansi.Strip(rows[1]), "—") {
			t.Fatal(rows[1])
		}
		last := ansi.Strip(rows[4])
		if !strings.HasSuffix(last, tc.want) || !strings.HasPrefix(last, "Cache hit ") {
			t.Fatal(last)
		}
		if tc.want != "—" && strings.Count(last, "─")+strings.Count(last, "━") != 42-len("Cache hit")-len(tc.want)-2 {
			t.Fatal("short rail", last)
		}
		if tc.fills == 0 && strings.Contains(last, "━") {
			t.Fatal("false fill", last)
		}
	}
	s.Input, s.CacheRead, s.CacheWrite, s.TokenKnown, s.CacheHit = 0, 0, 0, session.AllTokenFields, nil
	rows := d.tokenWidget(42, testTheme()).rows
	if !strings.HasSuffix(ansi.Strip(rows[4]), "—") || !strings.HasSuffix(ansi.Strip(rows[0]), "0") {
		t.Fatal("zero denominator or measured zero", rows)
	}
	s.Input = math.MaxInt64
	for w := 1; w <= 60; w++ {
		for _, row := range d.tokenWidget(w, testTheme()).rows {
			if ansi.StringWidth(row) > w {
				t.Fatalf("%d: %q", w, row)
			}
		}
	}
}
