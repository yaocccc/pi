package ui

import (
	"strings"

	"pi-goui/internal/core/session"
)

// Explicit choices for a fresh draft only. The first submission owns backend
// validation; local catalog entries are not proof of availability.
type draftSettings struct {
	model    session.ModelInfo
	thinking string
}

func (s draftSettings) empty() bool { return s.model.ID == "" && s.thinking == "" }

// The first submission owns the choices it is in the process of applying.
func (t *tab) draftSettingsPending() bool { return t.resume.submit != nil && !t.draftSettings.empty() }

func (m *Model) stageDraftModel(t *tab, model session.ModelInfo) {
	if model.Provider == "" || model.ID == "" || (model.Provider == t.state.Model.Provider && model.ID == t.state.Model.ID) {
		return
	}
	// Keep the endpoint from trusted preview metadata only; the catalog is not
	// an authority for either the endpoint or the context window.
	t.draftSettings.model = session.ModelInfo{Provider: model.Provider, ID: model.ID}
	t.state.Model = t.draftSettings.model
	t.state.Stats.ContextWindow = 0
	t.state.Stats.ContextPercent, t.state.Stats.ContextTokens = nil, nil
	m.refreshDraftFooter(t)
}

func (m *Model) stageDraftThinking(t *tab, thinking string) {
	thinking = strings.TrimSpace(thinking)
	if thinking == "" || thinking == t.state.Thinking {
		return
	}
	t.draftSettings.thinking, t.state.Thinking = thinking, thinking
	m.refreshDraftFooter(t)
}

func (m *Model) refreshDraftFooter(t *tab) {
	h := &t.footerHover
	if !h.local {
		return
	}
	if h.kind == "model" {
		m.updateFooterModels(t)
	} else if h.kind == "thinking" {
		h.options, h.width = t.footerCatalog.options(h.kind, &t.state, nil)
		h.offset = 0
	}
}

func (m *Model) cycleDraftModel(t *tab, step int) {
	patterns, _ := m.cfg.Settings["enabledModels"].([]any)
	models := configuredModels(t.footerCatalog.localModels(), patterns)
	if len(models) == 0 {
		t.notify("No local models to cycle")
		return
	}
	next := 0
	if step < 0 {
		next = len(models) - 1
	}
	for i, model := range models {
		if model.Provider == t.state.Model.Provider && model.ID == t.state.Model.ID {
			next = (i + len(models) + step) % len(models)
			break
		}
	}
	m.stageDraftModel(t, models[next])
}

func (m *Model) cycleDraftThinking(t *tab) {
	options, _ := t.footerCatalog.options("thinking", &t.state, nil)
	if len(options) < 2 {
		t.notify("No other local thinking levels; use /thinking <level>")
		return
	}
	next := 0
	for i, o := range options {
		if o.Value == t.state.Thinking {
			next = (i + 1) % len(options)
			break
		}
	}
	m.stageDraftThinking(t, options[next].Value)
}
