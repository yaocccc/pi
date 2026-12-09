package render

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	frames "pi-goui/internal/core/render/frame"
	"pi-goui/internal/core/session"
)

// Default navigation rows with no project path or history entries.
// Use SidebarGeometry for hit tests.
const SidebarNewRow = 3
const SidebarHistoryStart = 2

// Each history entry occupies one row.
const SidebarHistoryRows = 1

const projectIcon = "󰉖"

type SessionRow struct {
	ID, Name, Status  string
	Selected, Hovered bool
}
type GitStatus struct {
	Branch                                 string
	Staged, Modified, Untracked, Conflicts int
	Truncated                              bool
	ChangedFiles                           int
	AddedLines, DeletedLines               int
	LinesKnown                             bool
}

type SidebarContext struct {
	OnLeft                bool
	Usage                 []PlanQuota // signed-in plans; empty hides the status row
	ProjectName           string
	ProjectCwd            string
	ProjectCount          int
	Directory             string
	Git                   *GitStatus
	History               []string
	HistoryHovered        []bool
	HistoryOffset         int
	HistoryDepth          []int
	HistoryTabs           map[int]int
	OpenCount, OpenOffset int
	Todo                  []session.PlanStep
	TodoScroll            int    // Rows back from the latest steps; zero follows the end.
	TodoFrame             int    // Shared working-message animation frame.
	TodoHovered           int    // Hovered step's absolute index plus one; zero for none.
	NewHover              string // Pointer on the New session row: "chat", "more" or "".
}
type SidebarLayout struct {
	ProjectRow                                            int
	OpenStart, OpenCount, OpenOffset                      int
	NewRow, Capacity, UsageRow                            int
	HistoryRow, HistoryStart, HistoryCount, HistoryOffset int
	TodoRow, TodoStart, TodoCount, TodoOffset             int
}

func SidebarGeometry(height int, context SidebarContext) SidebarLayout {
	const projectRow = 0 // The sidebar has no top or bottom padding.
	pathRows := 0
	if context.ProjectCwd != "" {
		pathRows++
	}

	bottom := max(0, height)
	// Plan usage is pinned to the last row, outside every scrolling list.
	usageRow := -1
	if len(context.Usage) > 0 && bottom-1 > SidebarNewRow+pathRows {
		bottom--
		usageRow = bottom
	}
	historyStart := SidebarHistoryStart + pathRows
	historyRow := historyStart - 1
	todoFor := func(bottom int) int {
		return min(10, len(context.Todo), max(0, bottom-historyStart-9-min(1, len(context.History))))
	}
	// Plan steps are divided from the usage row below them; without steps no
	// divider is drawn.
	if usageRow >= 0 && todoFor(bottom-1) > 0 {
		bottom--
	}
	todoRow, todoCount := -1, todoFor(bottom)
	end := bottom
	if todoCount > 0 {
		todoRow = end - todoCount - 1 // Separator followed immediately by steps.
		end = todoRow
	}
	firstNewRow := SidebarNewRow + pathRows
	capacity := min(10, max(0, end-firstNewRow-1))
	if context.OpenCount > 0 {
		capacity = min(capacity, max(0, end-firstNewRow-2-SidebarSessionRows))
	}
	historyCount := min(len(context.History), capacity)
	newRow := firstNewRow + historyCount*SidebarHistoryRows
	openStart := newRow + 2
	openCount := min(10, context.OpenCount, max(0, end-openStart)/SidebarSessionRows)
	if newRow >= end {
		newRow = -1
	}
	return SidebarLayout{
		OpenStart: openStart, OpenCount: openCount, OpenOffset: min(max(0, context.OpenOffset), context.OpenCount-openCount),
		ProjectRow: projectRow, UsageRow: usageRow,
		TodoRow: todoRow, TodoStart: todoRow + 1, TodoCount: todoCount,
		TodoOffset: max(0, len(context.Todo)-todoCount-max(0, context.TodoScroll)),
		HistoryRow: historyRow, HistoryStart: historyStart, HistoryCount: historyCount,
		HistoryOffset: min(max(0, context.HistoryOffset), max(0, len(context.History)-historyCount)),
		NewRow:        newRow,
		Capacity:      capacity,
	}
}
func contextSummary(state session.State) (float64, string) {
	st := state.Stats
	window := st.ContextWindow
	if window <= 0 {
		window = state.Model.ContextWindow
	}
	percent := -1.0
	if st.ContextPercent != nil {
		percent = *st.ContextPercent
	} else if st.ContextTokens != nil && *st.ContextTokens >= 0 && window > 0 {
		percent = float64(*st.ContextTokens) * 100 / float64(window)
	}
	if math.IsNaN(percent) || math.IsInf(percent, 0) || percent < 0 {
		percent = -1
	}
	used, total := "—", "—"
	if st.ContextTokens != nil && *st.ContextTokens >= 0 {
		used = number(*st.ContextTokens)
	}
	if window > 0 {
		total = number(window)
	}
	return percent, used + "/" + total
}

