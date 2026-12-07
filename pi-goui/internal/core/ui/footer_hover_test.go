package ui

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
)

func TestFooterModelsGroupedByProvider(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	tab := m.current()
	tab.footerPinned = true
	tab.footerHover = footerHoverState{kind: "model"}
	m.footerReply(footerReplyMsg{kind: "model", reply: replyMsg{id: tab.id, data: json.RawMessage(`{"models":[{"id":"b1","provider":"beta"},{"id":"a1","provider":"alpha"},{"id":"b2","provider":"beta"}]}`)}})
	want := []string{"alpha", "a1", "beta", "b1", "b2"}
	if len(tab.footerHover.options) != len(want) {
		t.Fatal("missing provider headings")
	}
	for i, label := range want {
		if tab.footerHover.options[i].Label != label {
			t.Fatalf("row %d: want %s", i, label)
		}
	}
	rect := m.inputFooter(tab).model
	m.Update(tea.MouseMotionMsg{X: rect.x, Y: rect.y})
	box, _, _ := m.footerPopup(tab, "model")
	m.Update(tea.MouseMotionMsg{X: box.x + 2, Y: box.y + 1})
	if cmd, handled := m.clickFooterPopup(tab, box.x+2, box.y+1); !handled || cmd != nil {
		t.Fatal("provider heading must not submit a setting")
	}
}

// The picker names the setting on the left and its current value on the right.
var thinkingRow = regexp.MustCompile(`Thinking +high`)

func TestFooterPopupClickSelection(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	tab := m.current()
	c, _ := fakeClient(t)
	tab.client = c
	tab.state.Thinking = "high"
	tab.footerHover = footerHoverState{kind: "model", options: []option{{Label: "fake", Value: "fake"}}, settings: footerSettings{ready: true, levels: []option{{Label: "low", Value: "low"}, {Label: "high", Value: "high"}}}}
	rect := m.inputFooter(tab).model
	m.Update(tea.MouseClickMsg{X: rect.x, Y: rect.y, Button: tea.MouseLeft})
	if !thinkingRow.MatchString(ansi.Strip(m.View().Content)) {
		t.Fatal("missing current thinking level")
	}
	m.Update(tea.MouseWheelMsg{X: rect.x, Y: rect.y, Button: tea.MouseWheelDown})
	if tab.footerHover.setting || tab.state.Thinking != "high" {
		t.Fatal("wheel changed setting")
	}
	m.Update(tea.MouseMotionMsg{X: rect.x, Y: rect.y + 1})
	if m.footerPopupKind(tab) == "" || !thinkingRow.MatchString(ansi.Strip(m.View().Content)) {
		t.Fatal("popup disappeared inside editor")
	}
	box, _, _ := m.footerPopup(tab, "model")
	if box.y+box.height != rect.y || box.y+box.height <= m.editorTop(tab) {
		t.Fatal("popup should extend into editor and anchor above footer")
	}
	beforeHover := m.View().Content
	m.Update(tea.MouseMotionMsg{X: box.x + 2, Y: box.y + 1})
	if m.View().Content == beforeHover {
		t.Fatal("hover did not highlight option")
	}
	if m.footerPopupKind(tab) != "model" {
		t.Fatal("popup disappeared on entry")
	}
	m.Update(tea.MouseWheelMsg{X: box.x + 2, Y: box.y + 1, Button: tea.MouseWheelDown})
	if tab.footerHover.setting {
		t.Fatal("popup wheel changed setting")
	}
	row := m.settingRect(tab, false)
	if cmd := m.mouse(tea.Mouse{X: row.x, Y: row.y, Button: tea.MouseLeft}); cmd != nil || tab.footerHover.setting {
		t.Fatal("opening the dropdown should not set")
	}
	menu, open := m.settingMenu(tab)
	if !open {
		t.Fatal("setting row did not open its dropdown")
	}
	m.Update(tea.MouseMotionMsg{X: box.x - 5, Y: box.y - 10})
	if _, open = m.settingMenu(tab); !open || m.footerPopupKind(tab) != "model" || tab.selection.dragging || m.panelResize.dragging {
		t.Fatal("pointer leaving closed the dropdown")
	}
	cmd := m.mouse(tea.Mouse{X: menu.x + 2, Y: menu.y + 1, Button: tea.MouseLeft})
	if cmd == nil || !tab.footerPinned {
		t.Fatal("choice did not apply and keep the picker open")
	}
	reply := commandResult(cmd).(footerReplyMsg)
	if reply.reply.op != "set_thinking_level" || reply.selected.Value != "low" {
		t.Fatalf("wrong selection: %+v", reply)
	}
	m.key(tea.KeyPressMsg{Code: tea.KeyEscape})
	m.Update(tea.MouseMotionMsg{X: box.x - 1, Y: rect.y + 1})
	if m.footerPopupKind(tab) != "" {
		t.Fatal("popup remained after moving left within editor")
	}
	m.Update(tea.MouseMotionMsg{X: rect.x, Y: rect.y + 1})
	if m.footerPopupKind(tab) != "" {
		t.Fatal("closed popup reopened without hovering a label")
	}
}

