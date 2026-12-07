package ui

import (
	"os"
	"path/filepath"

	tea "charm.land/bubbletea/v2"
)

func (m *Model) resumeTarget(file string) (string, bool) {
	t := m.current()
	if t == nil {
		return "", false
	}
	if m.opts.NoSession {
		t.notify("Resume is unavailable in --no-session mode")
		return "", false
	}
	if !filepath.IsAbs(file) {
		file = filepath.Join(m.tabDirectory(t), file)
	}
	// Canonicalize only the directory, for de-duplication. Resolving the
	// selected entry itself would let every later Lstat and identity check
	// validate a link's target instead of rejecting the link.
	file = filepath.Join(sessionPath(filepath.Dir(file)), filepath.Base(file))
	if m.reservedSession(file) {
		t.status = "Session operation in progress."
		return "", false
	}
	stat, err := os.Lstat(file)
	if err == nil && stat.Mode()&os.ModeSymlink != 0 {
		t.notify("Cannot resume: session file is a symbolic link")
		return "", false
	}
	if err != nil || !stat.Mode().IsRegular() {
		t.notify("Cannot resume: session file is unavailable")
		return "", false
	}
	return file, true
}

// openRecent reuses only an empty tab and otherwise preserves current work.
func (m *Model) openRecent(file string) tea.Cmd {
	return m.openRecentIn(file, m.tabDirectory(m.current()))
}

func (m *Model) openRecentIn(file, cwd string) tea.Cmd {
	file, ok := m.resumeTarget(file)
	if !ok {
		return nil
	}
	for i, other := range m.tabs {
		if !other.dead && sessionPath(other.state.File) == file {
			return m.activate(i)
		}
	}
	t := m.current()
	// A saved tab still loading its history is not known to be empty.
	empty := t.terminal == nil && !t.explicitNew && !t.materialized && t.draftSettings.empty() && (t.newSession || t.state.ID != "") && !t.refreshing && t.cycle.phase != cycleStarting && t.cycle.phase != cycleClosing && t.cycle.intent == nil && !t.resume.pending &&
		len(t.state.Items) == 0 && t.state.MessageCount == 0 && len(t.history) == 0 &&
		t.editor.Value() == "" && len(t.images) == 0 && t.imagePending == 0 && t.resume.submit == nil && m.clipboardTarget != t &&
		len(t.state.Steering) == 0 && len(t.state.FollowUp) == 0 &&
		!t.state.Busy && !t.state.Compacting && !t.sending && !t.awaitingStart && !t.interruptRequested &&
		t.mutation == nil && !m.reservedSession(t.state.File) && len(t.dialogs) == 0
	if empty {
		return m.replaceSessionCwd(t, file, cwd)
	}
	next := m.addTabIn(file, cwd)
	return tea.Batch(m.start(next), m.focus(next))
}

func (m *Model) resume(file string) tea.Cmd {
	return m.openRecent(file)
}
func (m *Model) finishResume(t *tab, file string) tea.Cmd {
	if file == "no" || t != m.current() {
		return nil
	}
	return m.resume(file)
}
func (m *Model) replaceSession(old *tab, file string) tea.Cmd {
	return m.replaceSessionCwd(old, file, m.tabDirectory(old))
}

func (m *Model) replaceSessionCwd(old *tab, file, cwd string) tea.Cmd {
	if old == nil || old != m.current() {
		return nil
	}
	if old.mutation != nil || m.reservedSession(file) {
		old.status = "Session operation in progress."
		return nil
	}
	index := m.active
	replacement := m.addTabIn(file, cwd)
	// addTab centralizes initialization/focus; remove its temporary appended slot
	// before returning to Bubble Tea, so the visible tab count never changes.
	m.tabs = m.tabs[:len(m.tabs)-1]
	m.tabs[index] = replacement
	m.active = index
	focus := m.activate(index)
	client := old.client
	if m.clipboardTarget == old {
		m.clipboardTarget = nil
	}
	pool := m.pool
	closeOld := func() tea.Msg {
		if client != nil {
			_ = pool.closeClient(client)
		}
		return nil
	}
	// A fresh internal ID isolates old snapshots/events and late start completions.
	// The pool owns both clients, including failures or shutdown during startup.
	return tea.Batch(m.start(replacement), focus, closeOld)
}
