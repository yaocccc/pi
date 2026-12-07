package ui

import (
	"strings"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/render"
	frames "pi-goui/internal/core/render/frame"
)

type editorFooter struct {
	text    string
	model   hitRect
	visible bool
}

func (m *Model) editorContentHeight(t *tab) int { return max(1, t.editor.Area.Height()) }
func (m *Model) editorFrameHeight(t *tab) int {
	return m.editorContentHeight(t) + 4
}
func (m *Model) editorTop(t *tab) int { return m.height - m.editorFrameHeight(t) }
func (m *Model) compactKey(action, preferred string) string {
	keys := m.cfg.Keys.Keys(action)
	if len(keys) == 0 {
		return "—"
	}
	key := keys[0]
	for _, candidate := range keys {
		if candidate == preferred {
			key = candidate
			break
		}
	}
	switch key {
	case "enter":
		return "↵"
	case "shift+enter":
		return "⇧↵"
	case "escape":
		return "esc"
	}
	return strings.ReplaceAll(key, "ctrl+", "^")
}

// One layout supplies both the styled footer and its exact terminal hit regions.
func (m *Model) inputFooter(t *tab) editorFooter {
	width := max(0, m.mainWidth()-4)
	footer := editorFooter{visible: m.height >= 8 && len(t.dialogs) == 0 && width > 0}
	if width == 0 {
		return footer
	}
	help := m.compactKey("tui.input.submit", "") + " send  " + m.compactKey("tui.input.newLine", "ctrl+j") + " 换行"
	model := t.state.Model.ID
	if model == "" {
		model = t.state.Model.Name
	}
	if model == "" {
		model = "select model"
	}
	model = strings.Join(strings.Fields(render.Clean(model)), " ")
	thinking := strings.Join(strings.Fields(render.Clean(t.state.Thinking)), " ")
	if thinking == "" {
		thinking = "—"
	}
	budget := max(1, width-min(24, width/2)-1)
	// Context usage leads, then the branch and the model. A narrow footer drops
	// the branch first, then the usage, and truncates the model only as a last resort.
	usage := ""
	if label := render.ContextLabel(t.state); label != "" && budget-ansi.StringWidth(label)-3 >= 20 {
		usage = label + " · "
		budget -= ansi.StringWidth(usage)
	}
	branch := ""
	if git := m.gitInfo; git != nil && m.gitCwd == m.tabDirectory(t) && budget >= 20 {
		name := strings.Join(strings.Fields(render.Clean(git.Branch)), " ")
		label := ansi.Truncate(" "+name, min(24, budget/3), "…") + " · "
		need := min(20, ansi.StringWidth(model)+ansi.StringWidth(thinking)+2)
		if name != "" && budget-ansi.StringWidth(label) >= need {
			branch = label
			budget -= ansi.StringWidth(branch)
		}
	}
	var right string
	if budget >= 7 {
		thinking = ansi.Truncate(thinking, min(8, max(1, budget/3)), "…")
		if c := pickerControl(t); c.PickerSetting != nil {
			for _, o := range c.Options {
				if o.Value == c.Value {
					suffix := strings.Join(strings.Fields(render.Clean(o.Suffix)), " ")
					if suffix != "" && ansi.StringWidth(thinking)+ansi.StringWidth(suffix)+4 <= budget {
						thinking += " " + suffix
					}
					break
				}
			}
		}
		model = ansi.Truncate(model, max(1, budget-ansi.StringWidth(thinking)-2), "…")
		right = model + "(" + thinking + ")"
	} else {
		model = ansi.Truncate(model, budget, "…")
		thinking = ""
		right = model
	}
	x := width - ansi.StringWidth(usage+branch+right)
	help = ansi.Truncate(help, max(0, x-1), "…")
	padding := strings.Repeat(" ", max(0, x-ansi.StringWidth(help)))
	style := lipgloss.NewStyle().Foreground(lipgloss.Color(m.cfg.Theme.Text))
	footer.text = m.paint(help+padding+usage+branch, m.cfg.Theme.Muted) + style.Render(right)
	footer.model = hitRect{x: 2 + x + ansi.StringWidth(usage+branch), y: m.height - 2, width: ansi.StringWidth(right)}
	return footer
}
func (m *Model) editorFrame(t *tab) string {
	width := m.mainWidth()
	inside := max(1, width-4)
	// Keep a dedicated spacer above the footer, independent of editable rows.
	body := fitBox(render.StyleImageReferences(t.editor.View(), len(t.images)), inside, m.editorContentHeight(t)) + "\n\n" + m.inputFooter(t).text
	rows := frames.Box("input", strings.Split(body, "\n"), width, m.cfg.Theme)
	if offset, total, _ := t.editor.ScrollPosition(); total > m.editorContentHeight(t) && width >= 4 {
		height := m.editorContentHeight(t)
		thumb := max(1, height*height/total)
		start := offset * (height - thumb) / (total - height)
		for i := 0; i < height && i+1 < len(rows); i++ {
			if i >= start && i < start+thumb {
				// Keep the frame's per-row gradient and change only the glyph.
				edge := ansi.Cut(rows[i+1], width-1, width)
				rows[i+1] = ansi.Cut(rows[i+1], 0, width-1) + strings.Replace(edge, "│", "┃", 1)
			}
		}
	}
	return fitBox(strings.Join(rows, "\n"), width, m.editorFrameHeight(t))
}
