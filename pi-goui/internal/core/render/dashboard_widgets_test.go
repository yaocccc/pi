package render

import (
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/session"
)

func dashboardFixture() Dashboard {
	window := session.NewActivityWindow(time.Date(2026, 4, 30, 12, 0, 0, 0, time.UTC))
	rate := 0.5
	window.Stats = &session.DashboardStats{CacheHit: &rate, ActivityTotals: &session.ActivityTotals{Sessions: 12, Projects: 3}, TodaySessions: 2, TodayProjects: 2, TodayTurns: 8, TodayTools: 3, Models: []session.ActivityCount{{Name: "Alpha", Count: 3}, {Name: "Beta", Count: 1}}, Projects: []session.ActivityCount{{Name: "/work/π", Count: 8}}, Input: 300, Output: 1000, CacheRead: 500, CacheWrite: 200, UsageRecorded: true, TokenKnown: session.AllTokenFields}
	window.Stats.ByWeeks = make([]session.ActivityTotals, session.ActivityWeeks)
	for i := range window.Stats.ByWeeks {
		window.Stats.ByWeeks[i] = *window.Stats.ActivityTotals
	}
	window.Counts[window.TodayIndex] = 8
	return Dashboard{Date: window.Start.AddDate(0, 0, window.TodayIndex), Activity: &window, GitReady: true, Git: &GitStatus{Branch: "main", ChangedFiles: 1, Modified: 1, LinesKnown: true, AddedLines: 12, DeletedLines: 3}, Shortcuts: []DashboardShortcut{{Key: "alt+r", Label: "Resume session"}, {Key: "/hotkeys", Label: "View all shortcuts"}}}
}
func TestDashboardWidgetSnapshots(t *testing.T) {
	d := dashboardFixture()
	doc := d.Document(90, 4, testTheme())
	s := ansi.Strip(doc.FullText())
	for _, want := range []string{"A quiet place to work.", "Thursday, April 30", "12 sessions · 3 active projects", "Sessions 2", "Turns 8", "Active projects 2", "Tool calls 3", "main · 1 changed file", "+12 −3", "Alpha 75%", "Beta 25%", "TOKEN USAGE 7 days", "7 days · turns", "Output 1K", "Reused input 500", "50.0%", "8 100%", "0 0 0 0 0 0 8", "alt+r Resume session", "/hotkeys"} {
		if !strings.Contains(strings.Join(strings.Fields(s), " "), want) {
			t.Fatalf("missing %q:\n%s", want, s)
		}
	}
	if doc.LineCount() <= 4 {
		t.Fatal("document cropped to viewport")
	}
}
func TestDashboardFourCountsNoPartialDayComparison(t *testing.T) {
	rows := dashboardFixture().todayWidget(40, testTheme()).rows
	if len(rows) != 4 {
		t.Fatal(rows)
	}
	for _, row := range rows {
		if ansi.StringWidth(row) != 40 {
			t.Fatalf("ragged value column: %q", row)
		}
	}
}

func TestDashboardHeaderScopeRightAligned(t *testing.T) {
	for _, widget := range dashboardWidgets {
		for _, w := range []int{24, 31, 46} {
			rows := widget.header(w, testTheme())
			if widget.scope != "" {
				last := rows[len(rows)-1]
				if ansi.StringWidth(last) != w || !strings.HasSuffix(ansi.Strip(last), widget.scope) || strings.Contains(ansi.Strip(last), " · 7 days") || strings.Contains(widget.scope, "Last") {
					t.Fatalf("scope at %d: %q", w, rows)
				}
			}
		}
	}
	// A scope wrapping in the right column cannot start its body a row
	// below the adjacent widget.
	doc := dashboardFixture().Document(74, 24, testTheme())
	for i := 0; i < doc.LineCount(); i++ {
		line := ansi.Strip(doc.Line(i))
		if strings.Contains(line, "main · 1 changed file") {
			if !strings.Contains(line, "━") {
				t.Fatal("unaligned Worktree/model bodies", line)
			}
			return
		}
	}
	t.Fatal("missing worktree")
}

