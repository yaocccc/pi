package ui

import (
	"time"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/codex"
)

type quotaMsg struct {
	key        string
	generation uint64
	snapshot   codex.Snapshot
}

// Hydrate only a fresh draft. With forwarded Pi overrides, wait for the actual
// model identity rather than guessing which provider is selected.
func (m *Model) loadStartupQuota() {
	t := m.current()
	if t == nil || !t.draftOnly() || len(m.opts.PiArgs) > 0 {
		return
	}
	provider, _ := m.cfg.Settings["defaultProvider"].(string)
	model, _ := m.cfg.Settings["defaultModel"].(string)
	id, ok := m.quota.StartupIdentity(provider, model)
	if !ok {
		return
	}
	s, hit := m.quota.LoadCached(id)
	if !hit && provider != id.Provider {
		return
	}
	m.quotaStartupTab, m.quotaStartup = t.id, id
	m.quotaKey, m.quotaSnapshot = id.Provider+"\n"+id.BaseURL, s
}

func (m *Model) quotaIdentity() (string, codex.Identity) {
	t := m.current()
	if t != nil && t.id == m.quotaStartupTab && t.draftOnly() && t.state.Model.Provider == "" && !t.resume.preview && !t.resume.authoritative {
		id := m.quotaStartup
		return id.Provider + "\n" + id.BaseURL, id
	}
	if t == nil || t.state.Model.Provider != "openai-codex" {
		return "", codex.Identity{}
	}
	id := codex.Identity{Provider: t.state.Model.Provider, BaseURL: t.state.Model.BaseURL}
	return id.Provider + "\n" + id.BaseURL, id
}
func (m *Model) pollQuota(now time.Time) tea.Cmd {
	key, id := m.quotaIdentity()
	if t := m.current(); t == nil || (key == "" && t.state.Model.Provider == "" && !t.resume.preview && !t.resume.authoritative) {
		return nil // Session initialization must not invalidate cached quota.
	}
	if key != m.quotaKey {
		m.quotaGeneration++
		m.quotaKey = key
		m.quotaChecked = time.Time{}
		m.quotaSnapshot = codex.Snapshot{}
		if key != "" {
			m.quotaSnapshot, _ = m.quota.LoadCached(id)
		}
		m.refreshDashboard()
		m.quota.Cancel()
	}
	if key == "" || m.quotaPending || (!m.quotaChecked.IsZero() && now.Sub(m.quotaChecked) < time.Minute) {
		return nil
	}
	m.quotaPending = true
	m.quotaChecked = now
	generation, client := m.quotaGeneration, m.quota
	t := m.current()
	startup := t.id == m.quotaStartupTab && t.state.Model.Provider == ""
	provider, _ := m.cfg.Settings["defaultProvider"].(string)
	model, _ := m.cfg.Settings["defaultModel"].(string)
	return func() tea.Msg {
		// Model overrides may have changed since the first frame. Never use a
		// stale startup origin to authorize a new network request.
		if startup {
			if current, ok := client.StartupIdentity(provider, model); !ok || current != id {
				return quotaMsg{key: key, generation: generation}
			}
		}
		snapshot, err := client.Fetch(id)
		if err != nil {
			snapshot, _ = client.LoadCached(id)
		}
		return quotaMsg{key: key, generation: generation, snapshot: snapshot}
	}
}
