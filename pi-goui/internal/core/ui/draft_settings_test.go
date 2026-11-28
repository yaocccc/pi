package ui

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/session"
)

func assertColdDraft(t *testing.T, m *Model, owner *tab) {
	t.Helper()
	if !owner.draftOnly() || owner.cycle.intent != nil || owner.cycle.inflight != 0 || len(m.pool.clients) != 0 {
		t.Fatal("setting or browsing acquired a session")
	}
	if _, err := os.Stat(filepath.Join(m.cfg.AgentDir, "sessions")); !os.IsNotExist(err) {
		t.Fatalf("unexpected session directory: %v", err)
	}
}

func TestColdDraftSettingsSurviveLatePreviewAndResume(t *testing.T) {
	m := testModel(t, "")
	owner := m.current()
	settings := filepath.Join(m.cfg.AgentDir, "settings.json")
	const defaults = `{"defaultProvider":"fake","defaultModel":"first","defaultThinkingLevel":"medium"}`
	writePreviewConfig(t, settings, defaults)
	preview := m.previewSession(owner)
	m.requestCall(owner, "set_model", map[string]any{"provider": "fake", "modelId": "selected"})
	m.slash(owner, "/thinking high")
	m.Update(preview())
	if owner.state.Model.ID != "selected" || owner.state.Thinking != "high" {
		t.Fatal("late metadata wiped choices")
	}
	assertColdDraft(t, m, owner)
	raw, err := os.ReadFile(settings)
	if err != nil || string(raw) != defaults {
		t.Fatalf("Pi settings were changed: %v", err)
	}
	file := actionFile(t, "other-history")
	if m.openRecent(file) == nil || m.current() == owner || m.byID(owner.id) != owner {
		t.Fatal("opening history discarded a configured draft")
	}
	m.activate(0)
	if m.current() != owner || owner.draftSettings.model.ID != "selected" || owner.draftSettings.thinking != "high" {
		t.Fatal("draft settings did not follow original tab")
	}
	restarted := New(m.opts, m.cfg)
	defer restarted.Close()
	restarted.Update(restarted.previewSession(restarted.current())())
	if !restarted.current().draftSettings.empty() || restarted.current().state.Model.ID != "first" || restarted.current().state.Thinking != "medium" {
		t.Fatal("draft preferences leaked to a new UI")
	}
}

func TestColdDraftModelScopesAndCycles(t *testing.T) {
	m := testModel(t, "")
	owner := m.current()
	m.cfg.Settings["enabledModels"] = []any{"fake/a", "fake/b"}
	owner.footerCatalog = &footerCatalog{models: []session.ModelInfo{{Provider: "fake", ID: "a"}, {Provider: "fake", ID: "b"}, {Provider: "fake", ID: "c"}}, levels: map[[2]string]map[string]json.RawMessage{{"fake", "a"}: {"off": json.RawMessage(`"off"`), "low": json.RawMessage(`"low"`), "high": json.RawMessage(`"high"`)}}}
	owner.state.Model = owner.footerCatalog.models[0]
	owner.state.Thinking = "off"
	m.openModelPopup(owner)
	if len(owner.footerHover.options) != 3 {
		t.Fatal("default footer scope ignored")
	}
	owner.footerHover = footerHoverState{} // layout changed; no mouse motion required
	if cmd := m.key(tea.KeyPressMsg{Code: tea.KeyTab}); cmd != nil || len(owner.footerHover.options) != 4 {
		t.Fatal("footer Tab didn't expand local options")
	}
	if cmd := m.key(tea.KeyPressMsg{Code: tea.KeyTab}); cmd != nil || len(owner.footerHover.options) != 3 {
		t.Fatal("footer Tab didn't restore scope")
	}
	m.dismissFooterPopup(owner, 0, 0)
	m.requestCall(owner, "get_available_models", nil)
	d := owner.dialogs[0]
	if cmd := m.key(tea.KeyPressMsg{Code: tea.KeyTab}); cmd != nil || !d.availableScope || len(d.options) != 3 {
		t.Fatal("dialog Tab didn't expand local options")
	}
	if cmd := m.key(tea.KeyPressMsg{Code: tea.KeyTab}); cmd != nil || d.availableScope || len(d.options) != 2 {
		t.Fatal("dialog Tab didn't restore scope")
	}
	owner.dialogs = nil
	m.requestCall(owner, "cycle_model", nil)
	if owner.state.Model.ID != "b" {
		t.Fatal("forward cycle ignored scope")
	}
	m.cycleBackward(owner)
	if owner.state.Model.ID != "a" {
		t.Fatal("backward cycle ignored scope")
	}
	for _, want := range []string{"low", "high", "off"} {
		m.requestCall(owner, "cycle_thinking_level", nil)
		if owner.state.Thinking != want {
			t.Fatalf("thinking cycle: %q != %q", owner.state.Thinking, want)
		}
	}
	assertColdDraft(t, m, owner)
}

func TestColdThinkingOptionsStayInIntensityOrder(t *testing.T) {
	m := testModel(t, "")
	owner := m.current()
	owner.state.Model = session.ModelInfo{Provider: "fake", ID: "a"}
	levels := map[string]json.RawMessage{}
	for _, level := range []string{"zeta", "medium", "xhigh", "off", "low", "alpha", "high"} {
		levels[level] = json.RawMessage(`true`)
	}
	levels["minimal"] = json.RawMessage(`null`)
	owner.footerCatalog = &footerCatalog{levels: map[[2]string]map[string]json.RawMessage{{"fake", "a"}: levels}}
	want := []string{"off", "low", "medium", "high", "xhigh", "alpha", "zeta"}
	for index, current := range want {
		owner.state.Thinking = current
		m.openLocalSettingPicker(owner, "get_available_thinking_levels")
		d := owner.dialogs[0]
		owner.dialogs = nil
		if len(d.options) != len(want) || d.selected != index {
			t.Fatalf("wrong options or selection for %q: %+v", current, d)
		}
		for i, o := range d.options {
			if o.Value != want[i] {
				t.Fatalf("%q: option %d = %s, want %s", current, i, o.Value, want[i])
			}
		}
		m.cycleDraftThinking(owner)
		if owner.state.Thinking != want[(index+1)%len(want)] {
			t.Fatal("cycle order differs from menu order")
		}
	}
	assertColdDraft(t, m, owner)
}

func TestColdDraftDisabledBindingsDoNotStageSettings(t *testing.T) {
	m := testModel(t, `{"app.model.cycleForward":[],"app.thinking.cycle":[],"tui.input.tab":[]}`)
	owner := m.current()
	owner.state.Model = session.ModelInfo{Provider: "fake", ID: "a"}
	owner.state.Thinking = "off"
	owner.footerCatalog = &footerCatalog{models: []session.ModelInfo{owner.state.Model, {Provider: "fake", ID: "b"}}}
	m.key(tea.KeyPressMsg{Code: 'p', Mod: tea.ModCtrl})
	m.key(tea.KeyPressMsg{Code: tea.KeyTab, Mod: tea.ModShift})
	m.openModelPopup(owner)
	m.key(tea.KeyPressMsg{Code: tea.KeyTab})
	if owner.footerHover.available || !owner.draftSettings.empty() {
		t.Fatal("disabled binding changed draft")
	}
	assertColdDraft(t, m, owner)
}
