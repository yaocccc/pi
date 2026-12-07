package ui

import (
	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"os"
	"path/filepath"
	"pi-goui/internal/core/claude"
	"pi-goui/internal/core/codex"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/render"
	"pi-goui/internal/core/session"
	"strings"
	"testing"
	"time"
)

func TestQuotaRowsFollowConfiguredLogins(t *testing.T) {
	m := testModel(t, "")
	m.current().state.Model.Provider = "unrelated"
	for _, tc := range []struct{ auth, models, want string }{
		{`{}`, `{}`, ""}, {`{"openai-codex":{"type":"oauth","access":"fixture","expires":1}}`, `{}`, "Codex"},
		{`{"anthropic":{"type":"oauth","access":"fixture","expires":1}}`, `{}`, "Claude"},
		{`{"anthropic":{"type":"oauth","access":"fixture"},"openai-codex":{"type":"oauth","access":"fixture"}}`, `{}`, "Codex Claude"},
		{`{"anthropic":{"type":"oauth","access":"fixture"},"openai-codex":{"type":"oauth","access":"fixture"}}`, `{"providers":{"openai-codex":{"modelOverrides":{"custom":{"baseUrl":"https://example.invalid"}}}}}`, "Claude"},
	} {
		for n, v := range map[string]string{"auth.json": tc.auth, "models.json": tc.models} {
			if e := os.WriteFile(filepath.Join(m.cfg.AgentDir, n), []byte(v), 0600); e != nil {
				t.Fatal(e)
			}
		}
		warm := New(m.opts, m.cfg)
		rows := warm.displayQuota()
		warm.Close()
		var labels []string
		for _, q := range rows {
			labels = append(labels, q.Label)
			if q.RemainingPercent != nil {
				t.Fatal("uncached value invented")
			}
		}
		if got := strings.Join(labels, " "); got != tc.want {
			t.Fatalf("got %q, want %q", got, tc.want)
		}
	}
}

// The status row never restyles on hover; its detail shows only after the
// pointer has rested there, and a stale timer never opens it.
func TestSidebarPlanUsageHoverPopup(t *testing.T) {
	for _, side := range []string{"right", "left"} {
		t.Run(side, func(t *testing.T) {
			m := testModel(t, "")
			m.cfg.SidebarPosition = side
			// Hide the dashboard widget so only the popup can show the heading.
			m.cfg.Dashboard = config.DashboardLayout{{ID: "plan-usage", Hidden: true}}
			m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
			cod, overall, model := 64., 22., 8.
			reset := time.Now().Add(49 * time.Hour)
			m.quotaSnapshot = codex.Snapshot{LoggedIn: true, RemainingPercent: &cod, ResetAt: reset}
			m.claudeSnapshot = claude.Snapshot{LoggedIn: true, Weekly: claude.Window{RemainingPercent: &overall, ResetAt: reset}, Models: []claude.Window{{Name: "Fable", RemainingPercent: &model, ResetAt: reset}}}
			row := m.sidebarLayout().UsageRow
			start, _ := m.sidebarContentBounds()
			if row != m.height-1 {
				t.Fatalf("usage row %d", row)
			}
			resting := m.View().Content
			before := strings.Split(ansi.Strip(resting), "\n")
			if !strings.Contains(before[row], "Cx 64%  Cl 22%  Fb 8%") || !strings.Contains(before[row], "󰑐") || strings.Contains(strings.Join(before, "\n"), "PLAN USAGE") {
				t.Fatalf("resting row: %q", before[row])
			}
			_, cmd := m.Update(tea.MouseMotionMsg{X: start + m.mainScreenX() + 1, Y: row})
			if cmd == nil || !m.usageHover.on || m.usageHover.shown {
				t.Fatal("entering the row must start the delay")
			}
			if hovering := strings.Split(m.View().Content, "\n"); strings.Contains(ansi.Strip(m.View().Content), "PLAN USAGE") || hovering[row] != strings.Split(resting, "\n")[row] {
				t.Fatal("hover restyled the row or showed the detail before the delay")
			}
			stale := usageHoverMsg{m.usageHover.seq}
			// Leaving and returning restarts the delay; the first timer is ignored.
			m.Update(tea.MouseMotionMsg{X: start + m.mainScreenX() + 1, Y: row - 1})
			if m.usageHover.on {
				t.Fatal("leaving the row kept it hovered")
			}
			m.Update(tea.MouseMotionMsg{X: start + m.mainScreenX() + 1, Y: row})
			m.Update(stale)
			if m.usageHover.shown {
				t.Fatal("stale timer opened the detail")
			}
			m.Update(usageHoverMsg{m.usageHover.seq})
			after := strings.Split(ansi.Strip(m.View().Content), "\n")
			box, x, y, ok := m.usagePopup()
			if !ok || y+len(box) != row || len(after) != len(before) {
				t.Fatalf("popup must open upward without changing the layout: ok=%v y=%d rows=%d", ok, y, len(box))
			}
			// It covers the sidebar's columns except the divider next to the
			// main pane, on either side.
			left := m.sideX() + m.mainScreenX()
			if side != "left" {
				left++
			}
			if x != left || ansi.StringWidth(box[0]) != m.sidebarWidth()-1 {
				t.Fatalf("popup x=%d width=%d, sidebar x=%d width=%d", x, ansi.StringWidth(box[0]), left, m.sidebarWidth())
			}
			divider := m.sideX() + m.mainScreenX()
			if side == "left" {
				divider += m.sidebarWidth() - 1
			}
			for i := y; i < row; i++ {
				if ansi.Cut(after[i], divider, divider+1) != "│" {
					t.Fatalf("popup covers the divider on row %d: %q", i, after[i])
				}
			}
			text := strings.Join(after[y:row], "\n")
			for _, want := range []string{"PLAN USAGE", "Codex", "64%", "Claude", "22%", "Fable", "8%", "2d1h", "━"} {
				if !strings.Contains(text, want) {
					t.Fatalf("detail lacks %q:\n%s", want, text)
				}
			}
			for i, line := range after {
				if ansi.StringWidth(line) > m.width {
					t.Fatalf("row %d overflows", i)
				}
				if (i < y || i >= row) && line != before[i] && i != row {
					t.Fatalf("row %d outside the popup changed", i)
				}
			}
			m.Update(tea.MouseMotionMsg{X: start + m.mainScreenX() + 1, Y: row - 1})
			if _, _, _, ok := m.usagePopup(); ok || strings.Contains(ansi.Strip(m.View().Content), "PLAN USAGE") {
				t.Fatal("detail stayed after the pointer left")
			}
			// Signed out: no row and nothing to hover.
			m.quotaSnapshot, m.claudeSnapshot = codex.Snapshot{}, claude.Snapshot{}
			if m.sidebarLayout().UsageRow != -1 || m.trackUsageHover(start+1, row) != nil || strings.Contains(strings.Split(ansi.Strip(m.View().Content), "\n")[row], "Cx") {
				t.Fatal("signed-out sidebar kept a usage row")
			}
		})
	}
}

