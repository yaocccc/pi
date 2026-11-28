package ui

import (
	"testing"

	"pi-goui/internal/core/session"

	tea "charm.land/bubbletea/v2"
)

func TestNavigateActiveSessionsOnly(t *testing.T) {
	m := testModel(t, `{"app.session.previous":["alt+k"],"app.session.next":["alt+j"]}`)
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 26})
	draft := m.current()
	draft.setValue("unsent")
	m.sidebarHistory.cwd = m.recentDirectory()
	m.sidebarHistory.sessions = []session.Summary{{Name: "unopened", Path: actionFile(t, "saved")}}
	press(m, 'j', tea.ModAlt, "")
	if m.current() != draft || len(m.tabs) != 1 {
		t.Fatal("opened history without active tabs")
	}
	for i := 0; i < 12; i++ {
		m.addTab("").materialized = true
	}
	m.activate(0)
	press(m, 'k', tea.ModAlt, "")
	if m.active != 12 || m.sidebarLayout().OpenOffset == 0 {
		t.Fatal("previous from draft must reveal last active tab")
	}
	press(m, 'j', tea.ModAlt, "")
	if m.active != 1 || len(m.tabs) != 13 || draft.editor.Value() != "unsent" {
		t.Fatal("wrap opened history or lost draft")
	}
}

func TestSessionNavigationKeys(t *testing.T) {
	m := testModel(t, "")
	first := m.current()
	first.materialized = true
	first.setValue("first draft")
	second := m.addTab("")
	second.materialized = true
	second.setValue("second draft")
	press(m, tea.KeyUp, tea.ModCtrl, "")
	if m.current() != first {
		t.Fatal("Ctrl+Up did not select previous session")
	}
	press(m, tea.KeyUp, tea.ModCtrl, "")
	if m.current() != second {
		t.Fatal("previous session did not wrap")
	}
	press(m, tea.KeyDown, tea.ModCtrl, "")
	if m.current() != first {
		t.Fatal("next session did not wrap")
	}
	press(m, tea.KeyDown, tea.ModCtrl, "")
	if m.current() != second {
		t.Fatal("Ctrl+Down did not select next session")
	}
	if first.editor.Value() != "first draft" || second.editor.Value() != "second draft" {
		t.Fatal("navigation changed drafts")
	}
	press(m, 'n', tea.ModCtrl, "")
	if len(m.tabs) != 3 || m.current() == second || m.current().editor.Value() != "" {
		t.Fatal("Ctrl+N did not create a blank session")
	}
}
