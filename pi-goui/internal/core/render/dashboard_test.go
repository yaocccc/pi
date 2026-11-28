package render

import (
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

func TestDashboardActivityMatrix(t *testing.T) {
	window := session.NewActivityWindow(time.Date(2026, 4, 30, 0, 0, 0, 0, time.UTC))
	window.Counts[0], window.Counts[1], window.Counts[window.TodayIndex] = 2, 7, 10
	for _, tc := range []struct{ width, cols int }{{12, 6}, {24, 11}, {52, 24}, {100, 22}} {
		doc := (Dashboard{Activity: &window}).Document(tc.width, 36, testTheme())
		a := doc.dashboardActivity
		firstWeek := session.ActivityWeeks - tc.cols
		if a.columns != tc.cols || strings.Count(doc.FullText(), activityGlyph) < window.TodayIndex+1-firstWeek*7 {
			t.Fatalf("expected daily tiles through today at width %d", tc.width)
		}
		for i := 0; i < doc.LineCount(); i++ {
			if ansi.StringWidth(doc.Line(i)) > tc.width {
				t.Fatalf("overflow: %q", doc.Line(i))
			}
		}
		for day := firstWeek * 7; day <= window.TodayIndex; day++ {
			want := window.Counts[day]
			date := window.Start.AddDate(0, 0, day)
			weekday := (int(date.Weekday()) + 6) % 7
			col := day/7 - firstWeek
			row, x := a.gridRow+weekday, a.left+a.stride*col
			if ansi.Cut(ansi.Strip(doc.Line(row)), x, x+1) != activityGlyph {
				t.Fatal("missing weekday tile", date)
			}
			got, ok := doc.DashboardActivityAt(row, x)
			if !ok || got.Count != want || !got.Date.Equal(window.Start.AddDate(0, 0, day)) {
				t.Fatalf("bad daily tooltip: %+v", got)
			}
			if col+1 < tc.cols && day+7 <= window.TodayIndex {
				if _, ok := doc.DashboardActivityAt(row, x+1); ok {
					t.Fatal("gap responded to hover")
				}
				next, ok := doc.DashboardActivityAt(row, a.left+a.stride*(col+1))
				if !ok || !next.Date.Equal(date.AddDate(0, 0, 7)) {
					t.Fatal("adjacent week not hoverable", date)
				}
			}
		}
		// The window starts Monday and ends Thursday. Future days
		// must be empty, not zero-count interactive tiles.
		for _, p := range [][2]int{{session.ActivityWeeks - 1, 4}, {session.ActivityWeeks - 1, 5}, {session.ActivityWeeks - 1, 6}} {
			row, x := a.gridRow+p[1], a.left+a.stride*(p[0]-firstWeek)
			if _, ok := doc.DashboardActivityAt(row, x); ok || ansi.Cut(ansi.Strip(doc.Line(row)), x, x+1) == activityGlyph {
				t.Fatal("unexpected tile outside date window", p)
			}
		}
		if _, ok := doc.DashboardActivityAt(a.gridRow+7, a.left); ok {
			t.Fatal("hover on separator or summary")
		}

		if tc.width >= 24 {
			text := ansi.Strip(doc.FullText())
			if !strings.Contains(text, "ACTIVITY") || strings.Contains(text, "Today:") || strings.Contains(text, "26 weeks:") {
				t.Fatal(text)
			}
			for _, s := range []string{"Mon", "Sun", "03-01"} {
				if strings.Contains(text, s) {
					t.Fatal("calendar label leaked")
				}
			}
		}
	}
}

func TestDashboardPulseChangesOnlyLoadingGrid(t *testing.T) {
	w := session.NewActivityWindow(time.Now())
	doc := (Dashboard{Activity: &w, ActivityLoading: true}).Document(80, 2, testTheme())
	a := doc.dashboardActivity
	visible := []string{doc.Line(a.gridRow)}
	old := visible[0]
	doc.DashboardActivityPulse(visible, a.gridRow, 8)
	if visible[0] == old || ansi.Strip(visible[0]) != ansi.Strip(old) {
		t.Fatalf("pulse changed geometry: %q -> %q", ansi.Strip(old), ansi.Strip(visible[0]))
	}
	if _, ok := doc.DashboardActivityAt(a.gridRow, 0); ok {
		t.Fatal("loading cell has tooltip")
	}
}

func TestActivityPaletteTracksThemeAccent(t *testing.T) {
	theme := testTheme()
	theme.Background = "#202020"
	theme.Accent = "#66ccff"
	cool := activityPalette(theme)
	theme.Accent = "#ff9933"
	warm := activityPalette(theme)
	for i := range warm {
		if warm[i] == cool[i] || (i > 0 && warm[i] == warm[i-1]) {
			t.Fatalf("activity shade %d did not vary", i)
		}
	}
	if warm[len(warm)-1] != paint(activityGlyph, theme.Accent) {
		t.Fatal("highest activity should use the theme accent")
	}
}

func TestDashboardGridHasPaddingWithoutLegendOrCaption(t *testing.T) {
	w := session.NewActivityWindow(time.Now())
	doc := (Dashboard{Activity: &w}).Document(90, 40, testTheme())
	text := ansi.Strip(doc.FullText())
	if strings.Contains(text, "All projects ·") || strings.Contains(text, "Less") || strings.Contains(text, "More") {
		t.Fatal(text)
	}
	layout := doc.dashboardActivity
	if layout.left != 4 || layout.gridRow < 7 || doc.Line(0) != "" || doc.Line(1) != "" || !strings.Contains(ansi.Strip(doc.Line(layout.gridRow-2)), "■ ACTIVITY") {
		t.Fatalf("misplaced grid: %+v", layout)
	}
}
