package ui

import (
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/claude"
	"pi-goui/internal/core/codex"
	"pi-goui/internal/core/render"
)

func TestQuotaByLoginAndRejectsLateReply(t *testing.T) {
	m := testModel(t, "")
	now := time.Now()
	for _, cmd := range m.pollQuota(now)().(tea.BatchMsg) {
		m.Update(cmd())
	}
	if len(m.displayQuota()) != 0 {
		t.Fatal("signed-out quota rows")
	}
	m.pollQuota(now.Add(time.Minute))
	value := 80.
	m.Update(quotaMsg{m.codexPoll.generation, codex.Snapshot{LoggedIn: true, RemainingPercent: &value}})
	m.current().state.Model.Provider = "other"
	if rows := m.displayQuota(); len(rows) != 1 || rows[0].RemainingPercent != &value {
		t.Fatal("login depended on selected model")
	}
	// The other provider may finish later without blocking Codex.
	m.Update(claudeQuotaMsg{m.claudePoll.generation, claude.Snapshot{LoggedIn: true, Models: []claude.Window{{Name: "Fable"}}}})
	if rows := m.displayQuota(); len(rows) != 3 || rows[0].Label != "Codex" || rows[1].Label != "Claude" || rows[2].Label != "Fable" {
		t.Fatal(rows)
	}
	m.pollQuota(now.Add(2 * time.Minute))
	m.Update(quotaMsg{m.codexPoll.generation - 1, codex.Snapshot{}})
	m.Update(claudeQuotaMsg{m.claudePoll.generation - 1, claude.Snapshot{}})
	if len(m.displayQuota()) != 3 || !m.codexPoll.pending || !m.claudePoll.pending {
		t.Fatal("stale response applied")
	}
	m.Update(quotaMsg{m.codexPoll.generation, codex.Snapshot{}})
	if rows := m.displayQuota(); len(rows) != 2 || rows[0].Label != "Claude" {
		t.Fatal(rows)
	}
}
func TestWorkingCompletionPersistsUntilNewMainInput(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	tab.status = "Ready"
	if ansi.Strip(m.workingLine(tab)) != "" {
		t.Fatal("idle Ready must be hidden")
	}
	now := time.Now().Add(-2 * time.Second)
	tab.working.apply([]byte(`{"type":"agent_start"}`), now)
	tab.working.apply([]byte(`{"type":"turn_start"}`), now)
	tab.working.apply([]byte(`{"type":"agent_settled"}`), now.Add(time.Second))
	before := ansi.Strip(m.workingLine(tab))
	if !strings.HasPrefix(before, "✓ 1 turns") {
		t.Fatal(before)
	}
	m.Update(tickMsg(time.Now()))
	if ansi.Strip(m.workingLine(tab)) != before {
		t.Fatal("finished metrics changed during idle tick")
	}
	press(m, 'n', 0, "n")
	if ansi.Strip(m.workingLine(tab)) != "" {
		t.Fatal("new input did not clear completed working line")
	}
	tab.working.apply([]byte(`{"type":"agent_start"}`), time.Now())
	tab.state.Busy = true
	press(m, 'x', 0, "x")
	if !tab.working.Active {
		t.Fatal("typing steering draft interrupted active metrics")
	}
}
func TestScrollMessageProgressAndLatestHitbox(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	m.Update(tea.WindowSizeMsg{Width: 80, Height: 20})
	tab.doc = render.Document{DocumentRows: render.TextRows(strings.Repeat("row\n", 200)), MessageCount: 345, Blocks: []render.Block{{Start: 0, End: 3, MessageIndex: 121}, {Start: 3, End: 6, MessageIndex: 122}, {Start: 6, End: 80, MessageIndex: 123}, {Start: 80, End: 200, MessageIndex: 124}}}
	tab.dirty = false
	tab.follow = false
	tab.offset = 0
	if got := m.scrollProgress(tab); got != "123/345" {
		t.Fatal(got)
	}
	label, rect, ok := m.latestButton(tab)
	if !ok {
		t.Fatal("button hidden while scrolling")
	}
	line := ansi.Strip(m.statusLine(tab, ""))
	if !strings.Contains(line, "123/345 "+label) {
		t.Fatal(line)
	}
	if ansi.Cut(line, rect.x, rect.x+rect.width) != label {
		t.Fatal("counter moved button hitbox")
	}
	tab.offset = 81
	if m.scrollProgress(tab) != "124/345" {
		t.Fatal("message ordinal did not advance")
	}
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: rect.x, Y: rect.y})
	if !tab.follow {
		t.Fatal("latest click no longer follows")
	}
}