// ContextLabel is the context-window usage, e.g. "12.3% 132K/1M". It is empty
// unless the percentage is known; unknown token counts are left out rather
// than shown as placeholders.
func ContextLabel(state session.State) string {
	percent, tokens := contextSummary(state)
	if percent < 0 {
		return ""
	}
	label := fmt.Sprintf("%.1f%%", percent)
	if !strings.Contains(tokens, "—") {
		label += " " + tokens
	}
	return label
}

// DisplayPath abbreviates paths inside the current user's home for display only.
func DisplayPath(path string) string {
	home, err := os.UserHomeDir()
	if err == nil && filepath.IsAbs(path) {
		rel, err := filepath.Rel(home, path)
		if err == nil && rel == "." {
			return "~"
		}
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return "~/" + filepath.ToSlash(rel)
		}
	}
	return path
}

// SidebarContentBounds reserves a divider and one cell of padding on each side.
func SidebarContentBounds(width int, onLeft bool) (start, length int) {
	start = min(1, max(0, width-1))
	if !onLeft && width > 0 {
		start++
	}
	return start, max(0, width-3)
}

// Sidebar draws its divider on the edge facing the main pane.
func Sidebar(state session.State, sessions []SessionRow, theme config.Theme, width, height int, contexts ...SidebarContext) string {
	if width <= 0 || height <= 0 {
		return ""
	}
	var ctx SidebarContext
	if len(contexts) > 0 {
		ctx = contexts[0]
	}
	ctx.OpenCount = len(sessions)
	start, inner := SidebarContentBounds(width, ctx.OnLeft)
	padding := start
	if !ctx.OnLeft {
		padding-- // The leading divider is added after laying out the cells.
	}
	cell := func(s string) string {
		s = fit(s, inner)
		return strings.Repeat(" ", padding) + s + strings.Repeat(" ", width-1-padding-ansi.StringWidth(s))
	}
	separator := func() string { return cell(paint(strings.Repeat("─", inner), theme.Border)) }
	title := func(s string) string {
		return lipgloss.NewStyle().Foreground(lipgloss.Color(theme.Text)).Bold(true).Render(s)
	}
	var rows []string
	layout := SidebarGeometry(height, ctx)
	name := oneLine(ctx.ProjectName)
	if name == "" {
		name = "Select…"
	}
	suffix := fmt.Sprintf("%d ⌄", ctx.ProjectCount)
	remaining := inner - ansi.StringWidth(suffix)
	label := fit(title(projectIcon)+" "+paint(name, theme.Text), max(0, remaining-1))
	rows = append(rows, cell(label+strings.Repeat(" ", max(0, remaining-ansi.StringWidth(label)))+paint(suffix, theme.Dim)))
	rows = append(rows, cell(paint(oneLine(DisplayPath(ctx.ProjectCwd)), theme.Dim)))
	if ctx.ProjectCwd != "" {
		rows = append(rows, cell(""))
	}
	accent := workbenchAccent(theme)
	historyRows := layout.HistoryCount * SidebarHistoryRows
	for row := 0; row < historyRows; row++ {
		i := layout.HistoryOffset + row/SidebarHistoryRows
		hovered := i < len(ctx.HistoryHovered) && ctx.HistoryHovered[i]
		contentWidth := inner
		scrollbar := len(ctx.History) > layout.HistoryCount && inner >= 2
		if scrollbar {
			contentWidth -= 2
		}
		depth := 0
		if i < len(ctx.HistoryDepth) {
			depth = ctx.HistoryDepth[i]
		}
		line := sidebarHistoryRow(ctx.History[i], contentWidth, depth)

		if scrollbar {
			visibleRows := historyRows
			thumbSize := max(1, visibleRows*layout.HistoryCount/len(ctx.History))
			thumbStart := layout.HistoryOffset * (visibleRows - thumbSize) / (len(ctx.History) - layout.HistoryCount)
			mark := "│"
			if row >= thumbStart && row < thumbStart+thumbSize {
				mark = "┃"
			}
			line += strings.Repeat(" ", max(0, contentWidth-ansi.StringWidth(line))+1) + ScrollbarMark(mark)
		}
		if hovered {
			line = rowHighlight(line, inner)
		}
		rows = append(rows, cell(line))
	}
	rows = append(rows, cell(""), cell(sidebarNewRow(inner, ctx.NewHover, theme)), cell(""))
	openWidth := inner
	scrollOpen := len(sessions) > layout.OpenCount && inner >= 2
	if scrollOpen {
		openWidth -= 2
	}
	for i, card := range sidebarSessionCards(sessions[layout.OpenOffset:], openWidth, layout.OpenCount*SidebarSessionRows, accent) {
		if scrollOpen {
			thumb := max(1, layout.OpenCount*layout.OpenCount/len(sessions))
			start := layout.OpenOffset * (layout.OpenCount - thumb) / (len(sessions) - layout.OpenCount)
			mark := "│"
			if i/SidebarSessionRows >= start && i/SidebarSessionRows < start+thumb {
				mark = "┃"
			}
			gutter := " " + ScrollbarMark(mark)
			s := sessions[layout.OpenOffset+i/SidebarSessionRows]
			gutter = cardHighlight(gutter, 2, s.Selected, s.Hovered)
			card += strings.Repeat(" ", max(0, openWidth-ansi.StringWidth(card))) + gutter
		}
		rows = append(rows, cell(card))
	}

	if layout.TodoCount > 0 {
		for len(rows) < layout.TodoRow {
			rows = append(rows, cell(""))
		}
		rows = append(rows, separator())
		for row := 0; row < layout.TodoCount; row++ {
			step := ctx.Todo[layout.TodoOffset+row]
			mark, markColor, textColor := "○", theme.Muted, theme.Text
			switch step.Status {
			case "completed":
				mark, markColor, textColor = "✓", theme.Success, theme.Muted
			}
			contentWidth := inner
			scrollbar := len(ctx.Todo) > layout.TodoCount && inner >= 2
			if scrollbar {
				contentWidth -= 2
			}
			number := fmt.Sprintf("%*d.", len(fmt.Sprint(len(ctx.Todo))), layout.TodoOffset+row+1)
			body := paint(number, theme.Muted) + " " + paint(oneLine(step.Goal), textColor)
			line := paint(mark, markColor) + " " + body
			if step.Status == "in_progress" || step.Status == "pending" {
				dim := theme.Dim
				if dim == "" {
					dim = theme.Muted
				}
				line = paint(mark+" "+number+" "+oneLine(step.Goal), dim)
				if step.Status == "in_progress" {
					// Keep the marker and number dim; sweep only the task text.
					line = paint(mark+" "+number+" ", dim) + animateTodoText(oneLine(step.Goal), ctx.TodoFrame)
				}
			}
			line = fit(line, contentWidth)
			if scrollbar {
				thumbSize := max(1, layout.TodoCount*layout.TodoCount/len(ctx.Todo))
				thumbStart := layout.TodoOffset * (layout.TodoCount - thumbSize) / (len(ctx.Todo) - layout.TodoCount)
				bar := "│"
				if row >= thumbStart && row < thumbStart+thumbSize {
					bar = "┃"
				}
				line += strings.Repeat(" ", max(0, contentWidth-ansi.StringWidth(line))+1) + ScrollbarMark(bar)
			}
			if ctx.TodoHovered == layout.TodoOffset+row+1 {
				line = rowHighlight(line, inner)
			}
			rows = append(rows, cell(line))
		}
	}
	for len(rows) < height {
		rows = append(rows, cell(""))
	}
	rows = rows[:height]
	if layout.UsageRow >= 0 {
		if layout.TodoCount > 0 {
			rows[layout.UsageRow-1] = separator()
		}
		rows[layout.UsageRow] = cell(PlanUsageLine(ctx.Usage, inner, theme))
	}
	divider := make([]string, height)
	mark := paint("│", theme.Border)
	for i := range divider {
		divider[i] = mark
	}
	for i, line := range frames.Gradient("sidebar", divider, 1, theme) {
		if ctx.OnLeft {
			rows[i] = rows[i] + line
		} else {
			rows[i] = line + rows[i]
		}
	}
	return strings.Join(rows, "\n")
}

