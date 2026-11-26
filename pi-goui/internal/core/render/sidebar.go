package render

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"charm.land/lipgloss/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	frames "pi-goui/internal/core/render/frame"
	"pi-goui/internal/core/session"
)

// Default positions with empty history and no quota. Use SidebarGeometry for hit tests.
const SidebarNewRow = 6
const SidebarHistoryStart = 5

// Each history entry occupies one row.
const SidebarHistoryRows = 1

type SessionRow struct {
	ID, Name, Status  string
	Selected, Hovered bool
}
type GitStatus struct {
	Branch                                 string
	Staged, Modified, Untracked, Conflicts int
	Truncated                              bool
}

// SidebarQuota contains presentation data only. The caller gates OAuth eligibility
// and supplies Now; rendering never reads the clock, credentials or network.
type SidebarQuota struct {
	RemainingPercent *float64
	ResetAt          time.Time
	Credits          *float64
	UnlimitedCredits bool
	Now              time.Time
}
type SidebarContext struct {
	ProjectName    string
	ProjectCwd     string
	ProjectCount   int
	Directory      string
	Git            *GitStatus
	Mode           string
	Quota          *SidebarQuota
	History        []string
	HistoryHovered []bool
	HistoryOffset  int
	HistoryDepth   []int
	HistoryTabs    map[int]int
	Todo           []session.PlanStep
	TodoScroll     int // Rows back from the latest steps; zero follows the end.
	TodoFrame      int // Shared working-message animation frame.
}
type SidebarLayout struct {
	ProjectRow                                            int
	ContextRow, QuotaRow, NewRow, Capacity                int
	HistoryRow, HistoryStart, HistoryCount, HistoryOffset int
	ModeRow                                               int
	TodoRow, TodoStart, TodoCount, TodoOffset             int
}

