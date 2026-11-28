package ui

import (
	"slices"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/render"
)

const resetDashboard = "restore-defaults"

func (m *Model) pendingDashboardLayout() config.DashboardLayout {
	if c := m.preferenceSaves.queuedDashboard; c != nil {
		return c.dashboard.Normalized()
	}
	if c := m.preferenceSaves.active; c != nil && c.dashboard != nil {
		return c.dashboard.Normalized()
	}
	return m.cfg.Dashboard.Normalized()
}

func (m *Model) showDashboardSettings(t *tab) tea.Cmd {
	d := m.newDialog("dashboard-settings", "Dashboard settings", "")
	m.refreshDashboardSettings(d)
	t.dialogs = append(t.dialogs, d)
	return m.focus(t)
}

func (m *Model) refreshDashboardSettings(d *dialog) {
	selected := ""
	if d.selected >= 0 && d.selected < len(d.options) {
		selected = d.options[d.selected].Value
	}
	layout := m.pendingDashboardLayout()
	d.options = make([]option, 0, len(layout)+2)
	for _, w := range layout {
		state := "[on]  "
		if w.Hidden {
			state = "[off] "
		}
		d.options = append(d.options, option{Value: w.ID, Label: state + config.DashboardWidgetName(w.ID)})
	}
	d.options = append(d.options, option{Value: "welcome", Label: "Welcome message…", Detail: "Edit text"}, option{Value: resetDashboard, Label: "Restore defaults", Detail: "Widget layout"})
	for i, o := range d.options {
		if o.Value == selected {
			d.selected = i
			break
		}
	}
}

func (m *Model) editDashboardWelcome(t *tab) tea.Cmd {
	value := m.cfg.DashboardWelcome
	for _, change := range []*preferenceChange{m.preferenceSaves.active, &m.preferenceSaves.queued} {
		if change != nil && change.welcome != nil {
			value = change.welcome
		}
	}
	editor := m.newDialog("editor", "Dashboard welcome message", "")
	editor.welcomeEditor = true
	editor.editor.Area.Placeholder = "Leave blank to hide the welcome message"
	editor.editor.SetValue(render.DashboardWelcomeText(value))
	m.resizeDialog(editor)
	t.dialogs = append([]*dialog{editor}, t.dialogs...)
	return m.focus(t)
}

func (m *Model) saveWelcome(t *tab, d *dialog) tea.Cmd {
	text := d.editor.Value()
	value := render.DashboardWelcomeText(&text)
	t.dialogs = t.dialogs[1:]
	q := &m.preferenceSaves.queued
	q.welcome, q.tabID = &value, t.id
	return tea.Batch(m.savePendingPreferences(), m.focus(t))
}

func (m *Model) editDashboardLayout(t *tab, d *dialog, move int) tea.Cmd {
	if d.selected < 0 || d.selected >= len(d.options) {
		return nil
	}
	id := d.options[d.selected].Value
	if id == "welcome" {
		if move != 0 {
			return nil
		}
		return m.editDashboardWelcome(t)
	}
	layout := m.pendingDashboardLayout()
	if id == resetDashboard {
		if move != 0 {
			return nil
		}
		defaults := config.DashboardLayout(nil).Normalized()
		if slices.Equal(layout, defaults) {
			return nil
		}
		layout = defaults
	} else {
		i := slices.IndexFunc(layout, func(w config.DashboardWidget) bool { return w.ID == id })
		if i < 0 || i+move < 0 || i+move >= len(layout) {
			return nil
		}
		if move == 0 {
			layout[i].Hidden = !layout[i].Hidden
		} else {
			layout[i], layout[i+move] = layout[i+move], layout[i]
		}
	}
	m.preferenceSaves.queuedDashboard = &preferenceChange{dashboard: layout, tabID: t.id}
	for _, other := range m.tabs {
		for _, dlg := range other.dialogs {
			if dlg.kind == "dashboard-settings" {
				m.refreshDashboardSettings(dlg)
			}
		}
	}
	return m.savePendingPreferences()
}
