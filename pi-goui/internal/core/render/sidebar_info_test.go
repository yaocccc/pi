package render

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

func TestSidebarModeGeometry(t *testing.T) {
	// Labels are already formatted by adapters; the host treats them as text.
	for _, mode := range []string{"normal x1", "fast x2.5", "ultrafast x8", "中文 mode"} {
		ctx := SidebarContext{Mode: mode, Quota: &SidebarQuota{}, History: []string{"recent"}}
		layout := SidebarGeometry(40, ctx)
		rows := strings.Split(ansi.Strip(Sidebar(session.State{}, nil, testTheme(), 36, 40, ctx)), "\n")
		if layout.ModeRow != layout.QuotaRow+1 || !strings.Contains(rows[layout.ModeRow], "Mode") || !strings.Contains(rows[layout.ModeRow], mode) {
			t.Fatal("Mode row not aligned")
		}
		if layout.ProjectRow != 5 || layout.ContextRow != 1 || layout.QuotaRow != 2 || layout.ModeRow != 3 || !strings.Contains(rows[layout.QuotaRow], "Weekly") || !strings.Contains(rows[layout.ProjectRow-1], "─") {
			t.Fatal("stats must precede the separator and project selector")
		}
		if strings.Contains(rows[layout.HistoryRow], "RECENTS") || !strings.Contains(rows[layout.NewRow], "+ New") {
			t.Fatal("Mode shifted history/action geometry incorrectly")
		}
	}
}

func TestSidebarStatsFitAtEveryHeight(t *testing.T) {
	ctx := SidebarContext{Mode: "ultrafast x8", Quota: &SidebarQuota{}, History: []string{"first", "second", "third", "fourth", "fifth"}, Todo: make([]session.PlanStep, 12), OpenCount: 30, OpenOffset: 22, HistoryOffset: 2}
	sessions := make([]SessionRow, 30)
	for i := range sessions {
		sessions[i] = SessionRow{ID: "1", Name: "Open session"}
	}
	for _, height := range []int{1, 2, 3, 4, 5, 6, 7, 8, 16, 24, 40, 60} {
		for _, width := range []int{8, 16, 24, 36} {
			layout := SidebarGeometry(height, ctx)
			raw := Sidebar(session.State{}, sessions, testTheme(), width, height, ctx)
			rows := strings.Split(ansi.Strip(raw), "\n")
			if len(rows) != height {
				t.Fatalf("height %d: got %d rows", height, len(rows))
			}
			checkWidth(t, raw, width)
			if layout.ModeRow >= 0 && layout.ModeRow < height-1 {
				if layout.ModeRow != layout.QuotaRow+1 || (width >= 9 && !strings.Contains(rows[layout.ModeRow], "Mode")) {
					t.Fatalf("missing Mode below Weekly at %dx%d", width, height)
				}
				if layout.ModeRow >= layout.ProjectRow || layout.ContextRow != 1 || layout.HistoryCount > 0 && layout.HistoryStart+layout.HistoryCount > height-1 || layout.NewRow >= height-1 || layout.OpenCount > 0 && layout.OpenStart+layout.OpenCount*SidebarSessionRows > height-1 || layout.TodoCount > 0 && layout.TodoStart+layout.TodoCount != height-1 {
					t.Fatalf("navigation overflows or stats moved: %+v", layout)
				}
				value, offset := SidebarModeValue(ctx.Mode, width-4)
				if value != "" && ansi.Cut(rows[layout.ModeRow], 2+offset, 2+offset+ansi.StringWidth(value)) != value {
					t.Fatal("mode value geometry differs from rendered row")
				}
			}
		}
	}
}

func TestSidebarInformationGeometryAndAlignment(t *testing.T) {
	tokens, percent := 124200, 12.4
	state := session.State{Name: "Current session", Cwd: "/work/project", Thinking: "high", Model: session.ModelInfo{ID: "gpt-6-astra", ContextWindow: 1000000}, Stats: session.Stats{Input: 13200000, Output: 123000, Total: 99999999, CacheRead: 96800000, Cost: 12.2, HasCost: true, ContextTokens: &tokens, ContextPercent: &percent}}
	for _, git := range []*GitStatus{nil, {Branch: "main", Modified: 2, Staged: 1, Untracked: 3}} {
		ctx := SidebarContext{Directory: state.Cwd, Git: git}
		ctx.History = []string{"Selected"}
		ctx.HistoryTabs = map[int]int{0: 0}
		layout := SidebarGeometry(36, ctx)
		raw := Sidebar(state, []SessionRow{{ID: "1", Name: "Selected", Status: "idle"}}, testTheme(), 36, 36, ctx)
		rows := strings.Split(ansi.Strip(raw), "\n")
		if strings.Contains(ansi.Strip(raw), state.Name) || strings.Contains(ansi.Strip(raw), state.Cwd) || layout.HistoryRow != layout.ProjectRow+1 {
			t.Fatal("session heading or CWD remains, or RECENTS is misplaced")
		}
		if strings.Contains(ansi.Strip(raw), "main") || layout.ContextRow != 1 {
			t.Fatal("git information must not affect the sidebar")
		}
		if !strings.Contains(rows[layout.ContextRow], "CTX ") || !strings.Contains(rows[layout.ContextRow], "12.4% 124.2K/1M") {
			t.Fatal("missing context usage")
		}
		plain := strings.Join(rows, "\n")
		for _, absent := range []string{"gpt-6-astra", "high", "TOTAL", "SESSIONS", "Weekly"} {
			if strings.Contains(plain, absent) {
				t.Fatalf("unexpected %s", absent)
			}
		}
		if !strings.Contains(rows[layout.NewRow], "+ New") || !strings.Contains(rows[layout.HistoryStart], "Selected") {
			t.Fatal("optional git row shifted actions incorrectly")
		}
		for i, row := range strings.Split(raw, "\n") {
			hasBG := strings.Contains(row, "\x1b[48;2;82;85;88m")
			if hasBG {
				t.Fatalf("selection background at wrong row %d", i)
			}
		}
	}
	state.Stats.ContextTokens = nil
	state.Stats.ContextPercent = nil
	if got := ansi.Strip(progressRow(state, testTheme(), 28)); !strings.Contains(got, "—%") || strings.Contains(got, "0.0%") {
		t.Fatalf("unknown context presented as zero: %q", got)
	}
	if number(1300000) != "1.3M" || number(123000) != "123K" || number(2400000) != "2.4M" {
		t.Fatal("incorrect compact numbers")
	}
}
func TestSidebarDoesNotDisplayDirectoryOrModel(t *testing.T) {
	state := session.State{Cwd: "/very/long/" + strings.Repeat("directory/", 20), Model: session.ModelInfo{ID: strings.Repeat("long-model-", 10)}, Thinking: "xhigh"}
	rows := strings.Split(ansi.Strip(Sidebar(state, nil, testTheme(), 32, 25)), "\n")
	if strings.Contains(strings.Join(rows, "\n"), "/very/long/") || strings.Contains(strings.Join(rows, "\n"), "long-model-") {
		t.Fatalf("directory/model handling: %q", rows[:5])
	}
	for _, width := range []int{1, 4, 8, 16, 28, 32, 48} {
		checkWidth(t, Sidebar(state, nil, testTheme(), width, 25), width)
	}
}
