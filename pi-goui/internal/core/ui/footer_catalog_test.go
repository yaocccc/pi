package ui

import (
	"path/filepath"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

func TestSavedDisconnectedFooterSelectionStillValidatesLiveOptions(t *testing.T) {
	for _, tc := range []struct{ kind, value, op string }{{"model", "fake/two", "set_model"}, {"thinking", "low", "set_thinking_level"}, {"model", "fake/retired", ""}, {"thinking", "max", ""}} {
		t.Run(tc.value, func(t *testing.T) {
			m := testModel(t, "")
			owner := m.addTab(actionFile(t, "existing"))
			o := option{Value: tc.value}
			if tc.kind == "model" {
				o.Data = session.ModelInfo{Provider: "fake", ID: strings.TrimPrefix(tc.value, "fake/")}
			}
			owner.footerHover.local = true
			if m.applyFooterOption(owner, tc.kind, o) == nil || owner.cycle.intent == nil {
				t.Fatal("saved tab did not request validation")
			}
			owner.client, _ = fakeClient(t)
			owner.resume.pending = false
			owner.cycle.phase = cycleActive
			lookup := commandResult(m.runCycleIntent(owner)).(footerReplyMsg)
			if lookup.reply.op != footerListOp(tc.kind) {
				t.Fatal("saved preview skipped validation")
			}
			set := m.footerReply(lookup)
			if tc.op == "" {
				if len(owner.dialogs) != 0 || !owner.footerPinned {
					t.Fatal("stale option did not fall back to picker")
				}
				return
			}
			reply := commandResult(set).(footerReplyMsg)
			if reply.reply.err != nil || reply.reply.op != tc.op || reply.selected.Value != tc.value {
				t.Fatalf("wrong confirmed selection: %+v", reply)
			}
		})
	}
}

func TestColdHoverPreviewAndSelectionBeforeFirstMessage(t *testing.T) {
	for _, tc := range []struct {
		kind, label string
	}{
		{"model", "two"}, {"thinking", "low"},
		{"model", "retired"}, {"thinking", "max"},
	} {
		t.Run(tc.kind+"/"+tc.label, func(t *testing.T) {
			m := testModel(t, "")
			m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
			owner := m.current()
			scoped := tc.kind == "model" && tc.label == "two"
			if tc.label == "retired" {
				m.cfg.Settings["enabledModels"] = []any{"fake/retired"}
			}
			if scoped {
				m.cfg.Settings["enabledModels"] = []any{"fake/tw*:high", "two"}
			}
			checkScope := func() {
				t.Helper()
				if scoped {
					rows := owner.footerHover.options
					if len(rows) != 2 || rows[0].Label != "fake" || rows[1].Value != "fake/two" {
						t.Fatalf("unexpected scoped model rows: %+v", rows)
					}
				}
			}
			writePreviewConfig(t, filepath.Join(m.cfg.AgentDir, "settings.json"), `{"defaultProvider":"fake","defaultModel":"one","defaultThinkingLevel":"high"}`)
			writePreviewConfig(t, filepath.Join(m.cfg.AgentDir, "models-store.json"), `{"fake":{"models":[{"id":"one","thinkingLevelMap":{"low":"low","max":"max","minimal":null}},{"id":"retired"}]}}`)
			writePreviewConfig(t, filepath.Join(m.cfg.AgentDir, "models.json"), `{"providers":{"fake":{"models":[{"id":"two"}]}}}`)
			preview := m.previewSession(owner)
			m.Update(preview())
			f := m.inputFooter(owner)
			label := f.model
			m.Update(tea.MouseClickMsg{X: label.x, Y: label.y, Button: tea.MouseLeft})
			checkScope()
			view := ansi.Strip(m.View().Content)
			if m.footerPopupKind(owner) == "" || (tc.kind == "model" && !strings.Contains(view, tc.label)) || (tc.kind == "thinking" && !strings.Contains(view, "▾")) || strings.Contains(view, "Loading…") || strings.Contains(view, "minimal") {
				t.Fatalf("wrong offline %s menu: %s", tc.kind, view)
			}
			if owner.client != nil || owner.cycle.intent != nil || owner.cycle.inflight != 0 || owner.cycle.phase != cycleIdle {
				t.Fatal("opening the picker started a writer")
			}
			row := -1
			opts := owner.footerHover.options
			if tc.kind == "thinking" {
				opts = owner.footerHover.settings.levels
			}
			for i, o := range opts {
				if o.Label == tc.label {
					row = i
					break
				}
			}
			if row < 0 {
				t.Fatal("no matching option")
			}
			box, start, _ := m.footerPopup(owner, "model")
			x, y := box.x+2, box.y+1+row-start
			if tc.kind == "thinking" {
				r := m.settingRect(owner, false)
				m.Update(tea.MouseClickMsg{X: r.x, Y: r.y, Button: tea.MouseLeft})
				menu, open := m.settingMenu(owner)
				if !open {
					t.Fatal("thinking dropdown did not open")
				}
				x, y = menu.x+2, menu.y+1+row-menu.start
			}
			m.Update(tea.MouseMotionMsg{X: x, Y: y})
			m.Update(tea.MouseClickMsg{X: x, Y: y, Button: tea.MouseLeft})
			if !owner.draftOnly() || owner.cycle.intent != nil || owner.cycle.inflight != 0 || len(m.pool.clients) != 0 {
				t.Fatal("click materialized a draft")
			}
			checkScope()
			if tc.kind == "model" && (owner.draftSettings.model.ID != tc.label || owner.state.Model.ID != tc.label) ||
				tc.kind == "thinking" && (owner.draftSettings.thinking != tc.label || owner.state.Thinking != tc.label) {
				t.Fatalf("selection was not staged: %+v", owner.draftSettings)
			}
		})
	}
}
