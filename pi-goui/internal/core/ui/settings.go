package ui

import (
	"errors"
	"sync"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/config"
)

type preferenceChange struct {
	themeName string
	palette   *config.Theme
	sidebar   *string
	resume    *bool
	dashboard config.DashboardLayout
	welcome   *string
	tabID     int
}

// Only the UI goroutine touches the queue. The command reads a frozen change
// and the agent path, never the model. There is at most one outstanding write.
type preferenceSaveState struct {
	active          *preferenceChange
	queued          preferenceChange
	queuedDashboard *preferenceChange
	write           func() error // shared by the in-flight command and graceful shutdown
}

type preferenceSavedMsg struct {
	change *preferenceChange
	err    error
}

func (m *Model) desiredPreferences() (string, bool) {
	side, resume := m.cfg.SidebarPosition, m.cfg.ResumeLastSession
	for _, change := range []*preferenceChange{m.preferenceSaves.active, &m.preferenceSaves.queued} {
		if change == nil {
			continue
		}
		if change.sidebar != nil {
			side = *change.sidebar
		}
		if change.resume != nil {
			resume = *change.resume
		}
	}
	if side == "" {
		side = "right"
	}
	return side, resume
}

func (m *Model) settingsOptions() []option {
	side, resume := m.desiredPreferences()
	startup := "New session"
	if resume {
		startup = "Resume latest in current directory"
	}
	return []option{
		{Label: "Theme", Detail: m.cfg.ThemeName, Value: "theme"},
		{Label: "Sidebar position", Detail: side, Value: "sidebar"},
		{Label: "On startup", Detail: startup, Value: "startup"},
		{Label: "Dashboard", Detail: "Widgets and welcome message", Value: "dashboard"},
	}
}

func (m *Model) showSettings(t *tab, selected int) tea.Cmd {
	d := m.newDialog("setting", "Frontend settings", "Enter: change and save · Esc: close")
	d.options = m.settingsOptions()
	d.selected = selected
	t.dialogs = append(t.dialogs, d)
	return m.focus(t)
}

func (m *Model) changeSetting(t *tab, value string) tea.Cmd {
	switch value {
	case "theme":
		return m.chooseTheme(t, "")
	case "dashboard":
		return m.showDashboardSettings(t)
	}
	side, resume := m.desiredPreferences()
	q := &m.preferenceSaves.queued
	selected := 0
	switch value {
	case "sidebar":
		selected = 1
		if side == "left" {
			side = "right"
		} else {
			side = "left"
		}
		q.sidebar = &side
	case "startup":
		selected = 2
		resume = !resume
		q.resume = &resume
	}
	q.tabID = t.id
	return tea.Batch(m.savePendingPreferences(), m.showSettings(t, selected))
}

func (m *Model) savePendingPreferences() tea.Cmd {
	s := &m.preferenceSaves
	if s.active != nil {
		return nil
	}
	change, ok := s.takeQueued()
	if !ok {
		return nil
	}
	dir := m.cfg.AgentDir
	s.active = &change
	write := sync.OnceValue(func() error { return change.save(dir) })
	s.write = write
	return func() tea.Msg { return preferenceSavedMsg{&change, write()} }
}

// Each completion acknowledges exactly one atomic file update.
func (s *preferenceSaveState) takeQueued() (preferenceChange, bool) {
	if c := s.queued; c.sidebar != nil || c.resume != nil || c.themeName != "" || c.welcome != nil {
		s.queued = preferenceChange{}
		return c, true
	}
	if c := s.queuedDashboard; c != nil {
		s.queuedDashboard = nil
		return *c, true
	}
	return preferenceChange{}, false
}

func (c preferenceChange) save(dir string) error {
	if c.dashboard != nil {
		return config.SaveDashboardLayout(dir, c.dashboard)
	}
	return config.SaveFrontendPreferences(dir, c.sidebar, c.resume, c.themeName, c.welcome)
}

// After the event loop exits there may be no result message to dispatch
// the final queued write. Join (or run) the active command before flushing it.
func (s *preferenceSaveState) close(dir string) error {
	if s.write == nil {
		return nil
	}
	err := s.write()
	for change, ok := s.takeQueued(); ok; change, ok = s.takeQueued() {
		err = errors.Join(err, change.save(dir))
	}
	*s = preferenceSaveState{}
	return err
}

func (m *Model) finishPreferenceSave(v preferenceSavedMsg) tea.Cmd {
	if v.change == nil || v.change != m.preferenceSaves.active {
		return nil
	}
	m.preferenceSaves.active, m.preferenceSaves.write = nil, nil
	if v.err == nil {
		if v.change.welcome != nil {
			m.cfg.DashboardWelcome = v.change.welcome
			m.refreshDashboard()
		}
		if v.change.dashboard != nil {
			m.cfg.Dashboard = v.change.dashboard
			m.refreshDashboard()
		}
		if v.change.palette != nil {
			m.finishTheme(v.change.themeName, *v.change.palette, v.change.tabID)
		}
		if v.change.sidebar != nil {
			m.cfg.SidebarPosition = *v.change.sidebar
		}
		if v.change.resume != nil {
			m.cfg.ResumeLastSession = *v.change.resume
		}
	} else if t := m.byID(v.change.tabID); t != nil {
		t.notify("Settings: " + v.err.Error())
	}
	for _, t := range m.tabs {
		for _, d := range t.dialogs {
			switch d.kind {
			case "setting":
				d.options = m.settingsOptions()
			case "dashboard-settings":
				m.refreshDashboardSettings(d)
			}
		}
	}
	return m.savePendingPreferences()
}
