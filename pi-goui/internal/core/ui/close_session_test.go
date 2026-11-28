package ui

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
)

// Execute every member of a batch, including cleanup after focus commands.
func runCloseCommand(cmd tea.Cmd) bool {
	if cmd == nil {
		return false
	}
	switch msg := cmd().(type) {
	case tea.QuitMsg:
		return true
	case tea.BatchMsg:
		quit := false
		for _, child := range msg {
			quit = runCloseCommand(child) || quit
		}
		return quit
	}
	return false
}
func TestExitClosesOneActiveSessionAtATime(t *testing.T) {
	m := testModel(t, "")
	first := m.current()
	first.materialized = true
	draft := m.addTab("")
	second := m.addTab("")
	second.materialized = true
	exit := func() bool { return runCloseCommand(m.key(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})) }
	m.activate(1)
	if exit() || len(m.tabs) != 3 {
		t.Fatal("exit from draft closed an active session")
	}
	m.activate(2)
	if exit() || len(m.tabs) != 2 || m.current() != first {
		t.Fatal("closing one active tab must select the remaining one")
	}
	draft.setValue("unsent")
	if exit() || len(first.dialogs) != 1 {
		t.Fatal("last close discarded a hidden draft")
	}
	first.dialogs[0].selected = 1
	if !runCloseCommand(m.confirmDialog(first, first.dialogs[0])) {
		t.Fatal("last active session should exit instance")
	}
}

func TestExitBlockedByWorkInAnySession(t *testing.T) {
	for _, tc := range []struct {
		name string
		work func(*tab)
	}{
		{"busy", func(t *tab) { t.state.Busy = true }},
		{"compacting", func(t *tab) { t.state.Compacting = true }},
		{"sending", func(t *tab) { t.sending = true }},
		{"awaiting start", func(t *tab) { t.awaitingStart = true }},
		{"starting", func(t *tab) { t.cycle.phase = cycleStarting }},
		{"startup intent", func(t *tab) { t.cycle.intent = &writeIntent{} }},
		{"pending submit", func(t *tab) { t.resume.submit = &resumeSubmission{} }},
		{"checking submit", func(t *tab) { t.sessionGuard.submitting = true }},
		{"queued steering", func(t *tab) { t.state.Steering = []string{"queued"} }},
		{"queued follow-up", func(t *tab) { t.state.FollowUp = []string{"queued"} }},
	} {
		for _, background := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/background=%t", tc.name, background), func(t *testing.T) {
				m := testModel(t, "")
				busy := m.current()
				other := m.addTab("")
				if !background {
					m.activate(0)
				}
				focused := m.current()
				busy.materialized, other.materialized = true, true
				tc.work(busy)
				if runCloseCommand(m.key(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})) {
					t.Fatal("Ctrl+D quit during in-flight work")
				}
				if background {
					if len(m.tabs) != 1 || m.current() != busy {
						t.Fatal("background work should not prevent closing the idle tab")
					}
				} else if len(m.tabs) != 2 || len(focused.dialogs) != 1 || focused.dialogs[0].kind != "close" {
					t.Fatal("working tab requires confirmation")
				}
			})
		}
	}
}

func TestSlashCloseStillConfirms(t *testing.T) {
	m := testModel(t, "")
	m.current().state.Busy = true
	target := m.current()
	cmd, handled := m.slash(target, "/close")
	if !handled || runCloseCommand(cmd) || len(target.dialogs) != 1 {
		t.Fatal("/close must confirm when busy")
	}
	target.dialogs[0].selected = 1
	if !runCloseCommand(m.confirmDialog(target, target.dialogs[0])) {
		t.Fatal("confirmed close of last session did not quit")
	}
	m = testModel(t, "")
	m.addTab("")
	target = m.current()
	cmd, handled = m.slash(target, "/close")
	if !handled || runCloseCommand(cmd) || len(target.dialogs) != 1 || len(m.tabs) != 2 {
		t.Fatal("/close must still confirm even when idle")
	}
}
func TestExitRespectsRemappingAndModalScope(t *testing.T) {
	var m *Model
	for _, keys := range []string{`{"app.exit":[]}`, `{"app.exit":["alt+q"]}`} {
		m = testModel(t, keys)
		m.addTab("")
		if runCloseCommand(m.key(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})) || len(m.tabs) != 2 {
			t.Fatal("disabled/replaced default still closed session")
		}
		if strings.Contains(keys, "alt+q") {
			if !runCloseCommand(m.key(tea.KeyPressMsg{Code: 'q', Mod: tea.ModAlt})) {
				t.Fatal("remapped exit did not quit")
			}
		}
	}
	m = testModel(t, "")
	m.addTab("")
	target := m.current()
	d := m.newDialog("input", "Extension input", "")
	d.requestID = "scoped"
	d.editor.SetValue("abc")
	target.dialogs = append(target.dialogs, d)
	m.focus(target)
	if runCloseCommand(m.key(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})) || len(m.tabs) != 2 || len(target.dialogs) != 1 {
		t.Fatal("exit shortcut escaped modal context")
	}
}

func TestSlashQuitBypassesExitGuard(t *testing.T) {
	m := testModel(t, "")
	m.current().state.Busy = true
	if cmd, handled := m.slash(m.current(), "/quit"); !handled || !runCloseCommand(cmd) {
		t.Fatal("explicit /quit no longer exits while busy")
	}
}
func TestExitDoesNotEscapeSearch(t *testing.T) {
	m := testModel(t, "")
	m.searching, m.search = "edit", "query"
	if runCloseCommand(m.key(tea.KeyPressMsg{Code: 'd', Mod: tea.ModCtrl})) || m.search != "query" || m.searching != "edit" {
		t.Fatal("exit shortcut escaped search or modified the query")
	}
}

func TestCloseSessionLeavesOtherRPCClientUsable(t *testing.T) {
	m := testModel(t, "")
	first := m.current()
	first.client, _ = fakeClient(t)
	second := m.addTab("")
	second.client, _ = fakeClient(t)
	m.activate(0)
	if runCloseCommand(m.closeSession(first)) {
		t.Fatal("unexpected quit")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, err := first.client.Call(ctx, map[string]any{"type": "get_state"}); err == nil {
		t.Fatal("closed tab's client remains open")
	}
	if _, err := second.client.Call(ctx, map[string]any{"type": "get_state"}); err != nil {
		t.Fatalf("other client stopped: %v", err)
	}
	if m.current() != second {
		t.Fatal("remaining client not active")
	}
}
func TestClosedStartingSessionLateClientIsCleanedUp(t *testing.T) {
	m := testModel(t, "")
	removed := m.current()
	m.addTab("")
	m.activate(0)
	runCloseCommand(m.closeSession(removed))
	client, _ := fakeClient(t)
	_, cmd := m.Update(openedMsg{id: removed.id, client: client})
	runCloseCommand(cmd)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, err := client.Call(ctx, map[string]any{"type": "get_state"}); err == nil {
		t.Fatal("late startup client leaked")
	}
	if len(m.tabs) != 1 {
		t.Fatal("late startup recreated removed tab")
	}
}