func SidebarGeometry(height int, context SidebarContext) SidebarLayout {
	extra := 0
	quotaRow := -1
	modeRow := -1
	if context.Quota != nil {
		quotaRow = 2
		extra++
	}
	if context.Mode != "" {
		modeRow = 2 + extra
		extra++
	}
	projectRow := 3 + extra
	historyStart := projectRow + 2
	if context.ProjectCwd != "" {
		extra++
		historyStart++
	}
	todoRow, todoCount := -1, min(10, len(context.Todo), max(0, height-(4+extra)-11-min(1, len(context.History))))
	todoHeight := 0
	if todoCount > 0 {
		todoHeight = todoCount + 1 // Separator followed immediately by steps.
		todoRow = height - 1 - todoHeight
	}
	historyRow := projectRow + 1
	capacity := min(10, max(0, height-SidebarNewRow-extra-todoHeight-2))
	historyCount := min(len(context.History), capacity)
	extra += historyCount * SidebarHistoryRows
	newRow := SidebarNewRow + extra
	return SidebarLayout{
		ProjectRow: projectRow,
		ContextRow: 1, QuotaRow: quotaRow, ModeRow: modeRow,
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
func progressRow(state session.State, theme config.Theme, width int) string {
	percent, tokens := contextSummary(state)
	pct := "—%"
	if percent >= 0 {
		pct = fmt.Sprintf("%.1f%%", percent)
	}
	right := pct + " " + tokens
	cells := min(8, width-ansi.StringWidth(right)-5)
	if cells < 1 {
		return sidebarPair("CTX", right, width, theme)
	}
	filledCells := 0
	if percent > 0 {
		filledCells = max(1, int(math.Round(float64(cells)*min(100.0, percent)/100)))
	}
	filled := strings.Repeat("━", filledCells)
	empty := cells - filledCells
	color := theme.Accent
	dim := theme.Dim
	if dim == "" {
		dim = theme.Muted
	}
	bar := paint(filled, color) + paint(strings.Repeat("─", empty), dim)
	return paint("CTX ", theme.Muted) + bar + strings.Repeat(" ", width-4-cells-ansi.StringWidth(right)) + paint(right, theme.Text)
}

// SidebarModeValue shares the displayed value and its offset within the inner
// sidebar row with pointer hit testing. The label and separating space are not
// part of the target, even when the value needs truncation.
func SidebarModeValue(mode string, inner int) (value string, offset int) {
	if inner <= 5 {
		return "", max(0, inner)
	}
	value = ansi.Truncate(oneLine(mode), inner-5, "…")
	return value, inner - ansi.StringWidth(value)
}

func sidebarPair(label, value string, width int, theme config.Theme) string {
	if width <= 0 {
		return ""
	}
	if ansi.StringWidth(label)+ansi.StringWidth(value)+1 > width {
		return fit(paint(label+" ", theme.Muted)+paint(value, theme.Text), width)
	}
	return paint(label, theme.Muted) + strings.Repeat(" ", width-ansi.StringWidth(label)-ansi.StringWidth(value)) + paint(value, theme.Text)
}
func quotaPercent(value *float64) string {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) {
		return "—"
	}
	return fmt.Sprintf("%.0f%%", min(100.0, max(0.0, *value)))
}
func quotaCountdown(q *SidebarQuota) string {
	if q.ResetAt.IsZero() || q.Now.IsZero() {
		return "—"
	}
	minutes := int64(math.Ceil(q.ResetAt.Sub(q.Now).Minutes()))
	if minutes < 0 {
		minutes = 0
	}
	days, hours := minutes/1440, (minutes%1440)/60
	if days > 0 {
		return fmt.Sprintf("%dd%dh", days, hours)
	}
	if hours > 0 {
		return fmt.Sprintf("%dh%dm", hours, minutes%60)
	}
	return fmt.Sprintf("%dm", minutes)
}
func quotaCredits(q *SidebarQuota) string {
	if q.UnlimitedCredits {
		return "unlimited"
	}
	if q.Credits == nil || math.IsNaN(*q.Credits) || math.IsInf(*q.Credits, 0) || *q.Credits < 0 {
		return "—"
	}
	return strconv.FormatFloat(math.Floor(*q.Credits), 'f', 0, 64)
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

// Sidebar owns its complete frame and never truncates source session data.
func Sidebar(state session.State, sessions []SessionRow, theme config.Theme, width, height int, contexts ...SidebarContext) string {
	if width <= 0 || height <= 0 {
		return ""
	}
	var ctx SidebarContext
	if len(contexts) > 0 {
		ctx = contexts[0]
	}
	if ctx.HistoryTabs == nil && len(sessions) > 0 {
		ctx.HistoryTabs = make(map[int]int)
		ctx.History = append([]string(nil), ctx.History...)
		for i, s := range sessions {
			ctx.HistoryTabs[len(ctx.History)] = i
			ctx.History = append(ctx.History, s.Name)
		}
	}
	inner := max(0, width-4)
	border := func(left, right string) string {
		if width == 1 {
			return paint(left, theme.Border)
		}
		return paint(left+strings.Repeat("─", width-2)+right, theme.Border)
	}
	cell := func(s string) string {
		if width == 1 {
			return paint("│", theme.Border)
		}
		space := ""
		available := width - 2
		if width >= 4 {
			space = " "
			available = inner
		}
		s = fit(s, available)
		return paint("│", theme.Border) + space + s + strings.Repeat(" ", max(0, available-ansi.StringWidth(s))) + space + paint("│", theme.Border)
	}
	separator := func() string { return cell(paint(strings.Repeat("─", inner), theme.Border)) }
	title := func(s string) string {
		return lipgloss.NewStyle().Foreground(lipgloss.Color(theme.Text)).Bold(true).Render(s)
	}
	rows := []string{border("┌", "┐"), cell(progressRow(state, theme, inner))}
	if q := ctx.Quota; q != nil {
		rows = append(rows, cell(sidebarPair("Weekly", quotaPercent(q.RemainingPercent)+" "+quotaCountdown(q), inner, theme)))
	}
	if ctx.Mode != "" {
		value, _ := SidebarModeValue(ctx.Mode, inner)
		rows = append(rows, cell(sidebarPair("Mode", value, inner, theme)))
	}
	rows = append(rows, separator())
	layout := SidebarGeometry(height, ctx)
	name := oneLine(ctx.ProjectName)
	if name == "" {
		name = "Select…"
	}
	suffix := fmt.Sprintf("%d ⌄", ctx.ProjectCount)
	remaining := inner - ansi.StringWidth(suffix) - 1
	label := fit(title("󰉖")+" "+paint(name, theme.Text), max(0, remaining-1))
	rows = append(rows, cell(label+strings.Repeat(" ", max(0, remaining-ansi.StringWidth(label)))+paint(suffix, theme.Dim)))
	rows = append(rows, cell(paint(oneLine(DisplayPath(ctx.ProjectCwd)), theme.Dim)))
	if ctx.ProjectCwd != "" {
		rows = append(rows, cell(""))
	}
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
		line := sidebarHistoryRow(ctx.History[i], contentWidth, hovered, depth)
		if tab, ok := ctx.HistoryTabs[i]; ok && tab < len(sessions) {
			s := sessions[tab]
			if depth > 0 {
				s.Name = strings.Repeat("  ", depth-1) + "↳ " + s.Name
			}
			if cards := sidebarSessionCards([]SessionRow{s}, contentWidth, 1, ctx.TodoFrame); len(cards) > 0 {
				line = cards[0]
			}
		}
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
		rows = append(rows, cell(line))
	}
	rows = append(rows, cell(""), cell(NewSessionLabel()), cell(""))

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
			line := " " + paint(mark, markColor) + " " + body
			if step.Status == "in_progress" || step.Status == "pending" {
				dim := theme.Dim
				if dim == "" {
					dim = theme.Muted
				}
				line = paint(" "+mark+" "+number+" "+oneLine(step.Goal), dim)
				if step.Status == "in_progress" {
					// Keep the marker and number dim; sweep only the task text.
					line = paint(" "+mark+" "+number+" ", dim) + animateTodoText(oneLine(step.Goal), ctx.TodoFrame)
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
			rows = append(rows, cell(line))
		}
	}
	contentBottom := max(0, height-1)
	for len(rows) < contentBottom {
		rows = append(rows, cell(""))
	}
	if len(rows) > contentBottom {
		rows = rows[:contentBottom]
	}
	rows = append(rows, border("└", "┘"))
	return strings.Join(frames.Gradient("sidebar", rows, width, theme), "\n")
}

// SidebarHoverText shares the RECENTS hover palette with sidebar-style popups.
func SidebarHoverText(text string) string {
	return workbenchStyle(ansi.Strip(text), workbenchAccent, false)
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
