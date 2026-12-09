package render

import (
	"fmt"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/session"
	"strings"
	"testing"
)

func TestSidebarHistoryHoverPaint(t *testing.T) {
	theme, err := config.LoadTheme("", "pi")
	if err != nil {
		t.Fatal(err)
	}
	// Hover adds the active-session background across the whole content
	// width (scrollbar included) and leaves the foreground untouched.
	for _, tc := range []struct {
		width   int
		history []string
	}{{32, []string{"hovered", "plain"}}, {32, []string{"a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"}}, {12, []string{"hovered long title", "plain"}}, {4, []string{"x", "y"}}} {
		for hover := -1; hover < 2; hover++ {
			ctx := SidebarContext{History: tc.history, HistoryHovered: make([]bool, len(tc.history))}
			idle := strings.Split(Sidebar(session.State{}, nil, theme, tc.width, 20, ctx), "\n")
			if hover >= 0 {
				ctx.HistoryHovered[hover] = true
			}
			layout := SidebarGeometry(20, ctx)
			rows := strings.Split(Sidebar(session.State{}, nil, theme, tc.width, 20, ctx), "\n")
			start, inner := SidebarContentBounds(tc.width, false)
			for i := 0; i < layout.HistoryCount; i++ {
				row := rows[layout.HistoryStart+i]
				if strings.Contains(row, "38;2;"+workbenchAccent(theme)) || strings.Contains(row, "\x1b[1m") {
					t.Fatalf("hover changed the foreground of row %d: %q", i, row)
				}
				if ansi.Strip(row) != ansi.Strip(idle[layout.HistoryStart+i]) || ansi.StringWidth(row) != tc.width {
					t.Fatalf("hover changed text or width of row %d", i)
				}
				lit := highlighted(row)
				for column := range tc.width {
					want := i+layout.HistoryOffset == hover && column >= start && column < start+inner
					if lit[column] != want {
						t.Fatalf("width %d hover %d row %d column %d: background %v", tc.width, hover, i, column, lit[column])
					}
				}
				if i+layout.HistoryOffset != hover && row != idle[layout.HistoryStart+i] {
					t.Fatalf("row %d restyled without hover", i)
				}
				if stripBackground(row) != idle[layout.HistoryStart+i] {
					t.Fatalf("row %d foreground differs apart from background: %q", i, row)
				}
			}
		}
	}
}

// highlighted reports, per cell, whether the card background is set.
func highlighted(line string) []bool {
	var cells []bool
	on := false
	var state byte
	for len(line) > 0 {
		seq, width, n, next := ansi.DecodeSequence(line, state, nil)
		line, state = line[n:], next
		if seq == cardBackground {
			on = true
		} else if sgrResetsBackground(seq) {
			on = false
		}
		for range width {
			cells = append(cells, on)
		}
	}
	return cells
}

// stripBackground removes only the background escapes added by highlighting.
func stripBackground(s string) string {
	return strings.NewReplacer(cardBackground, "", "\x1b[49m", "").Replace(s)
}

func TestSidebarTodoHoverBackground(t *testing.T) {
	theme := testTheme()
	for _, tc := range []struct{ width, steps, height int }{{36, 4, 30}, {36, 14, 30}, {12, 14, 30}, {6, 3, 30}} {
		var plan []session.PlanStep
		statuses := []string{"completed", "in_progress", "pending"}
		for i := range tc.steps {
			plan = append(plan, session.PlanStep{ID: fmt.Sprint(i), Goal: fmt.Sprintf("step %d with a long goal", i), Status: statuses[i%3]})
		}
		ctx := SidebarContext{Todo: plan, TodoScroll: 2, TodoFrame: 5}
		layout := SidebarGeometry(tc.height, ctx)
		if layout.TodoCount == 0 {
			t.Fatalf("width %d: no todo rows", tc.width)
		}
		idle := strings.Split(Sidebar(session.State{}, nil, theme, tc.width, tc.height, ctx), "\n")
		start, inner := SidebarContentBounds(tc.width, false)
		for _, hover := range []int{0, layout.TodoOffset + 1, layout.TodoOffset + layout.TodoCount, layout.TodoOffset} {
			ctx.TodoHovered = hover
			rows := strings.Split(Sidebar(session.State{}, nil, theme, tc.width, tc.height, ctx), "\n")
			if SidebarGeometry(tc.height, ctx) != layout {
				t.Fatal("hover changed the layout")
			}
			for y := range rows {
				step := y - layout.TodoStart
				on := hover > 0 && step >= 0 && step < layout.TodoCount && layout.TodoOffset+step+1 == hover
				if !on {
					if rows[y] != idle[y] {
						t.Fatalf("width %d hover %d: row %d restyled", tc.width, hover, y)
					}
					continue
				}
				if stripBackground(rows[y]) != idle[y] {
					t.Fatalf("width %d: foreground changed: %q vs %q", tc.width, rows[y], idle[y])
				}
				if ansi.Strip(rows[y]) != ansi.Strip(idle[y]) || ansi.StringWidth(rows[y]) != tc.width {
					t.Fatalf("width %d: text or width changed", tc.width)
				}
				lit := highlighted(rows[y])
				for column := range tc.width {
					if want := column >= start && column < start+inner; lit[column] != want {
						t.Fatalf("width %d hover %d column %d: background %v", tc.width, hover, column, lit[column])
					}
				}
			}
		}
	}
}

