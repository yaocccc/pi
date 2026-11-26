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

		x, y := m.width-3, m.sidebarLayout().HistoryStart+1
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
	check := func(selected int) {
		t.Helper()
		lines := strings.Split(m.View().Content, "\n")
		for i := range 2 {
			line := lines[layout.HistoryStart+i]
			if strings.Contains(line, "\x1b[48;2;57;64;66m") != (i == selected) || strings.Contains(line, "›") {
				t.Fatalf("unexpected selection in row %d: %q", i, line)
			}
		}
	}
	m.Update(tea.MouseMotionMsg{X: x, Y: layout.HistoryStart + 1})
	check(0)
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: layout.HistoryStart + 1})
	m.Update(tea.MouseMotionMsg{X: x, Y: layout.HistoryStart})
	check(1)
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

	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: m.width - 3, Y: m.sidebarLayout().HistoryStart + 1})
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
	m.sidebarHistory.offset = 1
	x, y := m.width-5, m.sidebarLayout().HistoryStart // Before the scrollbar.
	m.sidebarHistory.pointerKnown = true
	m.sidebarHistory.pointerX, m.sidebarHistory.pointerY = x, y
	if m.sidebarSessionHoverIndex(m.sidebarLayout()) != 1 {
		t.Fatal("hover ignored offset")
	}
	target := m.tabs[1]
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: y})
	if len(m.tabs) != 11 || m.current() != target {
		t.Fatal("right-edge click did not select the scrolled row")
	}
	m.sidebarHistory.pointerX = m.width - 2
	if m.sidebarSessionHoverIndex(m.sidebarLayout()) != -1 {
		t.Fatal("outer padding hovered")
	}
}
