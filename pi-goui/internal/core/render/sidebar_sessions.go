package render

import (
	"strings"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/session"
)

// SidebarSessionRows is the number of terminal rows occupied by a session card.
const SidebarSessionRows = 1

// SidebarSessionCapacity reports how many complete cards fit in the sidebar.
func SidebarSessionCapacity(height int, contexts ...SidebarContext) int {
	var context SidebarContext
	if len(contexts) > 0 {
		context = contexts[0]
	}
	return SidebarGeometry(height, context).Capacity
}

const (
	workbenchText   = "200;200;204"
	workbenchMuted  = "153;158;163"
	workbenchAccent = "183;151;229"
)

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

func cardHighlight(line string, width int, selected bool) string {
	if !selected {
		return line
	}
	return "\x1b[48;2;57;64;66m" + line + strings.Repeat(" ", max(0, width-ansi.StringWidth(line))) + "\x1b[49m"
}

const ProjectDeleteLabel = "删除"

func ProjectDeleteWidth(width int, hovered bool) int {
	if labelWidth := ansi.StringWidth(ProjectDeleteLabel); hovered && width >= labelWidth+5 {
		return labelWidth
	}
	return 0
}

// ProjectCard renders the picker entry with the same highlights as session cards.
func ProjectCard(name, path string, width int, active, focused, hovered, deleteHovered bool) []string {
	nameWidth := max(0, width-2)
	deleteWidth := ProjectDeleteWidth(width, hovered)
	if deleteWidth > 0 {
		nameWidth -= deleteWidth + 1
	}
	name = fit(oneLine(name), nameWidth)
	path = fit(oneLine(path), max(0, width-2))
	emphasize := hovered || (focused && !active)
	nameColor := workbenchText
	if emphasize {
		nameColor = workbenchAccent
	}
	heading := "  " + workbenchStyle(name, nameColor, active || emphasize)
	if deleteWidth > 0 {
		color := workbenchMuted
		if deleteHovered {
			color = workbenchText
		}
		heading += strings.Repeat(" ", width-deleteWidth-ansi.StringWidth(heading)) + workbenchStyle(ProjectDeleteLabel, color, false)
	}
	return []string{
		cardHighlight(heading, width, active),
		cardHighlight("  "+workbenchStyle(path, workbenchMuted, false), width, active),
	}
}

// ScrollbarMark shares the muted palette between RECENTS and the transcript.
func ScrollbarMark(mark string) string { return workbenchStyle(mark, workbenchMuted, false) }

// SessionSectionTitle and NewSessionLabel use the workbench palette.
func SessionSectionTitle() string { return workbenchStyle("SESSIONS", workbenchText, true) }
func NewSessionLabel() string     { return workbenchStyle("+ New session", workbenchAccent, false) }

// SidebarNewButton makes the entire inner row clickable, including padding.
func SidebarNewButton(width int) (start, length int) {
	return 0, max(0, width)
}

// History titles share the open sessions' left edge.
func sidebarHistoryRow(name string, width int, active bool, depths ...int) string {
	color := workbenchText
	if active {
		color = workbenchAccent
	}
	prefix := ""
	if len(depths) > 0 {
		prefix = session.ThreadPrefix(depths[0])
	}
	return workbenchStyle(fit(prefix+oneLine(name), width), color, active)
}

func workbenchStatus(state string) (icon, color string) {
	switch state {
	case "blocked", "input", "ask":
		return "?", "221;190;112"
	case "done":
		return "✓", "113;181;166"
	case "error", "fail":
		return "×", "218;126;126"
	default:
		return "", ""
	}
}

func sidebarSessionCards(sessions []SessionRow, width, height, frame int) []string {
	if width <= 0 || height <= 0 {
		return nil
	}
	count := min(len(sessions), height)
	rows := make([]string, 0, count)
	for _, s := range sessions[:count] {
		nameColor := workbenchText
		if s.Hovered {
			nameColor = workbenchAccent
		}
		state, unread, _ := strings.Cut(oneLine(s.Status), " ")
		working := state == "working" || state == "running"
		icon, color := workbenchStatus(state)
		suffix := icon
		if unread != "" && (working || icon != "") && width >= ansi.StringWidth(unread+" "+icon)+2 {
			suffix = strings.TrimSpace(unread + " " + icon)
		}
		name := oneLine(s.Name)
		if name == "" {
			name = oneLine(s.ID)
		}
		end := width - ansi.StringWidth(suffix)
		nameWidth := end
		if suffix != "" {
			nameWidth--
		}
		name = fit(name, max(0, nameWidth))
		n := ansi.StringWidth(name)
		padding := strings.Repeat(" ", end-n)
		title := workbenchStyle(name, nameColor, s.Hovered)
		right := workbenchStyle(suffix, color, false)
		if working {
			const base, peak = 192, 248
			title = sweepText(name, frame, width, 0, base, peak)
			if s.Hovered {
				title = "\x1b[1m" + title + "\x1b[22m"
			}
			right = sweepText(suffix, frame, width, end, base, peak)
		}
		rows = append(rows, cardHighlight(title+padding+right, width, s.Selected))
	}
	return rows
}
