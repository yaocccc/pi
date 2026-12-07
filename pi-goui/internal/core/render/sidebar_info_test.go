package render

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

func TestSidebarStartsAtProjectSelector(t *testing.T) {
	// Context usage and the Codex mode live in the editor footer, plan usage
	// on the dashboard: nothing precedes the project selector.
	ctx := SidebarContext{History: []string{"recent"}}
	layout := SidebarGeometry(40, ctx)
	rows := strings.Split(ansi.Strip(Sidebar(session.State{}, nil, testTheme(), 36, 40, ctx)), "\n")
	if layout.ProjectRow != 0 || !strings.Contains(rows[0], "Select") || !strings.Contains(rows[layout.NewRow], "+ New") || layout.NewRow != SidebarNewRow+SidebarHistoryRows {
		t.Fatalf("header left a stray row: %+v %q", layout, rows[:4])
	}
	if strings.Contains(rows[layout.HistoryRow], "RECENTS") {
		t.Fatal("history/action geometry shifted")
	}
	for _, absent := range []string{"Mode", "CTX", "Codex", "Claude", "%"} {
		if strings.Contains(strings.Join(rows, "\n"), absent) {
			t.Fatalf("unexpected %s", absent)
		}
	}
}

func TestSidebarStatsFitAtEveryHeight(t *testing.T) {
	ctx := SidebarContext{History: []string{"first", "second", "third", "fourth", "fifth"}, Todo: make([]session.PlanStep, 12), OpenCount: 30, OpenOffset: 22, HistoryOffset: 2}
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
			{
				if layout.ProjectRow != 0 || layout.HistoryCount > 0 && layout.HistoryStart+layout.HistoryCount > height || layout.NewRow >= height || layout.OpenCount > 0 && layout.OpenStart+layout.OpenCount*SidebarSessionRows > height || layout.TodoCount > 0 && layout.TodoStart+layout.TodoCount != height {
					t.Fatalf("navigation overflows or moved: %+v", layout)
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
		if strings.Contains(ansi.Strip(raw), "main") || layout.ProjectRow != 0 {
			t.Fatal("git information must not affect the sidebar")
		}
		if strings.Contains(ansi.Strip(raw), "CTX") || strings.Contains(ansi.Strip(raw), "12.4%") || ContextLabel(state) != "12.4% 124.2K/1M" {
			t.Fatal("context usage belongs to the editor footer, not the sidebar")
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
			hasBG := strings.Contains(row, "\x1b[48;2;57;64;66m")
			if hasBG {
				t.Fatalf("selection background at wrong row %d", i)
			}
		}
	}
	state.Stats.ContextTokens = nil
	state.Stats.ContextPercent = nil
	if got := ContextLabel(state); got != "" {
		t.Fatalf("unknown context presented as a value: %q", got)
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