func TestIdleFooterBrowsingIsLocal(t *testing.T) {
	for _, kind := range []string{"model", "thinking"} {
		t.Run(kind, func(t *testing.T) {
			m := testModel(t, "")
			m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
			owner := m.current()
			footer := m.inputFooter(owner)
			rect := footer.model
			if kind == "thinking" {
				rect.x += rect.width - 1
			}
			m.Update(tea.MouseMotionMsg{X: rect.x, Y: rect.y})
			if owner.footerPinned || owner.footerHover.kind != "" || strings.Contains(ansi.Strip(m.View().Content), "No local model preview") {
				t.Fatal("motion opened the picker or loaded local options")
			}
			if owner.cycle.phase != cycleIdle || owner.cycle.intent != nil || owner.client != nil || owner.cycle.inflight != 0 {
				t.Fatal("footer hover started Pi")
			}
			m.Update(tea.MouseClickMsg{X: rect.x, Y: rect.y, Button: tea.MouseLeft})
			if !owner.draftOnly() || owner.cycle.intent != nil {
				t.Fatal("opening the local picker started a session")
			}
			if !owner.footerPinned || len(owner.dialogs) != 0 || len(owner.footerHover.options) != 0 || !strings.Contains(ansi.Strip(m.View().Content), "No local model preview") {
				t.Fatal("either end of label must pin the same picker")
			}
		})
	}
}

func TestPinnedModelKeyboardSelection(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	owner := m.current()
	owner.client, _ = fakeClient(t)
	owner.editor.SetValue("keep draft")
	owner.state.Model.Provider, owner.state.Model.ID = "b", "two"
	lookup := m.openModelPopup(owner)().(footerReplyMsg)
	lookup.reply.data = json.RawMessage(`{"models":[{"provider":"a","id":"one"},{"provider":"b","id":"two"}]}`)
	m.Update(lookup)
	h := &owner.footerHover
	if h.options[h.cursor].Value != "b/two" {
		t.Fatal("popup did not initially focus the current model")
	}
	for _, key := range []rune{tea.KeyUp, tea.KeyDown} {
		m.Update(tea.KeyPressMsg{Code: key})
	}
	reply := m.key(tea.KeyPressMsg{Code: tea.KeyEnter})().(footerReplyMsg)
	if reply.reply.op != "set_model" || reply.selected.Value != "b/two" || !owner.footerPinned || owner.editor.Value() != "keep draft" {
		t.Fatalf("unexpected keyboard selection: %+v", reply)
	}
}

func TestPinnedModelOutsideClickDismisses(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	owner := m.current()
	label := m.inputFooter(owner).model
	click := func(x, y int) { m.Update(tea.MouseClickMsg{X: x, Y: y, Button: tea.MouseLeft}) }
	click(label.x, label.y)
	box, _, _ := m.footerPopup(owner, "model")
	click(box.x, box.y)
	if !owner.footerPinned {
		t.Fatal("clicking inside closed popup")
	}
	m.Update(tea.MouseMotionMsg{X: 0, Y: 0})
	if !owner.footerPinned {
		t.Fatal("moving outside closed the popup")
	}
	click(0, 0)
	if owner.footerPinned {
		t.Fatal("outside click failed to dismiss popup")
	}
	click(label.x, label.y)
	click(label.x, label.y)
	if owner.footerPinned || m.footerPopupKind(owner) != "" {
		t.Fatal("outside click failed to dismiss popup")
	}
}

func TestEscapeDismissesPickerAndHoverDoesNotReopen(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	owner := m.current()
	owner.client, _ = fakeClient(t)
	r := m.inputFooter(owner).model
	hover := tea.MouseMotionMsg{X: r.x, Y: r.y}
	m.Update(hover)
	if owner.cycle.inflight != 0 || owner.footerPinned || owner.footerHover.kind != "" {
		t.Fatal("hover opened the picker or queried Pi")
	}
	m.Update(tea.MouseClickMsg{X: r.x, Y: r.y, Button: tea.MouseLeft})
	m.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
	inflight := owner.cycle.inflight
	m.Update(hover)
	m.Update(tea.MouseMotionMsg{X: 0, Y: 0})
	m.Update(hover)
	if owner.footerPinned || owner.cycle.inflight != inflight {
		t.Fatal("moving back over the label reopened the picker or queried Pi")
	}
}

