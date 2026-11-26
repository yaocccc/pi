package ui

import (
	"fmt"
	"testing"

	"pi-goui/internal/core/session"

	tea "charm.land/bubbletea/v2"
)

func TestNavigateMergedSessionList(t *testing.T) {
	m := testModel(t, `{"app.session.previous":["alt+k"],"app.session.next":["alt+j"]}`)
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
	draft := m.current()
	draft.setValue("unsent")
	cwd := t.TempDir() // Activating a saved row must not briefly switch to launch cwd.
	draft.state.Cwd = cwd
	m.restoreSidebarHistory()
	var paths []string
	for i := 0; i < 12; i++ {
		id := fmt.Sprintf("session-%d", i)
		file := actionFile(t, id)
		paths = append(paths, file)
		m.sidebarHistory.sessions = append(m.sidebarHistory.sessions, session.Summary{ID: id, Path: file, Modified: int64(100 - i)})
	}
	existing := m.addTabIn(paths[4], cwd)
	existing.setValue("saved draft")
	m.activate(0)
	step := func(key rune, want int) {
		t.Helper()
		press(m, key, tea.ModAlt, "")
		tab := m.current()
		if tab.state.File != paths[want] || tab.client != nil || tab.cycle.phase == cycleStarting {
			t.Fatalf("expected read-only navigation to row %d, got %q", want, tab.state.File)
		}
		layout := m.sidebarLayout()
		if want < layout.HistoryOffset || want >= layout.HistoryOffset+layout.HistoryCount {
			t.Fatalf("row %d outside visible range: %+v", want, layout)
		}
	}
	step('k', 11) // Up from an unlisted draft starts at the end.
	step('j', 0)
	for i := 1; i <= 11; i++ {
		step('j', i) // Advance before any asynchronously loaded history returns.
	}
	step('j', 0)
	m.activate(0)
	step('j', 0) // Down from an unlisted draft starts at the top.
	if len(m.tabs) != 13 || draft.editor.Value() != "unsent" || existing.editor.Value() != "saved draft" {
		t.Fatal("navigation duplicated a tab or lost a draft")
	}
	// A newer scan reorders the selected file. The next key must use its
	// current position, not the old ordinal or the open-tab order.
	m.sidebarHistory.sessions[5].Modified = 200
	step('k', 5)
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
