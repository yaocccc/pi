package ui

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/session"
	rpc "pi-goui/internal/runtime"
)

type draftSettingsReady struct {
	owner      *tab
	client     *rpc.Client
	generation uint64
	pending    *resumeSubmission
	err        error
}

// The local catalog is only a preview. Check the live model list before
// setting the model, then check levels for that model (not the previous one).
func (s draftSettings) apply(ctx context.Context, c *rpc.Client) error {
	if s.model.ID != "" {
		raw, err := c.Call(ctx, map[string]any{"type": "get_available_models"})
		if err != nil {
			return err
		}
		var data struct{ Models []session.ModelInfo }
		if err := json.Unmarshal(raw, &data); err != nil {
			return err
		}
		if !slices.ContainsFunc(data.Models, func(item session.ModelInfo) bool { return item.Provider == s.model.Provider && item.ID == s.model.ID }) {
			return errors.New("selected model is no longer available")
		}
		if _, err := c.Call(ctx, map[string]any{"type": "set_model", "provider": s.model.Provider, "modelId": s.model.ID}); err != nil {
			return err
		}
	}
	if s.thinking != "" {
		raw, err := c.Call(ctx, map[string]any{"type": "get_available_thinking_levels"})
		if err != nil {
			return err
		}
		var data struct{ Levels []string }
		if err := json.Unmarshal(raw, &data); err != nil {
			return err
		}
		if !slices.Contains(data.Levels, s.thinking) {
			return errors.New("selected thinking level is no longer available")
		}
		if _, err := c.Call(ctx, map[string]any{"type": "set_thinking_level", "level": s.thinking}); err != nil {
			return err
		}
	}
	return nil
}

func prepareDraftSettings(t *tab, pending *resumeSubmission) tea.Cmd {
	pending.checking = true
	t.cycle.inflight++
	settings := t.draftSettings
	v := draftSettingsReady{owner: t, client: t.client, generation: t.cycle.generation, pending: pending}
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		v.err = settings.apply(ctx, v.client)
		return v
	}
}

func (m *Model) draftSettingsReady(v draftSettingsReady) tea.Cmd {
	t := m.byID(v.owner.id)
	if t != v.owner || t.client != v.client || t.cycle.generation != v.generation {
		return nil
	}
	t.cycle.inflight = max(0, t.cycle.inflight-1)
	if t.resume.submit != v.pending {
		return nil
	}
	t.draftSettings = draftSettings{}
	v.pending.checking = false
	if v.err != nil || t.dead || t.readOnly() || t.resume.failed {
		m.restoreResumeSubmission(t)
		reason := "session no longer writable"
		if v.err != nil {
			reason = v.err.Error()
		}
		t.status = fmt.Sprintf("Message not sent: %s. Check settings and send again.", reason)
		t.notify(t.status)
		// The first setting may have succeeded even if a later check failed.
		// Reconcile live state, but never retry the prompt automatically.
		if !t.dead && !t.readOnly() {
			return m.refresh(t)
		}
		return nil
	}
	return m.flushResumeSubmission(t)
}