func TestDashboardModelStackMatchesLegend(t *testing.T) {
	d := dashboardFixture()
	theme := testTheme()
	d.Activity.Stats.Models = []session.ActivityCount{{Name: "Z", Count: 44}, {Name: "A", Count: 28}, {Name: "B", Count: 12}, {Name: "C", Count: 10}, {Name: "D", Count: 6}}
	rows := d.modelWidget(53, theme).rows // 50 filled cells; Other (16%) outranks B.
	want := strings.Repeat("━", 22) + " " + strings.Repeat("━", 14) + " " + strings.Repeat("━", 8) + " " + strings.Repeat("━", 6)
	if len(rows) != 5 || ansi.Strip(rows[0]) != want || !strings.Contains(rows[0], paint(strings.Repeat("━", 8), theme.Muted)) {
		t.Fatalf("unexpected model stack: %v", rows)
	}
	for i, label := range []string{"■ Z 44%", "■ A 28%", "■ Other 16%", "■ B 12%"} {
		if got := strings.Join(strings.Fields(ansi.Strip(rows[i+1])), " "); got != label {
			t.Fatalf("legend row %d: %q, want %q", i, got, label)
		}
	}
	d.Activity.Stats.Models = d.Activity.Stats.Models[:4]
	rows = d.modelWidget(53, theme).rows
	if len(rows) != 5 || !strings.Contains(ansi.Strip(rows[4]), "■ C") || strings.Contains(strings.Join(rows, "\n"), "Other") {
		t.Fatalf("four models should be displayed individually: %v", rows)
	}
}

func TestDashboardConfiguredFlowAndHeatmap(t *testing.T) {
	d := dashboardFixture()
	d.Layout = config.DashboardLayout{{ID: "today"}, {ID: "worktree", Hidden: true}, {ID: "activity"}}
	doc := d.Document(124, 45, testTheme())
	a := doc.dashboardActivity
	head := ansi.Strip(doc.Line(a.gridRow - 2))
	if strings.Index(head, "TODAY") < 0 || strings.Index(head, "ACTIVITY") < strings.Index(head, "TODAY") || strings.Contains(ansi.Strip(doc.FullText()), "WORKTREE") || a.columns != 23 || !strings.Contains(head, "23 weeks") {
		t.Fatalf("hidden/reordered widgets left holes: %s", head)
	}
	x := a.left + (a.columns-1)*a.stride
	if cell, ok := doc.DashboardActivityAt(a.gridRow+d.Activity.TodayIndex%7, x); !ok || cell.Count != 8 {
		t.Fatal("misplaced reordered heatmap", cell)
	}
	d.Layout = d.Layout.Normalized()
	for i := range d.Layout {
		d.Layout[i].Hidden = true
	}
	doc = d.Document(124, 45, testTheme())
	content := strings.TrimSpace(ansi.Strip(doc.FullText()))
	if !doc.IsDashboard || doc.dashboardActivity != nil || len(strings.Split(content, "\n")) != 2 || !strings.Contains(content, "A quiet place to work.") {
		t.Fatal("all-off should show only the welcome and date", content)
	}
}

func TestDashboardIncompleteRowsKeepTheirColumn(t *testing.T) {
	d := dashboardFixture()
	for _, width := range []int{51, 74, 123, 124} {
		d.Layout = nil
		full := d.Document(width, 60, testTheme())
		ref := full.dashboardActivity
		start := ansi.Strip(full.Line(ref.gridRow - 2))
		// The Activity header ends with its right-aligned week count.
		right := strings.Index(start, "weeks") + len("weeks")
		colWidth := ansi.StringWidth(start[:right]) - ref.left
		for _, n := range []int{1, 3, 5, 7} {
			layout := config.DashboardLayout{{ID: "today"}, {ID: "worktree"}, {ID: "model-usage"}, {ID: "token-usage"}, {ID: "project-activity"}, {ID: "weekly-activity"}}
			d.Layout = append(layout[:n-1:n-1], config.DashboardWidget{ID: "activity"}).Normalized()
			for i := n; i < len(d.Layout); i++ {
				d.Layout[i].Hidden = true
			}
			doc := d.Document(width, 60, testTheme())
			a := doc.dashboardActivity
			left := ref.left
			if n == 1 {
				left = (width - colWidth) / 2
			}
			header := ansi.Strip(doc.Line(a.gridRow - 2))
			if a.left != left || a.columns != ref.columns || ansi.StringWidth(header) != left+colWidth || !strings.HasPrefix(header, strings.Repeat(" ", left)+"■ ACTIVITY") {
				t.Fatalf("%d widgets at width %d: wrong last cell: %q, want x=%d w=%d", n, width, header, left, colWidth)
			}
			row := a.gridRow + d.Activity.TodayIndex%7
			if cell, ok := doc.DashboardActivityAt(row, left+(a.columns-1)*a.stride); !ok || cell.Count != 8 {
				t.Fatal("last cell lost hover after placement", cell)
			}
		}
	}
}

func TestEmptyWelcomeOmitsOnlyTheGreetingRow(t *testing.T) {
	d := dashboardFixture()
	original := d.Document(72, 8, testTheme())
	blank := ""
	d.Welcome = &blank
	doc := d.Document(72, 8, testTheme())
	if doc.LineCount() != original.LineCount()-1 || strings.TrimSpace(ansi.Strip(doc.Line(0))) != d.Date.Format("Monday, January 2") {
		t.Fatal("hidden greeting left a placeholder or removed the date")
	}
}

