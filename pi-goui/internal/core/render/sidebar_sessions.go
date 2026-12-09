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

const cardBackground = "\x1b[48;2;57;64;66m"

// rowHighlight paints the card background across a full row. Unlike
// cardHighlight it survives SGR resets inside the line, so styled text keeps
// its own foreground while the background spans the row.
func rowHighlight(line string, width int) string {
	var out strings.Builder
	out.WriteString(cardBackground)
	var state byte
	for rest := line; len(rest) > 0; {
		seq, _, n, next := ansi.DecodeSequence(rest, state, nil)
		rest, state = rest[n:], next
		out.WriteString(seq)
		if sgrResetsBackground(seq) {
			out.WriteString(cardBackground)
		}
	}
	out.WriteString(strings.Repeat(" ", max(0, width-ansi.StringWidth(line))))
	out.WriteString("\x1b[49m")
	return out.String()
}

// sgrResetsBackground reports an SGR sequence that clears the background:
// a full reset (empty or 0 parameter) or an explicit default background (49).
// Color arguments after 38/48/58 are skipped, not read as reset codes.
func sgrResetsBackground(seq string) bool {
	if !strings.HasPrefix(seq, "\x1b[") || !strings.HasSuffix(seq, "m") {
		return false
	}
	params := strings.Split(seq[2:len(seq)-1], ";")
	for i := 0; i < len(params); i++ {
		code, _, _ := strings.Cut(params[i], ":")
		switch code {
		case "", "0", "49":
			return true
		case "38", "48", "58":
			if strings.Contains(params[i], ":") || i+1 >= len(params) {
				continue
			}
			if params[i+1] == "5" {
				i += 2
			} else if params[i+1] == "2" {
				i += 4
			}
		}
	}
	return false
}

// Selected and hovered cards share one two-line treatment in both sidebar lists.
func cardHighlight(line string, width int, selected, hovered bool) string {
	if !selected && !hovered {
		return line
	}
	return cardBackground + line + strings.Repeat(" ", max(0, width-ansi.StringWidth(line))) + "\x1b[49m"
}

func cardGutter(width int, selected bool, accent string) (string, int) {
	size := min(2, max(0, width))
	marker := strings.Repeat(" ", size)
	if selected && size > 0 {
		marker = "▎" + marker[1:]
	}
	return workbenchStyle(marker, accent, false), size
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
	gutter, _ := cardGutter(width, active, workbenchAccent(theme))
	heading := gutter + workbenchStyle(name, workbenchText, active)
	if moreWidth > 0 {
		color := workbenchMuted
		if moreHovered {
			color = workbenchAccent(theme)
		}
		heading += strings.Repeat(" ", width-moreWidth-1-ansi.StringWidth(heading)) + workbenchStyle(projectMoreLabel, color, false) + " "
	}
	return []string{
		cardHighlight(heading, width, active, hovered || focused),
		cardHighlight(gutter+workbenchStyle(path, workbenchMuted, active), width, active, hovered || focused),
	}
}

// ScrollbarMark shares the muted palette between RECENTS and the transcript.
func ScrollbarMark(mark string) string { return workbenchStyle(mark, workbenchMuted, false) }

// SessionSectionTitle and NewSessionLabel use the workbench palette.
func SessionSectionTitle() string               { return workbenchStyle("SESSIONS", workbenchText, true) }
func NewSessionLabel(theme config.Theme) string { return SidebarHoverText("+ New session", theme) }

// Actions on the New session row.
const (
	SidebarNewChat = "chat"
	SidebarNewMore = "more"
)

// The New session row reveals the project list's "⋯" only while the pointer
// is near its end; clicking it opens a menu drawn by the caller. Below this
// width the whole row is the chat action.
const (
	sidebarNewMoreCells    = 4
	sidebarNewActionsWidth = 10
)

// sidebarMoreStart is the first content column of the "⋯" hit area.
func sidebarMoreStart(width int) int {
	width = max(0, width)
	if width < sidebarNewActionsWidth {
		return width
	}
	return width - sidebarNewMoreCells
}

// SidebarNewHit maps a 0-based column within the content width to the action
// there on the New session row: "chat", "more" (the trailing cells around ⋯)
// or "".
func SidebarNewHit(width, column int) string {
	if column < 0 || column >= width {
		return ""
	}
	if column >= sidebarMoreStart(width) {
		return SidebarNewMore
	}
	return SidebarNewChat
}

// sidebarNewRow draws the New session row at exactly the content width. Hover
// never changes colors or backgrounds; it only reveals ⋯ when hover is "more".
func sidebarNewRow(width int, hover string, theme config.Theme) string {
	if width <= 0 {
		return ""
	}
	start := sidebarMoreStart(width)
	labelWidth := start
	if start < width {
		labelWidth-- // Keep one space between the label and the ⋯ area.
	}
	line := fit(NewSessionLabel(theme), labelWidth)
	line += strings.Repeat(" ", max(0, start-ansi.StringWidth(line)))
	if start < width && hover == SidebarNewMore {
		line += strings.Repeat(" ", width-start-ansi.StringWidth(projectMoreLabel)) + workbenchStyle(projectMoreLabel, workbenchMuted, false)
	}
	return line + strings.Repeat(" ", max(0, width-ansi.StringWidth(line)))
}

// History titles share the open sessions' left edge. Hover only adds the
// row background; the title keeps its normal style.
func sidebarHistoryRow(name string, width int, depths ...int) string {
	prefix := ""
	if len(depths) > 0 {
		prefix = session.ThreadPrefix(depths[0])
	}
	indent := strings.Repeat(" ", min(2, max(0, width)))
	return indent + workbenchStyle(fit(prefix+oneLine(name), max(0, width-len(indent))), workbenchText, false)
}

func workbenchStatus(state, accent string) (label, color string) {
	switch state {
	case "", "idle":
		return "idle", "116;192;133"
	case ">_":
		return state, accent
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
		gutter, gutterWidth := cardGutter(width, s.Selected, accent)
		room := width - gutterWidth
		headerRoom := room
		closeAt := ActiveSessionCloseStart(width)
		if s.Hovered && closeAt >= 0 {
			headerRoom = closeAt - gutterWidth - 1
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
		header := gutter + workbenchStyle(id, workbenchText, s.Selected) + workbenchStyle(fit(label, headerRoom-ansi.StringWidth(id)), color, false)
		if s.Hovered && closeAt >= 0 {
			header += strings.Repeat(" ", max(0, closeAt-ansi.StringWidth(header))) + workbenchStyle(sessionCloseLabel, workbenchMuted, false)
		}
		title := gutter + workbenchStyle(fit(oneLine(s.Name), room), workbenchText, s.Selected)
		for _, line := range []string{header, title} {
			rows = append(rows, cardHighlight(line, width, s.Selected, s.Hovered))
		}
	}
	return rows
}
