package render

import (
	"fmt"
	"strings"

	"charm.land/lipgloss/v2"
	"pi-goui/internal/core/config"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

// SidebarSessionRows is the number of terminal rows occupied by a session card.
const SidebarSessionRows = 2

// SidebarSessionCapacity reports how many complete cards fit in the sidebar.
func SidebarSessionCapacity(height int, contexts ...SidebarContext) int {
	var context SidebarContext
	if len(contexts) > 0 {
		context = contexts[0]
	}
	context.OpenCount = 10 // Measure the viewport without limiting it to existing tabs.
	return SidebarGeometry(height, context).OpenCount
}

const (
	workbenchText  = "200;200;204"
	workbenchMuted = "153;158;163"
)

func workbenchAccent(theme config.Theme) string {
	r, g, b, _ := lipgloss.Color(theme.Accent).RGBA()
	return fmt.Sprintf("%d;%d;%d", r>>8, g>>8, b>>8)
}

// workbenchStyle resets only the attributes it changes; never paint a background.
func workbenchStyle(text, color string, bold bool) string {
	if text == "" {
		return ""
	}
	start, end := "", ""
	if bold {
		start, end = "\x1b[1m", "\x1b[22m"
	}
	return start + "\x1b[38;2;" + color + "m" + text + "\x1b[39m" + end
}

// Selected and hovered cards share one two-line treatment in both sidebar lists.
func cardHighlight(line string, width int, selected, hovered bool) string {
	var bg string
	switch {
	case selected:
		bg = "82;85;88"
	case hovered:
		bg = "57;64;66"
	default:
		return line
	}
	return "\x1b[48;2;" + bg + "m" + line + strings.Repeat(" ", max(0, width-ansi.StringWidth(line))) + "\x1b[49m"
}

func cardGutter(width int, selected bool) (indent, marker string) {
	indent = strings.Repeat(" ", min(2, max(0, width)))
	if selected && indent != "" {
		return indent, "›" + indent[1:]
	}
	return indent, indent
}

const projectMoreLabel = "⋯"

func ProjectMoreWidth(width int, hovered bool) int {
	// Leave room for the menu gutter and its widest action (取消置顶).
	if labelWidth := ansi.StringWidth(projectMoreLabel); hovered && width >= 10 {
		return labelWidth
	}
	return 0
}

// ProjectCard renders the picker entry with the same highlights as session cards.
func ProjectCard(name, path string, width int, active, focused, hovered, moreHovered bool, theme config.Theme) []string {
	nameWidth := max(0, width-2)
	moreWidth := ProjectMoreWidth(width, hovered)
	if moreWidth > 0 {
		nameWidth -= moreWidth + 2
	}
	name = fit(oneLine(name), nameWidth)
	path = fit(oneLine(path), max(0, width-2))
	indent, marker := cardGutter(width, active)
	heading := workbenchStyle(marker, workbenchAccent(theme), false) + workbenchStyle(name, workbenchText, active)
	if moreWidth > 0 {
		color := workbenchMuted
		if moreHovered {
			color = workbenchAccent(theme)
		}
		heading += strings.Repeat(" ", width-moreWidth-1-ansi.StringWidth(heading)) + workbenchStyle(projectMoreLabel, color, false) + " "
	}
	return []string{
		cardHighlight(heading, width, active, hovered || focused),
		cardHighlight(indent+workbenchStyle(path, workbenchMuted, active), width, active, hovered || focused),
	}
}

// ScrollbarMark shares the muted palette between RECENTS and the transcript.
func ScrollbarMark(mark string) string { return workbenchStyle(mark, workbenchMuted, false) }

// SessionSectionTitle and NewSessionLabel use the workbench palette.
func SessionSectionTitle() string               { return workbenchStyle("SESSIONS", workbenchText, true) }
func NewSessionLabel(theme config.Theme) string { return SidebarHoverText("+ New session", theme) }

// SidebarNewButton makes the entire inner row clickable, including padding.
func SidebarNewButton(width int) (start, length int) {
	return 0, max(0, width)
}

// History titles share the open sessions' left edge.
func sidebarHistoryRow(name string, width int, active bool, accent string, depths ...int) string {
	color := workbenchText
	if active {
		color = accent
	}
	prefix := ""
	if len(depths) > 0 {
		prefix = session.ThreadPrefix(depths[0])
	}
	indent := strings.Repeat(" ", min(2, max(0, width)))
	return indent + workbenchStyle(fit(prefix+oneLine(name), max(0, width-len(indent))), color, active)
}

func workbenchStatus(state, accent string) (label, color string) {
	switch state {
	case "", "idle":
		return "idle", "116;192;133"
	case "working", "running":
		return "working", accent
	case "blocked", "input", "ask", "waiting":
		return "waiting", "221;190;112"
	case "done":
		return "done", "113;181;166"
	case "error", "fail":
		return "error", "218;126;126"
	default:
		return state, workbenchMuted
	}
}

const sessionCloseLabel = "关闭"

// ActiveSessionCloseStart returns the first cell of the hover action, or -1.
func ActiveSessionCloseStart(width int) int {
	if width < 10 {
		return -1
	}
	return width - ansi.StringWidth(sessionCloseLabel)
}

func sidebarSessionCards(sessions []SessionRow, width, height int, accent string) []string {
	if width <= 0 || height < SidebarSessionRows {
		return nil
	}
	count := min(len(sessions), height/SidebarSessionRows)
	rows := make([]string, 0, count*SidebarSessionRows)
	for _, s := range sessions[:count] {
		indent, marker := cardGutter(width, s.Selected)
		room := width - len(indent)
		headerRoom := room
		closeAt := ActiveSessionCloseStart(width)
		if s.Hovered && closeAt >= 0 {
			headerRoom = closeAt - len(indent) - 1
		}
		id := fit(oneLine(s.ID), headerRoom)
		state, unread, _ := strings.Cut(oneLine(s.Status), " ")
		label, color := workbenchStatus(state, accent)
		if unread != "" {
			label += " " + unread
		}
		if id != "" && ansi.StringWidth(id) < headerRoom {
			id += " "
		}
		header := workbenchStyle(marker, accent, false) + workbenchStyle(id, workbenchText, s.Selected) + workbenchStyle(fit(label, headerRoom-ansi.StringWidth(id)), color, false)
		if s.Hovered && closeAt >= 0 {
			header += strings.Repeat(" ", max(0, closeAt-ansi.StringWidth(header))) + workbenchStyle(sessionCloseLabel, workbenchMuted, false)
		}
		title := indent + workbenchStyle(fit(oneLine(s.Name), room), workbenchText, s.Selected)
		for _, line := range []string{header, title} {
			rows = append(rows, cardHighlight(line, width, s.Selected, s.Hovered))
		}
	}
	return rows
}
