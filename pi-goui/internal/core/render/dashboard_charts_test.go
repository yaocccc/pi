package render

import (
	"math"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

func TestChartProjectScaleAndNumericColumns(t *testing.T) {
	items := []session.ActivityCount{{Name: "/src/api", Count: 8}, {Name: "/lab/api", Count: 4}, {Name: "/b/三", Count: 3}, {Name: "/d/tool", Count: 2}, {Name: "/z/f", Count: 1}, {Name: "/x/q", Count: 1}}
	rows := projectDistribution(items, 46, testTheme()).rows
	if len(rows) != 5 {
		t.Fatal(rows)
	}
	for i, r := range rows {
		rows[i] = ansi.Strip(r)
		if ansi.StringWidth(rows[i]) != 46 {
			t.Fatalf("un-aligned row %q", rows[i])
		}
	}
	if !strings.Contains(rows[0], "/src/api") || !strings.Contains(rows[1], "/lab/api") || !strings.Contains(rows[0], strings.Repeat("█", 18)) || !strings.Contains(rows[1], strings.Repeat("█", 9)) || !strings.Contains(rows[2], strings.Repeat("█", 6)+"▊") {
		t.Fatal(rows)
	}
	for i, want := range []string{"8 42%", "4 21%", "3 16%", "2 11%", "2 11%"} {
		if !strings.HasSuffix(rows[i], want) {
			t.Fatal(i, rows[i])
		}
	}
	if !strings.HasPrefix(rows[4], "Other") {
		t.Fatal(rows[4])
	}
	// Other can itself be the largest displayed row. Percentages still use all turns.
	for i := 0; i < 8; i++ {
		items = append(items, session.ActivityCount{Name: "/tail", Count: 1})
	}
	rows = projectDistribution(items, 46, testTheme()).rows
	if !strings.Contains(rows[4], strings.Repeat("█", 18)) || !strings.HasSuffix(ansi.Strip(rows[4]), "10 37%") || strings.Contains(rows[0], strings.Repeat("█", 18)) {
		t.Fatal(rows)
	}
}

func TestChartProjectsZero(t *testing.T) {
	theme := testTheme()
	for _, tc := range []struct {
		counts []session.ActivityCount
		last   string
	}{
		{nil, "No project activity"},
		{[]session.ActivityCount{{Name: "idle", Count: 0}}, "0 —"},
		{[]session.ActivityCount{{Name: "one", Count: 1}, {Name: "idle", Count: 0}}, "0 0%"},
	} {
		rows := projectDistribution(tc.counts, 32, theme).rows
		last := ansi.Strip(rows[len(rows)-1])
		if !strings.HasSuffix(strings.Join(strings.Fields(last), " "), tc.last) || strings.ContainsAny(last, "█▏▎▍▌▋▊▉") {
			t.Fatal(last)
		}
	}
}

func TestChartProjectsLongUnicodeLargeCount(t *testing.T) {
	items := []session.ActivityCount{{Name: "/a/\x1b]0;INJECTED\a" + strings.Repeat("长名👩‍💻", 30), Count: 123}, {Name: "/b/普通", Count: 1}}
	for w := 1; w <= 46; w++ {
		rows := projectDistribution(items, w, testTheme()).rows
		for _, r := range rows {
			if ansi.StringWidth(r) > w || strings.Contains(r, "INJECTED") {
				t.Fatal(w, r)
			}
		}
		if w == 31 {
			s := ansi.Strip(rows[0])
			if strings.Count(s, "█") < 12 || !strings.Contains(s, "…") || !strings.HasSuffix(s, "123 99%") {
				t.Fatal(s)
			}
		}
	}
	items = nil
	for i := 0; i < 8; i++ {
		items = append(items, session.ActivityCount{Name: strconv.Itoa(i), Count: math.MaxInt64})
	}
	rows := projectDistribution(items, 46, testTheme()).rows
	if !strings.Contains(ansi.Strip(rows[4]), "36893488147419103228 50%") {
		t.Fatal(rows[4])
	}
}

func weeklyChartFixture(counts [7]int) Dashboard {
	w := session.NewActivityWindow(time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC))
	copy(w.Counts[w.TodayIndex-6:], counts[:])
	w.Stats = &session.DashboardStats{}
	return Dashboard{Activity: &w}
}

func TestChartWeeklyBaselineAndTodayColor(t *testing.T) {
	theme := testTheme()
	d := weeklyChartFixture([7]int{32, 0, 8, 4, 0, 31, 1})
	rows := d.weeklyWidget(35, theme).rows
	if len(rows) != 6 {
		t.Fatal(rows)
	}
	if !strings.Contains(rows[0], paint("██", theme.Muted)) || strings.Contains(rows[0], paint("██", theme.Accent)) || !strings.Contains(rows[3], paint("▁▁", theme.Accent)) || !strings.Contains(rows[0], paint("▇▇", theme.Muted)) {
		t.Fatal(rows[:4])
	}
	for i := 0; i < 4; i++ {
		if ansi.Cut(ansi.Strip(rows[i]), 4, 7) != "   " {
			t.Fatalf("zero got height: %q", rows[i])
		}
	}
	if ansi.StringWidth(rows[4]) != 27 {
		t.Fatal("spread a compact week across empty columns", rows[4])
	}
	if strings.Join(strings.Fields(ansi.Strip(rows[4])), " ") != "Sat Sun Mon Tue Wed Thu Fri" || !strings.Contains(rows[4], paint("Fri", theme.Accent)) || !strings.Contains(rows[5], paint("1", theme.Text)) || strings.Join(strings.Fields(ansi.Strip(rows[5])), " ") != "32 0 8 4 0 31 1" {
		t.Fatal(rows[4:])
	}
}

func TestChartWeeklyZeroMissingAndExtremes(t *testing.T) {
	d := weeklyChartFixture([7]int{})
	theme := testTheme()
	rows := d.weeklyWidget(31, theme).rows
	for _, r := range rows[:4] {
		if strings.TrimSpace(ansi.Strip(r)) != "" {
			t.Fatal("false bar", r)
		}
	}
	if strings.Join(strings.Fields(ansi.Strip(rows[5])), " ") != "0 0 0 0 0 0 0" {
		t.Fatal(rows)
	}
	idx := d.Activity.TodayIndex
	d.Activity.Counts[idx] = math.MaxInt64
	for w := 1; w <= 47; w++ {
		rows = d.weeklyWidget(w, theme).rows
		var text strings.Builder
		for _, r := range rows {
			if ansi.StringWidth(r) > w {
				t.Fatalf("width %d: %q", w, r)
			}
			text.WriteString(ansi.Strip(r))
		}
		joined := strings.Join(strings.Fields(text.String()), "")
		for _, required := range []string{"Sat", "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "9223372036854775807"} {
			if !strings.Contains(joined, required) {
				t.Fatalf("width %d lost %s: %s", w, required, joined)
			}
		}
	}
	d.Activity.Stats = nil
	if got := ansi.Strip(d.weeklyWidget(31, theme).rows[0]); got != "History unavailable" {
		t.Fatal(got)
	}
	if got := ansi.Strip(d.projectWidget(31, theme).rows[0]); got != "History unavailable" {
		t.Fatal(got)
	}
}
