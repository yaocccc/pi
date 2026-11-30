package ui

import (
	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/render"
)

var projectActions = [...]string{"置顶", "重命名", "删除"}

// Place the actions immediately below the ellipsis inside the picker. The
// pointer crosses no empty gap, even on the last visible project row.
func (p popupLayout) moreRect(index int) (x, y, width int) {
	if index < p.start || index >= p.start+p.count || render.ProjectMoreWidth(p.inner, true) == 0 {
		return 0, 0, 0
	}
	width = min(11, p.inner)
	return p.x + 2 + p.inner - width, p.y + 2 + 2*(index-p.start), width
}
func (p popupLayout) moreActionAt(index, x, y int) int {
	left, top, width := p.moreRect(index)
	if x < left || x >= left+width || y < top || y >= top+len(projectActions) {
		return -1
	}
	return y - top
}
func (m *Model) trackProjectMore(d *dialog, x, y int) {
	p := m.projectMenuLayout(d)
	if action := p.moreActionAt(d.moreProject, x, y); action >= 0 {
		d.moreAction = action
	}
}
func (m *Model) paintProjectMore(d *dialog, p popupLayout, rows []string) {
	x, y, width := p.moreRect(d.moreProject)
	if width == 0 {
		return
	}
	x -= p.x
	for i, label := range projectActions {
		if i == 0 && m.projects[d.moreProject].Pinned {
			label = "取消置顶"
		}
		row := y - p.y + i
		if row >= len(rows) {
			break
		}
		color := m.cfg.Theme.Text
		if i == d.moreAction {
			color = m.cfg.Theme.Accent
		}
		line := m.paint("│"+fitLine(" "+label, width-1), color)
		rows[row] = popupBackdropSlice(rows[row], 0, x) + line + popupBackdropSlice(rows[row], x+width, p.width)
	}
}
func (m *Model) chooseProjectAction(t *tab, picker *dialog, action int) tea.Cmd {
	i := picker.moreProject
	picker.moreProject = -1
	if i < 0 || i >= len(m.projects) {
		return nil
	}
	if action == 0 {
		projects, next, err := config.ToggleProjectPin(i, m.projects)
		if err != nil {
			t.status = "Cannot update project: " + err.Error()
			return nil
		}
		switch {
		case m.selectedProject == i:
			m.selectedProject = next
		case next <= m.selectedProject && m.selectedProject < i:
			m.selectedProject++
		case i < m.selectedProject && m.selectedProject <= next:
			m.selectedProject--
		}
		m.projects = projects
		picker.selected = next
		return nil
	}
	if action == 1 {
		d := m.newDialog("input", "重命名项目", "")
		d.editor.Area.Placeholder = ""
		d.editor.SetValue(m.projects[i].Name)
		d.project = &projectForm{renameSnapshot: append([]config.Project(nil), m.projects...), renameIndex: i}
		m.resizeDialog(d)
		t.dialogs = append([]*dialog{d}, t.dialogs...)
		return m.focus(t)
	}
	d := m.newDialog("project-delete", "删除项目？", "仅从列表中移除 "+m.projects[i].Name+"，不会删除目录或会话。")
	d.options = []option{{Label: "删除", Value: "yes", Data: i}, {Label: "取消", Value: "no"}}
	d.selected = 1
	t.dialogs = append([]*dialog{d}, t.dialogs...)
	return m.focus(t)
}
