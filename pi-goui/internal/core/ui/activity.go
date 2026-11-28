package ui

import (
	"context"
	"errors"
	"reflect"
	"sync"
	"time"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/session"
)

// The feed belongs to the frontend, not a tab or project. Only the event loop
// publishes snapshots; the scanner uses an immutable cache and no backend.
type activityFeed struct {
	ctx                     context.Context
	cancel                  context.CancelFunc
	reader                  sync.Mutex
	cache                   session.ActivityCache
	window                  *session.ActivityWindow
	checked, observed       time.Time
	root                    string
	pending, failed, cached bool
}
type activityMsg struct {
	root   string
	window session.ActivityWindow
	cache  session.ActivityCache
	err    error
}

func (m *Model) requestActivity(now time.Time) tea.Cmd {
	t := m.current()
	a := &m.activity
	if m.opts.NoSession || t == nil || !m.showStartupInfo(t) {
		return nil
	}
	root := m.cfg.AgentDir
	if a.root != root {
		if a.pending {
			return nil
		}
		a.root = root
		a.cache = session.ActivityCache{}
		a.window = nil
		a.cached = false
		a.checked = time.Time{}
	}
	a.observed = now
	if window := activityWindowAt(a.window, now); window != a.window {
		a.window, a.cached = window, true
		m.refreshDashboard()
	}
	if a.pending || (sameActivityDate(a.checked, now) && !now.Before(a.checked) && now.Sub(a.checked) < time.Minute) {
		return nil
	}
	a.pending, a.failed, a.checked = true, false, now
	if a.window == nil || a.window.Stats == nil {
		m.refreshDashboard()
	}
	cache, previous := a.cache, a.window
	if m.extensions != nil {
		cache.ToolActivity = m.extensions.ToolActivity
	}
	path := activityDiskPath(root)
	return func() tea.Msg {
		a.reader.Lock()
		defer a.reader.Unlock()
		if path == "" {
			return activityMsg{root: root, err: errors.New("history ledger location unavailable")}
		}
		window, next, err := cache.RefreshDashboard(a.ctx, root, path+".ledger", now, previous, func(w session.ActivityWindow) error {
			if err := a.ctx.Err(); err != nil {
				return err
			}
			// Under the ledger lock, compare with the on-disk snapshot, not a
			// stale tab's first paint. Never publish a stale time window.
			stored := loadActivityWindow(path, time.Now())
			if stored != nil {
				sameDay := sameActivityDate(stored.AsOf, w.AsOf)
				if sameDay && sameActivityData(stored, &w) || !sameDay && stored.AsOf.After(w.AsOf) {
					return nil
				}
				if sameDay && stored.AsOf.After(w.AsOf) {
					w.AsOf = stored.AsOf // Older scan finished later; its ledger union is newer.
				}
			}
			return saveActivityWindow(path, w)
		})
		return activityMsg{root, window, next, err}
	}
}

func (m *Model) receiveActivity(v activityMsg) {
	a := &m.activity
	a.pending = false
	if v.root != m.cfg.AgentDir {
		return
	}
	if v.err != nil {
		a.failed = true
		a.cached = a.window != nil
		m.refreshDashboard()
		return
	}
	window := activityWindowAt(&v.window, a.observed)
	changed := a.cached || !sameActivityData(a.window, window)
	a.cached = window != &v.window
	a.cache, a.window = v.cache, window
	if changed {
		m.refreshDashboard()
	}
}

func sameActivityDate(a, b time.Time) bool {
	return !a.IsZero() && !b.IsZero() && a.Location().String() == b.Location().String() &&
		a.Year() == b.Year() && a.YearDay() == b.YearDay()
}

func sameActivityData(a, b *session.ActivityWindow) bool {
	return a != nil && b != nil && a.Start.Equal(b.Start) && a.TodayIndex == b.TodayIndex &&
		a.Counts == b.Counts && reflect.DeepEqual(a.Stats, b.Stats)
}

// Keep old heatmap dates as-is: unknown days must not appear as zero-count days.
// Replace, rather than mutate, a snapshot captured by an in-flight command.
func activityWindowAt(w *session.ActivityWindow, now time.Time) *session.ActivityWindow {
	if w == nil || w.Stats == nil || (!now.Before(w.AsOf) && sameActivityDate(w.AsOf, now)) {
		return w
	}
	stale := *w
	stale.Stats = nil
	return &stale
}

func (a *activityFeed) close() { a.cancel(); a.reader.Lock(); a.reader.Unlock() }