func TestDashboardWelcomePreservesSafeMultilineText(t *testing.T) {
	d := dashboardFixture()
	text := "第一行\r\n\r\n\x1b[31mline  two\x1b[0m\r下一行"
	d.Welcome = &text
	doc := d.Document(44, 24, testTheme())
	for i := 0; i < doc.LineCount(); i++ {
		if strings.TrimSpace(ansi.Strip(doc.Line(i))) != "第一行" {
			continue
		}
		for j, want := range []string{"第一行", "", "line  two", "下一行"} {
			line := ansi.Strip(doc.Line(i + j))
			if strings.TrimSpace(line) != want || strings.Contains(doc.Line(i+j), "\x1b[31m") {
				t.Fatal(line)
			}
			if want != "" && ansi.StringWidth(line)-ansi.StringWidth(want) != (44-ansi.StringWidth(want))/2 {
				t.Fatalf("not centered: %q", line)
			}
		}
		return
	}
	t.Fatal("welcome is missing")
}
func TestDashboardShortContentBalancesVerticalPadding(t *testing.T) {
	d := dashboardFixture()
	d.Layout = config.DashboardLayout(nil).Normalized()
	for i := range d.Layout {
		d.Layout[i].Hidden = d.Layout[i].ID != "today"
	}
	for _, height := range []int{24, 48, 80} {
		doc := d.Document(100, height, testTheme())
		first, last := 0, doc.LineCount()-1
		for strings.TrimSpace(ansi.Strip(doc.Line(first))) == "" {
			first++
		}
		for strings.TrimSpace(ansi.Strip(doc.Line(last))) == "" {
			last--
		}
		bottom := height - 1 - last
		if first <= 2 || bottom < first || bottom-first > 1 || doc.LineCount() > height {
			t.Fatalf("height=%d, content=%d..%d, doc=%d", height, first, last, doc.LineCount())
		}
	}
}
func TestDashboardResponsiveBandsAndStableIDs(t *testing.T) {
	d := dashboardFixture()
	seen := map[string]bool{}
	for _, widget := range dashboardWidgets {
		if seen[widget.id] || widget.id == "" {
			t.Fatal(widget.id)
		}
		seen[widget.id] = true
	}
	for _, tc := range []struct{ width, cols int }{{32, 1}, {67, 1}, {68, 2}, {74, 2}, {106, 2}, {240, 2}} {
		doc := d.Document(tc.width, 1, testTheme())
		line := ansi.Strip(doc.Line(3))
		for i, widget := range dashboardWidgets {
			if strings.Contains(line, widget.title) != (i < tc.cols) {
				t.Fatalf("width %d headings: %s", tc.width, line)
			}
			if !strings.Contains(ansi.Strip(doc.FullText()), widget.title) {
				t.Fatal(widget.title)
			}
		}
	}
	d.Activity.Stats.Models[0].Name = "\x1b]0;pwn\a" + strings.Repeat("👩‍💻工作台", 8) + "\nEND"
	for width := 1; width <= 134; width++ {
		doc := d.Document(width, 4, testTheme())
		for i := 0; i < doc.LineCount(); i++ {
			l := doc.Line(i)
			if ansi.StringWidth(l) > width || strings.Contains(l, "pwn") {
				t.Fatalf("width %d: %q", width, l)
			}
		}
		if width >= 31 && !strings.Contains(ansi.Strip(doc.FullText()), "END") {
			t.Fatalf("model name lost at %d", width)
		}
	}
}
func TestDashboardUnavailableAndMeasuredZero(t *testing.T) {
	d := dashboardFixture()
	d.Activity = nil
	d.Git = nil
	d.GitReady = false
	d.ActivityLoading = true
	s := ansi.Strip(d.Document(80, 5, testTheme()).FullText())
	if !strings.Contains(s, "Checking Git…") || !strings.Contains(s, "Loading history…") || strings.Contains(s, "Turns 0") {
		t.Fatal(s)
	}
	d = dashboardFixture()
	d.Activity.Stats = &session.DashboardStats{Models: []session.ActivityCount{}}
	d.Git = &GitStatus{Branch: "main"}
	s = ansi.Strip(d.Document(80, 5, testTheme()).FullText())
	for _, want := range []string{"No model activity", "No project activity", "Uncached input", "Tracked lines unavailable", "main · clean"} {
		if !strings.Contains(s, want) {
			t.Fatal(want, s)
		}
	}
}
