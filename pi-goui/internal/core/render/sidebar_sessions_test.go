package render

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

func TestSidebarSessionCardsWorkbenchPalette(t *testing.T) {
	sessions := []SessionRow{{ID: "1", Name: "当前会话", Status: "input +2"}, {ID: "2", Name: "other", Status: "idle"}}
	rows := sidebarSessionCards(sessions, 28, 5, 0)
	if len(rows) != 2 {
		t.Fatalf("expected two complete cards, got %d rows", len(rows))
	}
	for i, tc := range []struct{ left, right string }{{"当前会话", "+2 ?"}, {"other", " "}} {
		line := ansi.Strip(rows[i])
		if !strings.HasPrefix(line, tc.left) || !strings.HasSuffix(line, tc.right) || ansi.StringWidth(line) != 28 {
			t.Fatalf("incorrect single-row alignment: %q", line)
		}
	}
	for _, want := range []string{"38;2;200;200;204", "38;2;221;190;112"} {
		if !strings.Contains(strings.Join(rows, "\n"), want) {
			t.Errorf("missing style %q", want)
		}
	}
	for _, row := range append(rows, SessionSectionTitle(), NewSessionLabel()) {
		if strings.Contains(row, "\x1b[48;") || strings.Contains(row, "\x1b[0m") {
			t.Fatalf("background/global reset: %q", row)
		}
	}
	if !strings.Contains(SessionSectionTitle(), "38;2;200;200;204") || !strings.Contains(NewSessionLabel(), "38;2;183;151;229") {
		t.Fatal("section labels do not match workbench palette")
	}
}

func TestSidebarSessionCapacityAndWidth(t *testing.T) {
	for _, tc := range []struct{ height, want int }{{0, 0}, {8, 0}, {9, 1}, {10, 2}, {11, 3}, {36, 10}} {
		if got := SidebarSessionCapacity(tc.height); got != tc.want {
			t.Errorf("capacity(%d)=%d, want %d", tc.height, got, tc.want)
		}
	}
	sessions := []SessionRow{{ID: "1", Name: "长名称 👩‍💻 session", Status: "working +12"}, {ID: "2", Name: "other", Status: "error"}}
	for _, width := range []int{1, 12, 28} {
		for _, height := range []int{0, 1, 2, 3, 4, 5} {
			rows := sidebarSessionCards(sessions, width, height, 0)
			if len(rows) != min(len(sessions), height) {
				t.Fatalf("width=%d height=%d: unexpected rows %d", width, height, len(rows))
			}
			for _, row := range rows {
				if ansi.StringWidth(row) > width {
					t.Fatalf("width %d exceeded: %q", width, row)
				}
			}
		}
	}
	if got := ansi.Strip(sidebarSessionCards(sessions, 28, 2, 0)[0]); !strings.HasPrefix(got, "长名称") || !strings.HasSuffix(got, "+12") {
		t.Fatalf("unexpected working row: %q", got)
	}
}

func TestWorkingSweep(t *testing.T) {
	sessions := []SessionRow{{Name: "Title", Status: "working +2", Selected: true}}
	first := sidebarSessionCards(sessions, 14, 1, 0)[0]
	next := sidebarSessionCards(sessions, 14, 1, 6)[0]
	if first == next || ansi.Strip(first) != "Title       +2" || ansi.Strip(next) != ansi.Strip(first) || !strings.HasPrefix(first, "\x1b[48;2;57;64;66m") || !strings.HasSuffix(first, "\x1b[49m") {
		t.Fatalf("unexpected sweep: %q / %q", first, next)
	}
}
