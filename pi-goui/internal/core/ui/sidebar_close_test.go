package ui

import (
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
)

func TestSidebarSessionRightEdgeSelectsWithoutClosing(t *testing.T) {
	for _, running := range []bool{false, true} {
		m := testModel(t, "")
		m.current().materialized = true
		m.width, m.height = 120, 36
		target := m.addTab("")
		target.materialized = true
		target.state.Busy = running
		target.setValue("preserve draft")
		m.activate(0)

		x, y := m.width-3, m.sidebarLayout().OpenStart+3
		m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: y})
		if len(m.tabs) != 2 || m.current() != target || len(target.dialogs) != 0 {
			t.Fatalf("running=%v: right edge did not select the session without closing", running)
		}
		if target.editor.Value() != "preserve draft" || target.state.Busy != running {
			t.Fatal("selecting the session changed its draft or working state")
		}
	}
}

func TestSidebarSelectedSessionBackgroundFollowsSelection(t *testing.T) {
	m := testModel(t, "")
	m.width, m.height = 120, 36
	m.current().materialized = true
	first := m.current()
	first.state.Name = "First"
	second := m.addTab("")
	second.materialized = true
	second.state.Name = "Second"
	second.state.Busy = true
	m.activate(0)
	layout := m.sidebarLayout()
	x := m.sideX() + 3
	check := func(selected, hovered int) {
		t.Helper()
		lines := strings.Split(m.View().Content, "\n")
		for i := range 4 {
			line := lines[layout.OpenStart+i]
			if strings.Contains(line, "\x1b[48;2;57;64;66m") != (i/2 == selected || i/2 == hovered) || strings.Contains(line, "▎") != (i/2 == selected) {
				t.Fatalf("unexpected selection in row %d: %q", i, line)
			}
		}
	}
	m.Update(tea.MouseMotionMsg{X: x, Y: layout.OpenStart + 3})
	check(0, 1)
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: layout.OpenStart + 3})
	m.Update(tea.MouseMotionMsg{X: x, Y: layout.OpenStart})
	check(1, 0)
}

func TestCloseActionRequiresVisibleHoverAndConfirmsBackgroundWork(t *testing.T) {
	for _, side := range []string{"left", "right"} {
		t.Run(side, func(t *testing.T) {
			m := testModel(t, "")
			m.cfg.SidebarPosition = side
			m.width, m.height = 120, 36
			first := m.current()
			first.materialized = true
			other := m.addTab("")
			other.materialized = true
			m.activate(0)
			x := m.mainScreenX() + m.sideX() + m.sidebarWidth() - 3
			y := m.sidebarLayout().OpenStart + 2
			click := tea.MouseClickMsg{Button: tea.MouseLeft, X: x, Y: y}
			m.Update(click) // Label wasn't visible before the press.
			if m.current() != other || len(m.tabs) != 2 {
				t.Fatal("invisible action closed a session")
			}
			m.activate(0)
			other.state.Busy = true
			pending := m.newDialog("input", "Task question", "")
			other.dialogs = append(other.dialogs, pending)
			m.Update(tea.MouseMotionMsg{X: x, Y: y + 1})
			m.Update(click)
			if m.current() != other || len(other.dialogs) != 2 || other.dialogs[0].kind != "close" || other.dialogs[1] != pending {
				t.Fatal("busy background session close not guarded")
			}
			other.dialogs[0].selected = 1
			if runCloseCommand(m.confirmDialog(other, other.dialogs[0])) || len(m.tabs) != 1 || m.current() != first {
				t.Fatal("confirmed mouse close affected other session")
			}
		})
	}
}

func TestSidebarSessionRightEdgePreservesPendingDialog(t *testing.T) {
	m := testModel(t, "")
	m.current().materialized = true
	m.width, m.height = 120, 36
	target := m.addTab("")
	target.materialized = true
	target.state.Busy = true
	pending := m.newDialog("input", "Task question", "")
	target.dialogs = append(target.dialogs, pending)
	m.activate(0)

	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: m.width - 3, Y: m.sidebarLayout().OpenStart + 3})
	if m.current() != target || len(target.dialogs) != 1 || target.dialogs[0] != pending {
		t.Fatal("right-edge selection displaced the pending question")
	}
}

func TestSidebarSessionRightEdgeSelectionWithScroll(t *testing.T) {
	m := testModel(t, "")
	m.current().materialized = true
	m.width, m.height = 120, 36
	for i := 0; i < 10; i++ {
		m.addTab("").materialized = true
	}
	m.sidebarOpenOffset = 1
	x, y := m.width-4, m.sidebarLayout().OpenStart // Before the scrollbar.
	m.sidebarHistory.pointerKnown = true
	m.sidebarHistory.pointerX, m.sidebarHistory.pointerY = x, y
	if m.sidebarSessionHoverIndex(m.sidebarLayout()) != 1 {
		t.Fatal("hover ignored offset")
	}
	target := m.tabs[1]
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: y})
	if len(m.tabs) != 10 || m.byID(target.id) != nil {
		t.Fatal("close did not remove the scrolled row")
	}
	m.sidebarHistory.pointerX = m.width - 1
	if m.sidebarSessionHoverIndex(m.sidebarLayout()) != -1 {
		t.Fatal("outer padding hovered")
	}
}
