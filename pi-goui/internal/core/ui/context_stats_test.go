package ui

import (
	"encoding/json"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	rpc "pi-goui/internal/runtime"
)

// Each get_session_stats call reports a larger context, as after each turn.
func TestUIContextStatsRPCProcess(t *testing.T) {
	calls := 0
	runUIRPCFixture(func(kind string, req map[string]any) (any, string) {
		if kind != "get_session_stats" {
			return map[string]any{}, ""
		}
		calls++
		return map[string]any{
			"tokens":       map[string]any{"input": 900 * calls, "output": 1, "total": 900*calls + 1},
			"cost":         9.5,
			"contextUsage": map[string]any{"tokens": 10000 * calls, "percent": 5 * calls, "contextWindow": 200000},
		}, ""
	})
}

func collectContextStats(cmd tea.Cmd) []contextStatsMsg {
	if cmd == nil {
		return nil
	}
	switch msg := cmd().(type) {
	case contextStatsMsg:
		return []contextStatsMsg{msg}
	case tea.BatchMsg:
		var out []contextStatsMsg
		for _, child := range msg {
			out = append(out, collectContextStats(child)...)
		}
		return out
	}
	return nil
}

func TestTurnEndRefreshesFooterContextDuringRun(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 180, Height: 40})
	tab := m.current()
	cfg, wire := fakeConfigFor(t, "TestUIContextStatsRPCProcess")
	tab.client = startFixtureClient(t, cfg)
	tab.state.Stats.Input, tab.state.Stats.Cost, tab.state.Stats.HasCost = 7, 0.25, true
	event := func(raw string) tea.Cmd {
		// The real handler. Only turn commands are run by the test; other
		// events' refreshes are left unexecuted.
		cmds, _ := m.applyEventBatch(tab, []rpc.Event{{Data: json.RawMessage(raw)}})
		return tea.Batch(cmds...)
	}
	footer := func() string { return ansi.Strip(m.View().Content) }
	event(`{"type":"agent_start"}`)
	if !tab.ownRunActive() {
		t.Fatal("fixture run is not active")
	}

	// Two turns end before the first answer: one query, one coalesced follow-up.
	answer := collectContextStats(event(`{"type":"turn_end"}`))
	if len(answer) != 1 || len(collectContextStats(event(`{"type":"turn_end"}`))) != 0 || !tab.contextStats.pending {
		t.Fatal("turns did not coalesce into one in-flight query")
	}
	// Streaming continues and moves the revision while the answer is pending.
	event(`{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"more"}}`)
	_, follow := m.Update(answer[0])
	if !strings.Contains(footer(), "5.0% 10K/200K") || tab.state.Stats.Input != 7 || tab.state.Stats.Cost != 0.25 {
		t.Fatalf("turn answer not shown or touched other stats: %+v", tab.state.Stats)
	}
	answer = collectContextStats(follow)
	if len(answer) != 1 {
		t.Fatal("coalesced turn did not query again")
	}
	m.Update(answer[0])
	if !strings.Contains(footer(), "10.0% 20K/200K") || tab.contextStats.pending || tab.contextStats.client != nil {
		t.Fatal("follow-up answer not shown or slot not released")
	}

	// An answer overtaken by the settled run's final refresh is rejected.
	late := collectContextStats(event(`{"type":"turn_end"}`))
	event(`{"type":"agent_settled"}`)
	if len(late) != 1 {
		t.Fatal("late query not issued")
	}
	m.Update(late[0])
	if !strings.Contains(footer(), "10.0% 20K/200K") || tab.contextStats.client != nil {
		t.Fatal("stale answer overwrote the settled stats or kept the slot")
	}
	calls := 0
	for _, r := range wireRecords(t, wire, 3) {
		if r["type"] == "get_session_stats" {
			calls++
		} else {
			t.Fatalf("unexpected backend command %v", r["type"])
		}
	}
	if calls != 3 {
		t.Fatalf("want 3 stats queries, got %d", calls)
	}
}

func TestContextStatsRejectsReplacedOwnersAndKeepsUnknown(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	other := m.addTab("")
	tab.client, _ = fakeClient(t) // Answers get_session_stats without contextUsage.
	tokens, percent := 42, 21.0
	tab.state.Stats.ContextTokens, tab.state.Stats.ContextPercent, tab.state.Stats.ContextWindow = &tokens, &percent, 200
	other.state.Stats.ContextTokens = &tokens

	// Missing usage leaves the known value and frees the slot.
	missing := collectContextStats(m.contextStatsEvent(tab, "turn_end"))
	if len(missing) != 1 || len(missing[0].stats) == 0 {
		t.Fatal("query did not reach the backend")
	}
	m.Update(missing[0])
	if tab.state.Stats.ContextTokens != &tokens || tab.contextStats.client != nil {
		t.Fatal("absent contextUsage changed the footer or kept the slot")
	}

	// A failed call (no stats) changes nothing.
	failed := contextStatsMsg{id: tab.id, client: tab.client, generation: tab.cycle.generation, epoch: tab.contextStats.epoch}
	tab.contextStats.client = tab.client
	m.Update(failed)
	if tab.state.Stats.ContextTokens != &tokens || tab.contextStats.client != nil {
		t.Fatal("failed query changed stats")
	}

	known := json.RawMessage(`{"contextUsage":{"tokens":1000,"percent":50,"contextWindow":2000}}`)
	answer := func() contextStatsMsg {
		tab.contextStats = contextStatsState{client: tab.client, epoch: tab.contextStats.epoch}
		return contextStatsMsg{id: tab.id, client: tab.client, generation: tab.cycle.generation, epoch: tab.contextStats.epoch, stats: known}
	}
	// Another cycle generation, session or client never applies.
	v := answer()
	tab.cycle.generation++
	m.Update(v)
	v = answer()
	tab.state.File = "/elsewhere.jsonl"
	m.Update(v)
	tab.state.File = ""
	v = answer()
	tab.client, _ = fakeClient(t)
	if m.contextStatsEvent(tab, "turn_end") == nil {
		t.Fatal("a new client must not wait for the old client's query")
	}
	m.Update(v)
	if tab.state.Stats.ContextTokens != &tokens || tab.contextStats.client != tab.client {
		t.Fatal("stale owner applied or released the new client's slot")
	}

	// Explicitly unknown usage (after compaction) is shown as unknown.
	tab.contextStats = contextStatsState{}
	v = answer()
	v.stats = json.RawMessage(`{"contextUsage":{"tokens":null,"percent":null,"contextWindow":2000}}`)
	m.Update(v)
	if tab.state.Stats.ContextTokens != nil || tab.state.Stats.ContextPercent != nil || tab.state.Stats.ContextWindow != 2000 {
		t.Fatal("unknown usage not applied")
	}
	if other.state.Stats.ContextTokens != &tokens {
		t.Fatal("another tab changed")
	}

	// Compaction invalidates an earlier answer and queries again.
	v = answer()
	if m.contextStatsEvent(tab, "compaction_end") != nil || !tab.contextStats.pending {
		t.Fatal("compaction_end did not queue a fresh query")
	}
	m.Update(v)
	if tab.state.Stats.ContextTokens != nil || tab.contextStats.client != tab.client || tab.contextStats.pending {
		t.Fatal("pre-compaction answer applied, or no fresh query")
	}

	// A closed tab ignores its answer.
	v = answer()
	m.closeSession(tab)
	m.Update(v)
}
