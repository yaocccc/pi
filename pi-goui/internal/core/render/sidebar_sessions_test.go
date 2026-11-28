package render

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

func TestSidebarSessionCardsWorkbenchPalette(t *testing.T) {
	sessions := []SessionRow{{ID: "1", Name: "当前会话", Status: "input +2"}, {ID: "2", Name: "other", Status: "idle"}}
	rows := sidebarSessionCards(sessions, 28, 5, workbenchAccent(testTheme()))
	if len(rows) != 4 {
		t.Fatalf("expected two complete cards, got %d rows", len(rows))
	}
	for i, want := range []string{"  1 waiting +2", "  当前会话", "  2 idle", "  other"} {
		if got := ansi.Strip(rows[i]); got != want {
			t.Fatalf("row %d: %q, want %q", i, got, want)
		}
	}
	for _, want := range []string{"38;2;200;200;204", "38;2;221;190;112"} {
		if !strings.Contains(strings.Join(rows, "\n"), want) {
			t.Errorf("missing style %q", want)
		}
	}
	for _, row := range append(rows, SessionSectionTitle(), NewSessionLabel(testTheme())) {
		if strings.Contains(row, "\x1b[48;") || strings.Contains(row, "\x1b[0m") {
			t.Fatalf("background/global reset: %q", row)
		}
	}
	if !strings.Contains(SessionSectionTitle(), "38;2;200;200;204") || !strings.Contains(NewSessionLabel(testTheme()), "38;2;183;145;95") {
		t.Fatal("section labels do not match workbench palette")
	}
}

func TestSidebarActionsAndHoverFollowTheme(t *testing.T) {
	for _, tc := range []struct{ accent, sgr string }{{"#248259", "\x1b[38;2;36;130;89m"}, {"#e39940", "\x1b[38;2;227;153;64m"}} {
		theme := testTheme()
		theme.Accent = tc.accent
		for _, line := range []string{
			NewSessionLabel(theme), SidebarHoverText("+ Add Project…", theme),
			sidebarHistoryRow("Recent", 20, true, workbenchAccent(theme)),
			ProjectCard("Project", "/project", 24, true, false, false, false, theme)[0],
		} {
			if !strings.Contains(line, tc.sgr) {
				t.Fatalf("missing theme accent %s on %q", tc.accent, line)
			}
		}
	}
}

func TestTwoLineCardBackgroundPrecedence(t *testing.T) {
	theme := testTheme()
	for _, state := range []struct {
		selected, hovered bool
		bg                string
	}{{false, false, ""}, {false, true, "57;64;66"}, {true, false, "82;85;88"}, {true, true, "82;85;88"}} {
		s := SessionRow{ID: "1", Name: "Chat", Selected: state.selected, Hovered: state.hovered}
		for _, rows := range [][]string{
			sidebarSessionCards([]SessionRow{s}, 24, 2, workbenchAccent(theme)),
			ProjectCard("Project", "/project", 24, state.selected, false, state.hovered, false, theme),
		} {
			for _, row := range rows {
				if state.bg == "" && strings.Contains(row, "\x1b[48;") || state.bg != "" && !strings.HasPrefix(row, "\x1b[48;2;"+state.bg+"m") {
					t.Fatalf("card state %+v, row %q", state, row)
				}
			}
		}
	}
}

func TestSidebarSessionCapacityAndWidth(t *testing.T) {
	for _, tc := range []struct{ height, want int }{{0, 0}, {10, 0}, {11, 1}, {12, 1}, {13, 2}, {14, 2}, {36, 10}} {
		if got := SidebarSessionCapacity(tc.height); got != tc.want {
			t.Errorf("capacity(%d)=%d, want %d", tc.height, got, tc.want)
		}
	}
	sessions := []SessionRow{{ID: "1", Name: "长名称 👩‍💻 session", Status: "working +12"}, {ID: "2", Name: "other", Status: "error"}}
	for _, width := range []int{1, 12, 28} {
		for _, height := range []int{0, 1, 2, 3, 4, 5} {
			rows := sidebarSessionCards(sessions, width, height, workbenchAccent(testTheme()))
			if len(rows) != min(len(sessions), height/SidebarSessionRows)*SidebarSessionRows {
				t.Fatalf("width=%d height=%d: unexpected rows %d", width, height, len(rows))
			}
			for _, row := range rows {
				if ansi.StringWidth(row) > width {
					t.Fatalf("width %d exceeded: %q", width, row)
				}
			}
		}
	}
	if got := ansi.Strip(sidebarSessionCards(sessions, 28, 2, workbenchAccent(testTheme()))[0]); got != "  1 working +12" {
		t.Fatalf("unexpected working row: %q", got)
	}
}

func TestSelectedSessionCard(t *testing.T) {
	rows := sidebarSessionCards([]SessionRow{{ID: "2", Name: "Title", Status: "working", Selected: true}}, 14, 2, workbenchAccent(testTheme()))
	for i, want := range []string{"› 2 working", "  Title"} {
		if strings.TrimRight(ansi.Strip(rows[i]), " ") != want || !strings.HasPrefix(rows[i], "\x1b[48;2;82;85;88m") || !strings.HasSuffix(rows[i], "\x1b[49m") || !strings.Contains(rows[i], "\x1b[1m") || ansi.StringWidth(rows[i]) != 14 {
			t.Fatalf("wrong selected row: %q", rows[i])
		}
	}
	if !strings.Contains(rows[0], workbenchStyle("working", workbenchAccent(testTheme()), false)) {
		t.Fatal("working must use the static purple label")
	}
}
