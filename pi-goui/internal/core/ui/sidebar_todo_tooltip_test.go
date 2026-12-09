package ui

import (
	"fmt"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

func TestPlanStepTooltip(t *testing.T) {
	for _, side := range []string{"left", "right"} {
		t.Run(side, func(t *testing.T) {
			m := testModel(t, "")
			m.cfg.SidebarPosition = side
			m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
			tab := m.current()
			for i := range 14 {
				tab.state.Plan = append(tab.state.Plan, session.PlanStep{ID: fmt.Sprint(i), Goal: fmt.Sprintf("goal %d", i), Status: "pending"})
			}
			goal := strings.Repeat("完整目标", 13)
			tab.state.Plan[5].Goal = "\x1b[31m" + goal + "\x1b[0m"
			tab.state.Plan[5].Status = "\x1b]2;not the window title\a" + "in_progress"
			l := m.sidebarLayout()
			if l.TodoOffset != 4 {
				t.Fatal(l)
			}
			x := m.mainScreenX() + m.sideX() + m.sidebarWidth()/2
			move := func(x, y int) { m.Update(tea.MouseMotionMsg{X: x, Y: y}) }
			const hoverBG = "\x1b[48;2;57;64;66m"
			// lit reports which visible step rows carry the hover background.
			lit := func() []int {
				var rows []int
				view := strings.Split(m.View().Content, "\n")
				for row := l.TodoStart; row < l.TodoStart+l.TodoCount; row++ {
					if strings.Contains(view[row], hoverBG) {
						rows = append(rows, row)
					}
				}
				return rows
			}
			if m.sidebarContext().TodoHovered != 0 || len(lit()) != 0 {
				t.Fatal("a step is highlighted before any hover")
			}
			move(x, l.TodoStart+1)
			b, ok := m.sidebarHistoryTooltip(tab)
			if !ok || b.plan == nil || b.summary.Path != "" || m.sidebarLayout() != l {
				t.Fatal("missing plan popup or layout changed")
			}
			// Pointer shape, row highlight and detail all name the same step.
			if m.pointerShape != "pointer" || m.pointerShapeAt(x-m.mainScreenX(), l.TodoStart+1) != "pointer" || m.sidebarContext().TodoHovered != b.plan.index+1 || b.plan.index != 5 {
				t.Fatalf("pointer %q, hovered %d, detail %d", m.pointerShape, m.sidebarContext().TodoHovered, b.plan.index)
			}
			if got := lit(); len(got) != 1 || got[0] != l.TodoStart+1 {
				t.Fatalf("highlighted rows %v, want only %d", got, l.TodoStart+1)
			}
			// Sidebar padding away from the detail is not part of the row (the
			// detail itself overlaps the padding on its own side).
			start, width := m.sidebarContentBounds()
			padding := start + width
			if side == "left" {
				padding = start - 1
			}
			if m.pointerShapeAt(padding, l.TodoStart+1) == "pointer" || m.pointerShapeAt(start, l.TodoStart+1) != "pointer" || m.pointerShapeAt(start+width-1, l.TodoStart+1) != "pointer" {
				t.Fatalf("step pointer area does not match the content columns [%d,%d)", start, start+width)
			}
			// Inside the pinned detail the step stays highlighted; leaving both
			// restores the text pointer and clears the highlight.
			move(b.x+m.mainScreenX()+b.width/2, b.y+1)
			if m.sidebarContext().TodoHovered != 6 || len(lit()) != 1 {
				t.Fatal("highlight lost while reading the detail")
			}
			main := m.mainScreenX() + 10
			if side == "left" {
				main = m.mainScreenX() + m.mainWidth() - 10
			}
			move(main, 1)
			if m.pointerShape == "pointer" || m.sidebarContext().TodoHovered != 0 || len(lit()) != 0 {
				t.Fatalf("leaving kept pointer %q or highlight %d", m.pointerShape, m.sidebarContext().TodoHovered)
			}
			move(x, l.TodoStart+1)
			lines := make([]string, 0, len(b.rows))
			for _, row := range b.rows {
				lines = append(lines, strings.TrimSpace(ansi.Cut(ansi.Strip(row), 2, b.width-2)))
			}
			if strings.Join(lines[1:len(lines)-3], "") != goal || lines[len(lines)-2] != "in_progress" || strings.Contains(strings.Join(b.rows, ""), "\x1b[31m") {
				t.Fatalf("wrapped or sanitized popup: %q", lines)
			}
			if b.y < 0 || b.y+b.height > m.height || side == "left" && b.x != -3 || side == "right" && b.x+b.width != m.sideX()+3 {
				t.Fatalf("bad placement: %+v", b)
			}
			sameFrame, ok := m.sidebarDetailTooltip(l.TodoStart+1, goal, "in_progress")
			if !ok || sameFrame.x != b.x || sameFrame.y != b.y || strings.Join(sameFrame.rows, "\n") != strings.Join(b.rows, "\n") {
				t.Fatal("step frame or placement differs from the session tooltip")
			}
			r := b.deleteRect()
			move(m.mainScreenX()+r.x, r.y)
			if strings.Contains(ansi.Strip(m.View().Content), recentDeleteLabel) {
				t.Fatal("plan exposed delete action")
			}
			m.Update(tea.MouseClickMsg{Button: tea.MouseLeft, X: m.mainScreenX() + r.x, Y: r.y})
			if len(tab.dialogs) > 0 {
				t.Fatal("click on read-only goal launched an action")
			}
			move(x, l.TodoStart+2)
			if b, ok = m.sidebarHistoryTooltip(tab); !ok || !strings.Contains(ansi.Strip(strings.Join(b.rows, "")), "goal 6") {
				t.Fatal("did not follow next step")
			}
			if got := lit(); m.sidebarContext().TodoHovered != 7 || len(got) != 1 || got[0] != l.TodoStart+2 {
				t.Fatalf("highlight did not follow: %d %v", m.sidebarContext().TodoHovered, got)
			}
			move(x, l.TodoRow)
			if _, ok := m.sidebarHistoryTooltip(tab); ok || m.sidebarContext().TodoHovered != 0 || m.pointerShape == "pointer" {
				t.Fatal("separator kept tooltip, highlight or pointer")
			}
			move(x, l.TodoStart+1)
			tab.dialogs = []*dialog{{}}
			if _, ok := m.sidebarHistoryTooltip(tab); ok || m.sidebarContext().TodoHovered != 0 || m.pointerShapeAt(x-m.mainScreenX(), l.TodoStart+1) == "pointer" {
				t.Fatal("tooltip, highlight or pointer over dialog")
			}
			tab.dialogs = nil
			m.openNewMenu(tab)
			if _, ok := m.sidebarHistoryTooltip(tab); !m.newMenuActive() || ok || m.sidebarContext().TodoHovered != 0 || m.pointerShapeAt(x-m.mainScreenX(), l.TodoStart+1) == "pointer" {
				t.Fatal("submenu did not suppress the tooltip, highlight and pointer")
			}
			m.newMenu = newMenuState{}
			m.Update(tea.WindowSizeMsg{Width: 80, Height: 12})
			if _, ok := m.sidebarHistoryTooltip(tab); ok {
				t.Fatal("hidden sidebar kept tooltip")
			}
		})
	}
}

func TestPlanStepTooltipScrollAndRefresh(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 25})
	tab := m.current()
	for i := range 20 {
		tab.state.Plan = append(tab.state.Plan, session.PlanStep{Goal: fmt.Sprint(i)})
	}
	l := m.sidebarLayout()
	start := l.TodoOffset
	tab.state.Plan[start].Goal = strings.Repeat("wrapped\n", 40) + "last line"
	x, y := m.mainScreenX()+m.sideX()+8, l.TodoStart
	m.Update(tea.MouseMotionMsg{X: x, Y: y})
	box, ok := m.sidebarHistoryTooltip(tab)
	if !ok || strings.Contains(ansi.Strip(strings.Join(box.rows, "")), "last line") {
		t.Fatal("wrong initial page")
	}
	wheel := tea.MouseWheelMsg{Button: tea.MouseWheelDown, X: box.x + m.mainScreenX() + 4, Y: box.y + 2}
	m.Update(tea.MouseMotionMsg{X: wheel.X, Y: wheel.Y})
	for range 20 {
		m.Update(wheel)
	}
	box, ok = m.sidebarHistoryTooltip(tab)
	if !ok || !strings.Contains(ansi.Strip(strings.Join(box.rows, "")), "last line") || m.sidebarLayout().TodoOffset != start {
		t.Fatal("wheel did not reach end or scrolled the list")
	}
	wheel.Button = tea.MouseWheelUp
	for range 20 {
		m.Update(wheel)
	}
	box, ok = m.sidebarHistoryTooltip(tab)
	if !ok || box.plan.offset != 0 {
		t.Fatal("wheel did not return to first page")
	}
	tab.state.Plan[start].Goal = "changed under pointer"
	if _, ok := m.sidebarHistoryTooltip(tab); ok {
		t.Fatal("pinned popup retained stale goal")
	}
	m.Update(tea.MouseMotionMsg{X: x, Y: y})
	tab.state.Plan[start].Goal = "updated without pointer motion"
	box, ok = m.sidebarHistoryTooltip(tab)
	if !ok || !strings.Contains(strings.Join(box.plan.lines, ""), tab.state.Plan[start].Goal) {
		t.Fatal("updated step missing")
	}
	m.Update(tea.MouseMotionMsg{X: box.x + m.mainScreenX() + 4, Y: box.y + 1})
	if box, ok = m.sidebarHistoryTooltip(tab); !ok || box.plan.step.Goal != tab.state.Plan[start].Goal {
		t.Fatal("entering the updated popup pinned an old goal")
	}
	wheel.X, wheel.Y = x, y
	m.Update(wheel)
	box, ok = m.sidebarHistoryTooltip(tab)
	if !ok || box.plan.index != m.sidebarLayout().TodoOffset || box.plan.index == start || box.plan.offset != 0 {
		t.Fatal("wheel on list did not select the newly visible step")
	}
	if m.sidebarContext().TodoHovered != box.plan.index+1 || m.pointerShape != "pointer" {
		t.Fatal("highlight or pointer did not follow the scrolled list")
	}
	m.addTab("")
	if _, ok := m.sidebarHistoryTooltip(m.current()); ok {
		t.Fatal("step leaked to another tab")
	}
}

// The recents highlight follows the same modal rules as its detail.
func TestRecentHoverHiddenBehindModals(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
	m.sidebarHistory.sessions = []session.Summary{{Name: "recent", Path: "/saved/recent.jsonl"}}
	tab := m.current()
	l := m.sidebarLayout()
	m.Update(tea.MouseMotionMsg{X: m.mainScreenX() + m.sideX() + m.sidebarWidth()/2, Y: l.HistoryStart})
	if h := m.sidebarContext().HistoryHovered; len(h) != 1 || !h[0] {
		t.Fatal("recent row not hovered")
	}
	tab.dialogs = []*dialog{{}}
	if len(m.sidebarContext().HistoryHovered) != 0 {
		t.Fatal("recent row highlighted behind a dialog")
	}
	tab.dialogs = nil
	m.openNewMenu(tab)
	if !m.newMenuActive() || len(m.sidebarContext().HistoryHovered) != 0 {
		t.Fatal("recent row highlighted behind the New session menu")
	}
}
