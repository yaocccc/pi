package ui

import (
	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/claude"
	"pi-goui/internal/core/codex"
	"time"
)

type quotaMsg struct {
	generation uint64
	snapshot   codex.Snapshot
}
type claudeQuotaMsg struct {
	generation uint64
	snapshot   claude.Snapshot
}

// Quotas belong to logins, not the selected tab. Read the local cache before
// the first frame; subsequent configuration and credential reads run off-loop.
func (m *Model) loadStartupQuota() {
	if id, ok := m.quota.StartupIdentity("", ""); ok {
		m.quotaSnapshot, _ = m.quota.LoadCached(id)
	}
	m.claudeSnapshot = m.claudeQuota.LoadCached()
}

type quotaPoll struct {
	pending    bool
	checked    time.Time
	generation uint64
}

func (p *quotaPoll) start(now time.Time, fetch func(uint64) tea.Msg) tea.Cmd {
	if p.pending || (!p.checked.IsZero() && now.Sub(p.checked) < time.Minute) {
		return nil
	}
	p.generation++
	g := p.generation
	p.pending = true
	p.checked = now
	return func() tea.Msg { return fetch(g) }
}
func (p *quotaPoll) receive(g uint64) bool {
	if !p.pending || p.generation != g {
		return false
	}
	p.pending = false
	return true
}
func (m *Model) pollQuota(now time.Time) tea.Cmd {
	cod, ant := m.quota, m.claudeQuota
	return tea.Batch(m.codexPoll.start(now, func(g uint64) tea.Msg {
		var s codex.Snapshot
		// Check every configured Codex override, including model-specific origins.
		if id, ok := cod.StartupIdentity("", ""); ok {
			var err error
			s, err = cod.Fetch(id)
			if err != nil {
				s, _ = cod.LoadCached(id)
			}
		}
		return quotaMsg{g, s}
	}), m.claudePoll.start(now, func(g uint64) tea.Msg {
		s, err := ant.Fetch()
		if err != nil {
			s = ant.LoadCached()
		}
		return claudeQuotaMsg{g, s}
	}))
}