func TestSignedInPlansOnSidebarStatusRowAndDashboard(t *testing.T) {
	m := testModel(t, "")
	client, _ := codexClient(t, "normal")
	m.current().client = client
	loadCodexState(t, m)
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
	m.sidebarHistory.sessions = []session.Summary{{Path: "recent.jsonl", ID: "recent", Name: "recent"}}
	cod, overall, model := 64., 95.1, 90.8
	now := time.Now()
	reset := now.Add(49 * time.Hour)
	for n := 0; n <= 4; n++ {
		if n > 0 {
			m.quotaSnapshot = codex.Snapshot{LoggedIn: true, RemainingPercent: &cod, ResetAt: reset}
		}
		if n > 1 {
			m.claudeSnapshot = claude.Snapshot{LoggedIn: true, Weekly: claude.Window{RemainingPercent: &overall, ResetAt: reset}}
			for _, name := range []string{"Fable", strings.Repeat("界", 150) + "\x1b\n"}[:n-2] {
				m.claudeSnapshot.Models = append(m.claudeSnapshot.Models, claude.Window{Name: name, RemainingPercent: &model, ResetAt: reset})
			}
		}
		ctx := m.sidebarContext()
		l := m.sidebarLayout()
		// Signed-in plans take only the pinned status row above the bottom
		// border; the navigation above it never moves.
		raw := render.Sidebar(session.State{}, nil, m.cfg.Theme, 36, 40, ctx)
		rows := strings.Split(ansi.Strip(raw), "\n")
		usageRow := -1
		if n > 0 {
			usageRow = 39
		}
		if l.UsageRow != usageRow || strings.Contains(strings.Join(rows[:39], "\n"), "%") {
			t.Fatalf("%d plan usage outside its row: %v", n, l)
		}
		if n == 3 && (!strings.Contains(rows[39], "│ 󰑐          Cx 64%  Cl 95%  Fb 91% ") || strings.Contains(rows[38], "──────")) {
			t.Fatalf("status row %q under %q", rows[39], rows[38])
		}
		if l.ProjectRow != 0 || !strings.Contains(rows[l.ProjectRow], "Select") && (ctx.ProjectName == "" || !strings.Contains(rows[l.ProjectRow], ctx.ProjectName)) || !strings.Contains(rows[l.HistoryStart], "recent") {
			t.Fatalf("%d wrong navigation rows: %v", n, l)
		}
		if n == 3 {
			board := ansi.Strip(m.dashboardDocument(m.current()).FullText())
			for _, want := range []string{"PLAN USAGE", "Codex", "64%", "Claude", "95%", "Fable", "91%"} {
				if !strings.Contains(board, want) {
					t.Fatalf("dashboard plan usage lacks %q:\n%s", want, board)
				}
			}
		}
		for _, w := range []int{8, 16, 36} {
			for _, row := range strings.Split(render.Sidebar(session.State{}, nil, m.cfg.Theme, w, 8, ctx), "\n") {
				if ansi.StringWidth(row) > w {
					t.Fatal("sidebar row overflow")
				}
			}
		}
	}
}