// SidebarHoverText shares the RECENTS hover palette with sidebar-style popups.
func SidebarHoverText(text string, theme config.Theme) string {
	return workbenchStyle(ansi.Strip(text), workbenchAccent(theme), false)
}

// SidebarDetailFrame uses the same text palette and frame gradient as the sidebar.
func SidebarDetailFrame(nameRows, detailRows []string, width int, theme config.Theme) []string {
	inner := max(0, width-4)
	cell := func(s, color string) string {
		s = fit(s, inner)
		return "│ " + workbenchStyle(s+strings.Repeat(" ", max(0, inner-ansi.StringWidth(s))), color, false) + " │"
	}
	rows := []string{"╭" + strings.Repeat("─", max(0, width-2)) + "╮"}
	for _, line := range nameRows {
		rows = append(rows, cell(line, workbenchText))
	}
	rows = append(rows, cell("", workbenchMuted))
	for _, line := range detailRows {
		rows = append(rows, cell(line, workbenchMuted))
	}
	rows = append(rows, "╰"+strings.Repeat("─", max(0, width-2))+"╯")
	return frames.Gradient("sidebar", rows, width, theme)
}

func number(n int) string {
	unit := ""
	value := float64(n)
	if n >= 1_000_000 {
		value /= 1_000_000
		unit = "M"
	} else if n >= 1000 {
		value /= 1000
		unit = "K"
	}
	if unit == "" {
		return fmt.Sprint(n)
	}
	return strings.TrimSuffix(fmt.Sprintf("%.1f", value), ".0") + unit
}
