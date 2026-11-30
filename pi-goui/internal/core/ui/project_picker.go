package ui

import (
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/render"
)

func projectPickerOpen(t *tab) bool {
	return t != nil && len(t.dialogs) > 0 && t.dialogs[0].kind == "project-picker"
}

func (m *Model) openProjectPicker(t *tab) tea.Cmd {
	d := m.newDialog("project-picker", "", "")
	d.selected = m.selectedProject
	d.moreProject = -1
	t.dialogs = append(t.dialogs, d)
	return m.focus(t)
}

// Project dialogs share a pane, with X relative to the main pane for hit tests.
func (m *Model) projectDialogWidth(maxWidth int) (x, width int) {
	paneX, paneWidth := 0, m.mainWidth()
	if sidebar := m.sidebarWidth(); sidebar > 0 {
		paneX, paneWidth = m.sideX(), sidebar
	}
	width = min(maxWidth, max(1, paneWidth-2))
	return paneX + (paneWidth-width)/2, width
}

func (m *Model) projectDialogY(height int) int {
	if m.sidebarWidth() == 0 {
		return (m.height - height) / 2
	}
	return max(0, min(m.sidebarLayout().ProjectRow+1, m.height-1-height))
}

func (m *Model) projectMenuLayout(d *dialog) popupLayout {
	x, width := m.projectDialogWidth(32)
	available := m.height
	if m.sidebarWidth() > 0 {
		available = max(4, m.height-m.sidebarLayout().ProjectRow-2) // Fit below the selector.
	}
	count := min(len(m.projects), 8, max(0, (available-4)/2))
	height := min(available, 4+2*count)
	return popupLayout{x: x, y: m.projectDialogY(height), width: width, height: height, inner: max(0, width-4), count: count, start: min(max(0, d.selected-count+1), len(m.projects)-count)}
}

func (p popupLayout) projectAt(x, y int) int {
	row := y - p.y
	if x >= p.x && x < p.x+p.width && row >= 1 && row < 1+2*p.count {
		return p.start + (row-1)/2
	}
	return -1
}

func (p popupLayout) onProjectMore(x, y int) bool {
	end := p.x + 2 + p.inner - 1
	return p.projectAt(x, y) >= 0 && (y-p.y)%2 == 1 && x >= end-render.ProjectMoreWidth(p.inner, true) && x < end
}

func (m *Model) projectPickerRows(d *dialog, p popupLayout) []string {
	if p.width < 5 || p.height < 2 {
		return nil
	}
	theme := m.cfg.Theme
	hovered := -1
	moreHovered := false
	if h := m.sidebarHistory; h.pointerKnown {
		hovered = p.projectAt(h.pointerX, h.pointerY)
		moreHovered = p.onProjectMore(h.pointerX, h.pointerY)
	}
	if d.moreProject >= p.start && d.moreProject < p.start+p.count {
		hovered = d.moreProject
	}
	var body []string
	for i := p.start; i < p.start+p.count; i++ {
		project := m.projects[i]
		body = append(body, render.ProjectCard(project.Name, render.DisplayPath(project.Cwd), p.inner, i == m.selectedProject, i == d.selected, i == hovered, i == hovered && moreHovered, theme)...)
	}
	action := render.SidebarHoverText("  + Add Project…", theme)
	if d.selected == len(m.projects) {
		action = "\x1b[1m" + action + "\x1b[22m"
	}
	body = append(body, m.paint(strings.Repeat("─", p.inner), theme.Border), action)
	rows := m.projectFrame(body, p)
	m.paintProjectMore(d, p, rows)
	return rows
}

func projectDialogOpen(t *tab) bool {
	return t != nil && len(t.dialogs) > 0 && (t.dialogs[0].project != nil || projectPickerOpen(t))
}

func (m *Model) overlayProjectDialog(d *dialog, view string) string {
	var p popupLayout
	var popup []string
	if d.project != nil {
		p = m.popupGeometry(d)
		popup = m.popupRows(d, p)
	} else {
		p = m.projectMenuLayout(d)
		popup = m.projectPickerRows(d, p)
	}
	if len(popup) == 0 {
		return view
	}
	rows := strings.Split(view, "\n")
	x := p.x + m.mainScreenX()
	for i, line := range popup {
		y := p.y + i
		if y >= len(rows) {
			break
		}
		rows[y] = popupBackdropSlice(rows[y], 0, x) + line + popupBackdropSlice(rows[y], x+p.width, m.width)
	}
	return strings.Join(rows, "\n")
}

