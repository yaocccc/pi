package ui

import (
	"strings"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/input"
	"pi-goui/internal/core/render"
)

// The dialog's regular editor always owns focus and receives normal key/paste events.
type projectForm struct {
	inactive   input.Editor
	pathActive bool
}

func (m *Model) projectTriggerAt(x, y int, layout render.SidebarLayout) bool {
	if y >= m.height-1 || !m.sideContainsX(x, 2) {
		return false
	}
	if y == layout.ProjectRow {
		return true
	}
	return y == layout.ProjectRow+1 && m.selectedProject >= 0 && m.selectedProject < len(m.projects) &&
		m.projects[m.selectedProject].Cwd != ""
}
func (m *Model) openProject(t *tab) tea.Cmd {
	d := m.newDialog("input", "Add Project", "")
	d.editor.Area.Placeholder = ""
	path := input.New()
	path.Area.SetStyles(m.editorStyles())
	path.Area.Placeholder = ""
	path.SetValue(render.DisplayPath(m.opts.Cwd))
	path.Area.Blur()
	d.project = &projectForm{inactive: path}
	m.resizeDialog(d)
	t.dialogs = append(t.dialogs, d)
	return m.focus(t)
}
func (d *dialog) focusProjectField(path bool) tea.Cmd {
	f := d.project
	if f.pathActive != path {
		d.editor.Area.Blur()
		d.editor, f.inactive = f.inactive, d.editor
		f.pathActive = path
	}
	return d.editor.Area.Focus()
}
func (d *dialog) projectEditor(path bool) *input.Editor {
	if path == d.project.pathActive {
		return &d.editor
	}
	return &d.project.inactive
}
func boolInset(v bool) int {
	if v {
		return 1
	}
	return 0
}
func (p popupLayout) projectFieldRow(path bool) int {
	return 2 + 2*boolInset(path)
}

func (p popupLayout) projectContentWidth() int {
	return max(1, p.inner-4) // Two cells of padding on each side.
}

const projectAdd = "+ Add"
const projectClose = "Close"

func (m *Model) projectRows(d *dialog, p popupLayout) []string {
	padded := func(line string) string { return "  " + fitLine(line, p.projectContentWidth()) }
	var body []string
	for i, label := range []string{"Name", "Path"} {
		path := i == 1
		color := m.cfg.Theme.Muted
		if path == d.project.pathActive {
			color = m.cfg.Theme.Text
		}
		a := d.projectEditor(path).Area
		width := p.projectContentWidth()
		a.SetWidth(width)
		a.SetHeight(1)
		body = append(body, padded(m.paint(label, color)))
		field := ansi.Strip(fitBox(a.View(), width, 1))
		body = append(body, "  \x1b[4m"+m.paint(field, color)+"\x1b[24m")
	}
	hint := d.message
	if hint == "" {
		hint = "Tab: next · Esc: close"
	}
	body = append(body, m.paint(strings.Repeat("─", p.inner), m.cfg.Theme.Border), padded(m.paint(render.Clean(hint), m.cfg.Theme.Muted)), padded(render.SidebarHoverText(projectAdd+"  "+projectClose, m.cfg.Theme)))
	if !p.framed {
		return strings.Split(fitBox(strings.Join(body, "\n"), p.width, p.height), "\n")
	}
	return m.projectFrame(body, p)
}
func (p popupLayout) projectActionAt(x, y int) string {
	if y < p.y || y >= p.y+p.height || y-p.y+boolInset(!p.framed) != 7 {
		return ""
	}
	x -= p.x + 2*boolInset(p.framed) + 2
	if x < 0 || x >= p.projectContentWidth() {
		return ""
	}
	switch {
	case x < len(projectAdd):
		return projectAdd
	case x >= len(projectAdd)+2 && x < len(projectAdd)+2+len(projectClose):
		return projectClose
	}
	return ""
}

func (m *Model) clickProject(t *tab, d *dialog, x, y int) tea.Cmd {
	p := m.popupGeometry(d)
	switch p.projectActionAt(x, y) {
	case projectAdd:
		return m.finishProject(t, d)
	case projectClose:
		t.dialogs = t.dialogs[1:]
		return m.focus(t)
	}
	if x < p.x || x >= p.x+p.width || y < p.y || y >= p.y+p.height {
		return nil
	}
	x -= p.x + 2*boolInset(p.framed)
	y = y - p.y + boolInset(!p.framed)
	if x < 0 || x >= p.inner {
		return nil
	}
	switch {
	case y >= 1 && y <= p.projectFieldRow(false):
		return d.focusProjectField(false)
	case y > p.projectFieldRow(false) && y <= p.projectFieldRow(true):
		return d.focusProjectField(true)
	}
	return nil
}
func (m *Model) finishProject(t *tab, d *dialog) tea.Cmd {
	name := strings.TrimSpace(d.projectEditor(false).Value())
	if name == "" || strings.ContainsAny(name, "\r\n") {
		d.message = "Name required (one line)."
		return d.focusProjectField(false)
	}
	cwd, err := resolveCwd(d.projectEditor(true).Value(), m.opts.Cwd)
	if err != nil {
		d.message = "Root directory: " + err.Error()
		return d.focusProjectField(true)
	}
	projects, err := config.AddProject(config.Project{Name: name, Cwd: cwd})
	if err != nil {
		d.message = "Cannot save project: " + err.Error()
		return nil
	}
	m.projects = projects
	return m.activateProject(t, len(projects)-1)
}
