package ui

import (
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
)

func TestDraftMaterializesOnlyOnFirstMessage(t *testing.T) {
	for _, op := range []string{"set_model", "set_thinking_level", "prompt"} {
		t.Run(op, func(t *testing.T) {
			m := testModel(t, "")
			tab := m.current()
			tab.state.Model.Provider, tab.state.Model.ID, tab.state.Thinking = "provider", "old", "low"
			m.requestCall(tab, "set_model", map[string]any{"provider": "provider", "modelId": "old"})
			m.requestCall(tab, "set_thinking_level", map[string]any{"level": "low"})
			if len(m.sidebarEntries()) != 0 || tab.cycle.phase != cycleIdle {
				t.Fatal("unchanged settings materialized a session")
			}
			switch op {
			case "prompt":
				tab.setValue("Hello")
				m.submit(tab, false)
			case "set_model":
				m.requestCall(tab, op, map[string]any{"provider": "provider", "modelId": "new"})
			case "set_thinking_level":
				m.requestCall(tab, op, map[string]any{"level": "high"})
			}
			if op != "prompt" {
				if !tab.draftOnly() || len(m.sidebarEntries()) != 0 || tab.draftSettings.empty() {
					t.Fatalf("%s did not stage a cold draft", op)
				}
				tab.setValue("Hello")
				m.submit(tab, false)
			}
			if len(m.sidebarEntries()) != 1 || m.current() != tab || !tab.materialized || tab.cycle.phase != cycleStarting {
				t.Fatalf("%s did not materialize the original draft", op)
			}
			generation := tab.cycle.generation
			m.submit(tab, false)
			if len(m.sidebarEntries()) != 1 || tab.cycle.generation != generation {
				t.Fatal("repeated input started another session")
			}
		})
	}
}

func TestNewSessionSidebarStatus(t *testing.T) {
	for _, tc := range []struct {
		name    string
		draft   string
		phase   cyclePhase
		working bool
	}{
		{name: "empty"},
		{name: "unsent draft", draft: "not submitted"},
		{name: "explicit submission starting", phase: cycleStarting, working: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := testModel(t, "")
			m.Update(tea.WindowSizeMsg{Width: 150, Height: 42})
			tab := m.current()
			tab.state.Name = "NEW-LOCAL-SESSION"
			tab.setValue(tc.draft)
			tab.cycle.phase = tc.phase
			tab.materialized = tc.working
			if tab.client != nil {
				t.Fatal("new session unexpectedly has a backend")
			}
			var sidebar strings.Builder
			for _, line := range strings.Split(ansi.Strip(m.View().Content), "\n") {
				sidebar.WriteString(ansi.Cut(line, m.mainWidth(), m.width))
				sidebar.WriteByte('\n')
			}
			text := sidebar.String()
			if strings.Contains(text, "NEW-LOCAL-SESSION") != tc.working {
				t.Fatalf("session row missing from sidebar: %s", text)
			}
			if strings.Contains(text, "◌") || strings.Contains(text, "│ … ") || strings.Contains(m.View().Content, "\x1b[5m") {
				t.Fatalf("unexpected sidebar status (working=%v): %s", tc.working, text)
			}
			if !tc.working && ansi.Strip(m.workingLine(tab)) != "" {
				t.Fatal("idle belongs in the sidebar, not the working message")
			}
			if tab.client != nil || tab.editor.Value() != tc.draft {
				t.Fatal("rendering started a backend or changed the draft")
			}
		})
	}
}