func (m *Model) closeProjectPicker(t *tab) tea.Cmd { t.dialogs = t.dialogs[1:]; return m.focus(t) }
func (m *Model) chooseProject(t *tab, index int) tea.Cmd {
	if index == len(m.projects) {
		t.dialogs = t.dialogs[1:]
		return m.openProject(t, false)
	}
	projects, err := config.UseProject(index, m.projects[index])
	if err != nil {
		t.status = "Cannot save project selection: " + err.Error()
		return m.closeProjectPicker(t)
	}
	m.projects = projects
	return m.activateProject(t, index)
}
func (m *Model) activateProject(t *tab, index int) tea.Cmd {
	m.selectedProject = index
	if m.sidebarHistory.cwd != m.recentDirectory() {
		m.restoreSidebarHistory() // Display the cached list immediately, but refresh it even if visited recently.
		m.sidebarHistory.checked = time.Time{}
	}
	return tea.Batch(m.closeProjectPicker(t), m.requestSidebarHistory(time.Now()))
}
func (m *Model) clickProjectPicker(t *tab, x, y int) tea.Cmd {
	d := t.dialogs[0]
	p := m.projectMenuLayout(d)
	if d.moreProject >= 0 {
		if action := p.moreActionAt(d.moreProject, x, y); action >= 0 {
			return m.chooseProjectAction(t, d, action)
		}
		d.moreProject = -1
		return nil
	}
	row := y - p.y
	index := p.projectAt(x, y)
	switch {
	case x < p.x || x >= p.x+p.width || row < 0 || row >= p.height:
		return m.closeProjectPicker(t)
	case index >= 0:
		h := m.sidebarHistory
		visible := h.pointerKnown && p.projectAt(h.pointerX, h.pointerY) == index
		if visible && p.onProjectMore(x, y) {
			d.moreProject, d.moreAction = index, 0
			return nil
		}
		return m.chooseProject(t, index)
	case row == 2+2*p.count:
		return m.chooseProject(t, len(m.projects))
	}
	return nil
}
func (m *Model) deleteProject(t *tab, index int) tea.Cmd {
	projects, err := config.DeleteProject(index, m.projects)
	if err != nil {
		t.status = "Cannot delete project: " + err.Error()
		if latest, loadErr := config.LoadProjects(); loadErr == nil {
			m.projects = latest
			return m.activateProject(t, config.PreferredProject(latest, m.opts.Cwd))
		}
		return m.closeProjectPicker(t)
	}
	next := m.selectedProject
	if index == next {
		next = config.PreferredProject(projects, m.opts.Cwd)
	} else if index < next {
		next--
	}
	m.projects = projects
	return m.activateProject(t, next)
}

func (m *Model) projectPickerKey(t *tab, d *dialog, chord string) tea.Cmd {
	match := func(a string) bool { return m.cfg.Keys.Match(a, chord) }
	if d.moreProject >= 0 {
		if _, _, width := m.projectMenuLayout(d).moreRect(d.moreProject); width == 0 {
			d.moreProject = -1
			return nil
		}
		switch {
		case match("tui.select.cancel") || chord == "left":
			d.moreProject = -1
		case match("tui.select.up"):
			d.moreAction = (d.moreAction + len(projectActions) - 1) % len(projectActions)
		case match("tui.select.down"):
			d.moreAction = (d.moreAction + 1) % len(projectActions)
		case match("tui.select.confirm"):
			return m.chooseProjectAction(t, d, d.moreAction)
		}
		return nil
	}
	switch {
	case chord == "right" && d.selected < len(m.projects):
		if _, _, width := m.projectMenuLayout(d).moreRect(d.selected); width > 0 {
			d.moreProject, d.moreAction = d.selected, 0
		}
	case match("tui.select.cancel"):
		return m.closeProjectPicker(t)
	case match("tui.select.confirm"):
		return m.chooseProject(t, d.selected)
	case match("tui.select.up"):
		d.selected = max(0, d.selected-1)
	case match("tui.select.down"):
		d.selected = min(len(m.projects), d.selected+1)
	case match("tui.select.pageUp"):
		d.selected = max(0, d.selected-max(1, m.projectMenuLayout(d).count))
	case match("tui.select.pageDown"):
		d.selected = min(len(m.projects), d.selected+max(1, m.projectMenuLayout(d).count))
	}
	return nil
}