func TestMaterializedBlankPickerTabLoadsAndKeepsAvailableList(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	owner := m.current()
	owner.materialized = true
	r := m.inputFooter(owner).model
	m.Update(tea.MouseClickMsg{X: r.x, Y: r.y, Button: tea.MouseLeft})
	owner.footerHover = footerHoverState{} // Idle release; pointer hasn't moved.
	m.Update(tea.KeyPressMsg{Code: tea.KeyTab})
	if owner.cycle.intent == nil || !owner.footerHover.loading {
		t.Fatal("Tab did not load the visible model popup")
	}
	owner.client, _ = fakeClient(t)
	owner.cycle.phase, owner.cycle.primed = cycleActive, true
	owner.resume.pending, owner.resume.authoritative = false, true
	_, next := m.Update(commandResult(m.runCycleIntent(owner)))
	if msg, ok := commandResult(next).(levelsReply); ok {
		m.Update(msg)
	} else {
		t.Fatal("missing live level lookup")
	}
	if !owner.footerHover.available || len(owner.footerHover.options) == 0 || m.releaseReady(owner) {
		t.Fatal("available list not retained on idle blank session")
	}
	m.Update(tea.MouseMotionMsg{X: 0, Y: 0})
	if m.releaseReady(owner) {
		t.Fatal("moving away should keep the picker and its client")
	}
	m.Update(tea.KeyPressMsg{Code: tea.KeyEscape})
	if !m.releaseReady(owner) {
		t.Fatal("closing the popup should allow idle release")
	}
}

func TestPickerTabTogglesLiveModelScope(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	owner := m.current()
	owner.client, _ = fakeClient(t)
	m.cfg.Settings["enabledModels"] = []any{"fake/one", "fake/missing"}
	r := m.inputFooter(owner).model
	m.Update(tea.MouseClickMsg{X: r.x, Y: r.y, Button: tea.MouseLeft})
	m.footerReply(footerReplyMsg{kind: "model", reply: replyMsg{id: owner.id, client: owner.client, data: json.RawMessage(`{"models":[{"provider":"fake","id":"one"},{"provider":"fake","id":"two"}]}`)}})
	for i, want := range []int{2, 3, 2} { // Includes provider heading.
		if i > 0 {
			m.Update(tea.KeyPressMsg{Code: tea.KeyTab})
		}
		if got := len(owner.footerHover.options); got != want {
			t.Fatalf("toggle %d: got %d rows, want %d", i, got, want)
		}
	}
}

func TestFooterLookupSwitchAndRetry(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	tab := m.current()
	tab.client, _ = fakeClient(t)
	footer := m.inputFooter(tab)
	click := func() { m.Update(tea.MouseClickMsg{X: footer.model.x, Y: footer.model.y, Button: tea.MouseLeft}) }
	click()
	m.Update(tea.MouseMotionMsg{X: footer.model.x + footer.model.width - 1, Y: footer.model.y})
	if tab.cycle.inflight != 1 || !strings.Contains(ansi.Strip(m.View().Content), "Loading…") {
		t.Fatal("loading must correspond to one pending lookup")
	}
	reply := footerReplyMsg{kind: "model", reply: replyMsg{id: tab.id, client: tab.client, err: errors.New("offline")}}
	if m.footerReply(reply) != nil || tab.cycle.inflight != 0 || !strings.Contains(ansi.Strip(m.View().Content), "Options unavailable") {
		t.Fatal("failed lookup did not offer retry")
	}
	click()
	click()
	if !tab.footerHover.loading || tab.cycle.inflight != 1 {
		t.Fatal("reopening did not retry")
	}
	reply.reply.err = nil
	reply.reply.data = json.RawMessage(`{`)
	if m.footerReply(reply) != nil || tab.cycle.inflight != 0 {
		t.Fatal("invalid payload retried during hover")
	}
	click()
	click()
	reply.reply.data = json.RawMessage(`{"models":[{"provider":"fake","id":"one"}]}`)
	m.footerReply(reply)
	if tab.cycle.inflight != 0 || len(tab.footerHover.options) != 2 {
		t.Fatal("retry did not display backend options")
	}

	// An idle handoff must not present the previous backend's options,
	// including when an old reply arrives while the pointer is stationary.
	m.cycleClosed(cycleClosedMsg{id: tab.id, client: tab.client, generation: tab.cycle.generation})
	m.footerReply(reply)
	if tab.footerHover.loading || len(tab.footerHover.options) != 0 || !strings.Contains(ansi.Strip(m.View().Content), "No local model preview") {
		t.Fatal("backend handoff leaked stale options or left a spinner")
	}
}
