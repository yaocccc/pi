package ui

import (
	"context"
	"encoding/json"
	"time"

	tea "charm.land/bubbletea/v2"
	rpc "pi-goui/internal/runtime"
)

// contextStatsState refreshes only the footer's context usage after each turn.
// At most one query is in flight per tab; turns ending meanwhile coalesce into
// one follow-up query. epoch rejects answers overtaken by an authoritative
// boundary (compaction, settled run) whose own refresh may land first.
type contextStatsState struct {
	client  *rpc.Client // Owner of the in-flight query; nil when idle.
	pending bool
	epoch   uint64
}

type contextStatsMsg struct {
	id             int
	client         *rpc.Client
	generation     uint64
	epoch          uint64
	file, sourceID string
	stats          json.RawMessage
}

func (m *Model) requestContextStats(t *tab) tea.Cmd {
	if t.client == nil || t.dead {
		return nil
	}
	if t.contextStats.client == t.client {
		t.contextStats.pending = true
		return nil
	}
	t.contextStats.client, t.contextStats.pending = t.client, false
	msg := contextStatsMsg{id: t.id, client: t.client, generation: t.cycle.generation, epoch: t.contextStats.epoch, file: t.state.File, sourceID: t.state.ID}
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if raw, err := msg.client.Call(ctx, map[string]any{"type": "get_session_stats"}); err == nil {
			msg.stats = raw
		}
		return msg
	}
}

func (m *Model) applyContextStats(v contextStatsMsg) tea.Cmd {
	t := m.byID(v.id)
	if t == nil || t.contextStats.client != v.client {
		return nil // A replaced client's query no longer owns the slot.
	}
	t.contextStats.client = nil
	if t.dead || t.client != v.client {
		t.contextStats.pending = false
		return nil
	}
	if v.epoch == t.contextStats.epoch && t.cycle.generation == v.generation && t.state.File == v.file && t.state.ID == v.sourceID && len(v.stats) > 0 {
		var usage struct {
			ContextUsage *struct {
				Tokens        *int
				Percent       *float64
				ContextWindow int
			}
		}
		// Absent usage is unknown, not zero; an explicit null token count is
		// Pi's own "unknown until the next response" and is shown as such.
		if json.Unmarshal(v.stats, &usage) == nil && usage.ContextUsage != nil {
			s := &t.state.Stats
			s.ContextTokens, s.ContextPercent = usage.ContextUsage.Tokens, usage.ContextUsage.Percent
			if usage.ContextUsage.ContextWindow > 0 {
				s.ContextWindow = usage.ContextUsage.ContextWindow
			}
		}
	}
	if t.contextStats.pending {
		return m.requestContextStats(t)
	}
	return nil
}

// contextStatsEvent queries after each turn and after compaction. Compaction
// and a settled run (whose snapshot reloads the full stats) also invalidate
// answers to earlier queries, which may arrive after the newer values.
func (m *Model) contextStatsEvent(t *tab, eventType string) tea.Cmd {
	switch eventType {
	case "turn_end":
		return m.requestContextStats(t)
	case "compaction_end":
		t.contextStats.epoch++
		return m.requestContextStats(t)
	case "agent_start", "agent_settled", "compaction_start":
		t.contextStats.epoch++
		t.contextStats.pending = false
	}
	return nil
}