func TestRowHighlightSurvivesResets(t *testing.T) {
	line := paint("a", "#ff0000") + "\x1b[38;2;0;0;0mb\x1b[39m" + "\x1b[0mc\x1b[mdz"
	got := rowHighlight(line, 8)
	lit := highlighted(got)
	if ansi.StringWidth(got) != 8 || len(lit) != 8 {
		t.Fatalf("width: %q", got)
	}
	for i, on := range lit {
		if !on {
			t.Fatalf("column %d lost the background: %q", i, got)
		}
	}
	for seq, want := range map[string]bool{"\x1b[m": true, "\x1b[0m": true, "\x1b[49m": true, "\x1b[0;1m": true, "\x1b[38;2;0;0;0m": false, "\x1b[38;5;0m": false, "\x1b[39m": false, "\x1b[1m": false, "x": false} {
		if sgrResetsBackground(seq) != want {
			t.Fatalf("%q: want %v", seq, want)
		}
	}
}

func TestSidebarHistoryViewport(t *testing.T) {
	theme, err := config.LoadTheme("", "pi")
	if err != nil {
		t.Fatal(err)
	}
	ctx := SidebarContext{History: []string{"first", "second", "third", "fourth", "fifth", "sixth long session name"}, HistoryOffset: 99, HistoryHovered: []bool{false, false, false, false, false, true}}
	for _, width := range []int{1, 4, 12, 32} {
		layout := SidebarGeometry(9, ctx)
		if layout.HistoryOffset != 1 || layout.HistoryCount != 5 {
			t.Fatal("offset not clamped")
		}
		raw := Sidebar(session.State{}, nil, theme, width, 9, ctx)
		rows := strings.Split(ansi.Strip(raw), "\n")
		for _, row := range rows {
			if ansi.StringWidth(row) != width {
				t.Fatalf("width %d: %q", width, row)
			}
		}
		if width == 32 {
			if !strings.Contains(rows[layout.HistoryStart], "│   second") || !strings.Contains(rows[layout.HistoryStart+4*SidebarHistoryRows], "│   sixth") || strings.Contains(ansi.Strip(raw), "first") {
				t.Fatal("viewport ordinal or offset mismatch")
			}
			if !strings.Contains(rows[layout.HistoryStart], "│") || !strings.Contains(rows[layout.HistoryStart+4*SidebarHistoryRows], "┃") {
				t.Fatal("scrollbar does not indicate bottom position")
			}
		}
		if width == 12 && !strings.Contains(rows[layout.HistoryStart+4*SidebarHistoryRows], "…") {
			t.Fatal("long history name not truncated")
		}
	}
}

func TestSidebarHistoryGeometry(t *testing.T) {
	theme, err := config.LoadTheme("", "pi")
	if err != nil {
		t.Fatal(err)
	}
	for _, height := range []int{1, 12, 17, 20, 24, 36, 38} {
		ctx := SidebarContext{History: []string{"recent", "second", "third", "fourth", "fifth", "sixth"}}
		layout := SidebarGeometry(height, ctx)
		rows := strings.Split(ansi.Strip(Sidebar(session.State{}, nil, theme, 32, height, ctx)), "\n")
		if len(rows) != height {
			t.Fatalf("height %d: %d rows", height, len(rows))
		}
		for _, row := range rows {
			if ansi.StringWidth(row) != 32 {
				t.Fatalf("bad width: %q", row)
			}
		}
		if height == 38 && layout.HistoryCount != len(ctx.History) {
			t.Fatal("tall sidebar should display all six recents")
		}
		if strings.Contains(strings.Join(rows, "\n"), "sixth") != (layout.HistoryCount == len(ctx.History)) {
			t.Fatal("sixth history row disagrees with viewport")
		}
		if layout.NewRow >= 0 && layout.NewRow < height-1 {
			if strings.Contains(rows[layout.HistoryRow], "RECENTS") || !strings.Contains(rows[layout.NewRow], "+ New") {
				t.Fatal("geometry differs from rendering")
			}
			for i := 0; i < layout.HistoryCount; i++ {
				if !strings.Contains(rows[layout.HistoryStart+i*SidebarHistoryRows], ctx.History[i]) {
					t.Fatal("history row mismatch")
				}
			}
			if layout.NewRow != layout.HistoryStart+layout.HistoryCount*SidebarHistoryRows+1 || (layout.HistoryStart-1 < height-1 && strings.Contains(rows[layout.HistoryStart-1], "──")) {
				t.Fatal("new session must follow history with spacing and no lower separator")
			}
		}
		if strings.Contains(strings.Join(rows, "\n"), "open card") {
			t.Fatal("offscreen open session rendered in a separate block")
		}
	}
}

func TestSidebarThreadIndentationBounded(t *testing.T) {
	if got := ansi.Strip(sidebarHistoryRow("child", 30, 2)); !strings.Contains(got, "  ↳ child") {
		t.Fatalf("lost indentation: %q", got)
	}
	for width := 0; width <= 32; width++ {
		for _, depth := range []int{0, 1, 4, 5000} {
			got := sidebarHistoryRow("a long child title", width, depth)
			if ansi.StringWidth(got) > width {
				t.Fatalf("width %d depth %d: %q", width, depth, got)
			}
		}
	}
}
