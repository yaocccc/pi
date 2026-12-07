package ui

import (
	"path/filepath"
	"strings"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/input"
	"pi-goui/internal/core/render"
)

// The dialog's regular editor always owns focus and receives normal key/paste events.
type projectForm struct {
	inactive       input.Editor
	pathActive     bool
	startup        bool
	renameSnapshot []config.Project
	renameIndex    int
}

func (m *Model) projectTriggerAt(x, y int, layout render.SidebarLayout) bool {
	if y >= m.height || !m.sideContentContainsX(x) {
		return false
	}
	if y == layout.ProjectRow {
		return true
	}
	return y == layout.ProjectRow+1 && m.selectedProject >= 0 && m.selectedProject < len(m.projects) &&
		m.projects[m.selectedProject].Cwd != ""
}
func (m *Model) openProject(t *tab, startup bool) tea.Cmd {
	d := m.newDialog("input", "Add Project", "")
	d.editor.Area.Placeholder = ""
	if startup {
		base := filepath.Base(m.opts.Cwd)
		if base != "." && base != string(filepath.Separator) {
			d.editor.SetValue(base)
		}
	}
	path := input.New()
	path.Area.SetStyles(m.editorStyles())
	path.Area.Placeholder = ""
	path.SetValue(render.DisplayPath(m.opts.Cwd))
	path.Area.Blur()
	d.project = &projectForm{inactive: path, startup: startup}
	m.resizeDialog(d)
	t.dialogs = append(t.dialogs, d)
	return m.focus(t)
}
func (d *dialog) focusProjectField(path bool) tea.Cmd {
	f := d.project
	if path && (f.startup || f.renameSnapshot != nil) {
		return nil
	}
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
	return len(p.message) + 2 + 2*boolInset(path)
}

func (p popupLayout) projectContentWidth() int {
	return max(1, p.inner-4) // Two cells of padding on each side.
}

const projectAdd = "+ Add"
const projectClose = "Close"

func (p popupLayout) projectLabels() (string, string) {
	if p.renameProject {
		return "保存", "取消"
	}
	if p.startupProject {
		return "Create project", ""
	}
	return projectAdd, projectClose
}

func (m *Model) projectRows(d *dialog, p popupLayout) []string {
	padded := func(line string) string { return "  " + fitLine(line, p.projectContentWidth()) }
	var body []string
	for i, line := range p.message {
		color := m.cfg.Theme.Muted
		if i == 0 {
			color = m.cfg.Theme.Accent
		}
		body = append(body, padded(m.paint(line, color)))
	}
	for i, label := range []string{"Name", "Path"} {
		path := i == 1
		if path && p.renameProject {
			break
		}
		color := m.cfg.Theme.Muted
		if path == d.project.pathActive {
			color = m.cfg.Theme.Text
		}
		body = append(body, padded(m.paint(label, color)))
		if path && p.startupProject {
			body = append(body, padded(m.paint(render.DisplayPath(m.opts.Cwd), m.cfg.Theme.Muted)))
			continue
		}
		a := d.projectEditor(path).Area
		width := p.projectContentWidth()
		a.SetWidth(width)
		a.SetHeight(1)
		field := ansi.Strip(fitBox(a.View(), width, 1))
		body = append(body, "  \x1b[4m"+m.paint(field, color)+"\x1b[24m")
	}
	hint := d.message
	if hint == "" {
		hint = "Tab: next · Esc: close"
		if ansi.StringWidth(hint) > p.projectContentWidth() {
			hint = "Tab next · Esc close"
		}
		if p.renameProject {
			hint = "Enter: 保存 · Esc: 取消"
		}
		if p.startupProject {
			hint = "Enter / Esc: create project"
		}
	}
	add, close := p.projectLabels()
	body = append(body, m.paint(strings.Repeat("─", p.inner), m.cfg.Theme.Border), padded(m.paint(render.Clean(hint), m.cfg.Theme.Muted)), padded(render.SidebarHoverText(strings.TrimSpace(add+"  "+close), m.cfg.Theme)))
	if !p.framed {
		return strings.Split(fitBox(strings.Join(body, "\n"), p.width, p.height), "\n")
	}
	return m.projectFrame(body, p)
}
func (p popupLayout) projectActionAt(x, y int) string {
	if y < p.y || y >= p.y+p.height || y-p.y+boolInset(!p.framed) != len(p.message)+7-2*boolInset(p.renameProject) {
		return ""
	}
	x -= p.x + 2*boolInset(p.framed) + 2
	if x < 0 || x >= p.projectContentWidth() {
		return ""
	}
	add, close := p.projectLabels()
	switch {
	case x < ansi.StringWidth(add):
		return projectAdd
	case x >= ansi.StringWidth(add)+2 && x < ansi.StringWidth(add)+2+ansi.StringWidth(close):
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
	case y > len(p.message) && y <= p.projectFieldRow(false):
		return d.focusProjectField(false)
	case y > p.projectFieldRow(false) && y <= p.projectFieldRow(true):
		return d.focusProjectField(true)
	}
	return nil
}
func (m *Model) finishProject(t *tab, d *dialog) tea.Cmd {
	rawName := d.projectEditor(false).Value()
	name := strings.TrimSpace(rawName)
	if name == "" || strings.ContainsAny(rawName, "\r\n") {
		d.message = "Name required (one line)."
		return d.focusProjectField(false)
	}
	if d.project.renameSnapshot != nil {
		projects, err := config.RenameProject(d.project.renameIndex, d.project.renameSnapshot, name)
		if err != nil {
			d.message = "Cannot rename: " + err.Error()
			return d.focusProjectField(false)
		}
		m.projects = projects
		t.dialogs = t.dialogs[1:]
		return m.focus(t)
	}
	path := m.opts.Cwd
	if !d.project.startup {
		path = d.projectEditor(true).Value()
	}
	cwd, err := resolveCwd(path, m.opts.Cwd)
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
