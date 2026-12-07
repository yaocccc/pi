package render

import (
	"strings"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/session"
)

// Dashboard contains presentation snapshots only. The caller owns refresh and scrolling.
type Dashboard struct {
	Welcome         *string // nil uses the default; an empty message hides the heading
	Layout          config.DashboardLayout
	Date            time.Time
	Activity        *session.ActivityWindow
	ActivityLoading bool // heatmap skeleton only; a legacy cache may already provide tiles
	StatsLoading    bool
	Git             *GitStatus
	GitReady        bool
	GitCached       bool
	Shortcuts       []DashboardShortcut
	Quotas          []PlanQuota // signed-in subscriptions only
}

type DashboardShortcut struct{ Key, Label string }

type widgetBody struct {
	rows     []string
	activity *dashboardActivity // optional hit geometry relative to this widget's body
}

type dashboardWidget struct {
	id, title, scope string
	body             func(Dashboard, int, config.Theme) widgetBody
}

var dashboardWidgets = [...]dashboardWidget{
	{"activity", "■ ACTIVITY", "", Dashboard.activityWidget},
	{"today", "◷ TODAY", "", Dashboard.todayWidget},
	{"worktree", "⑂ WORKTREE", "", Dashboard.worktreeWidget},
	{"model-usage", "◆ MODEL USAGE", "7 days · responses", Dashboard.modelWidget},
	{"token-usage", "◈ TOKEN USAGE", "7 days", Dashboard.tokenWidget},
	{"project-activity", "▥ PROJECT ACTIVITY", "7 days · turns", Dashboard.projectWidget},
	{"weekly-activity", "▦ WEEKLY ACTIVITY", "7 days · turns", Dashboard.weeklyWidget},
	{"plan-usage", "󰑐 PLAN USAGE", "weekly · remaining", Dashboard.quotaWidget},
	{"keyboard-shortcuts", "› SHORTCUTS", "", Dashboard.shortcutsWidget},
}

const DefaultDashboardWelcome = "A quiet place to work."

// Keep explicit line breaks (including empty lines), never terminal controls.
func DashboardWelcomeText(value *string) string {
	if value == nil {
		return DefaultDashboardWelcome
	}
	s := Clean(strings.ReplaceAll(strings.ReplaceAll(*value, "\r\n", "\n"), "\r", "\n"))
	if strings.TrimSpace(s) == "" {
		return ""
	}
	return s
}

func (d Dashboard) Document(width, height int, theme config.Theme) Document {
	width = max(1, width)
	const minCol, gutter = 28, 6
	// Keep the workbench off the edges. Shrink the inset before sacrificing
	// content on tiny terminals; cap the spread on very wide monitors.
	inset := max(min(4, width/20), (width-98)/2)
	width -= 2 * inset
	cols := min(2, max(1, (width+gutter)/(minCol+gutter)))
	var widgets []dashboardWidget
	for _, pref := range d.Layout.Normalized() {
		if pref.Hidden {
			continue
		}
		for _, widget := range dashboardWidgets {
			if widget.id == pref.ID {
				widgets = append(widgets, widget)
				break
			}
		}
	}
	var rows []string
	margin := strings.Repeat(" ", inset)
	center := func(s, color string) {
		for _, line := range strings.Split(ansi.Wrap(s, width, ""), "\n") {
			line = fit(line, width)
			rows = append(rows, margin+strings.Repeat(" ", (width-ansi.StringWidth(line))/2)+paint(line, color))
		}
	}
	if welcome := DashboardWelcomeText(d.Welcome); welcome != "" {
		center(welcome, theme.Text)
	}
	if !d.Date.IsZero() {
		center(d.Date.Format("Monday, January 2"), theme.Muted)
	}
	if len(rows) > 0 && len(widgets) > 0 {
		rows = append(rows, "")
		if height >= 24 {
			rows = append(rows, "")
		}
	}
	// Column widths belong to the grid, not the row. An odd last widget
	// leaves its neighbor empty; only a lone widget moves to the center.
	available := width - gutter*(cols-1)
	gridLeft := inset
	if len(widgets) == 1 {
		firstColWidth := (available + cols - 1) / cols
		gridLeft += (width - firstColWidth) / 2
	}
	gridMargin := strings.Repeat(" ", gridLeft)
	var activity *dashboardActivity
	for first := 0; first < len(widgets); first += cols {
		bandCols := min(cols, len(widgets)-first)
		if first > 0 {
			rows = append(rows, "")
			if height >= 28 {
				rows = append(rows, "")
			}
		}
		var band [][]string
		var widths []int
		headerHeight, tallest := 0, 0
		for col := 0; col < bandCols; col++ {
			w := available / cols
			if col < available%cols {
				w++
			}
			widget := widgets[first+col]
			title := widget.header(w, theme)
			band = append(band, title)
			widths = append(widths, w)
			headerHeight = max(headerHeight, len(title))
		}
		if height >= 28 {
			headerHeight++
		}
		left := gridLeft
		for col, title := range band {
			w := widths[col]
			body := widgets[first+col].body(d, w, theme)
			if a := body.activity; a != nil {
				offset := len(rows) + headerHeight
				a.left += left
				a.gridRow += offset
				activity = a
			}
			title = append(title, make([]string, headerHeight-len(title))...)
			band[col] = append(title, body.rows...)
			tallest = max(tallest, len(band[col]))
			left += w + gutter
		}
		for y := 0; y < tallest; y++ {
			var line strings.Builder
			line.WriteString(gridMargin)
			for i, block := range band {
				s := ""
				if y < len(block) {
					s = block[y]
				}
				line.WriteString(s)
				if i+1 < len(band) {
					line.WriteString(strings.Repeat(" ", widths[i]-ansi.StringWidth(s)+gutter))
				}
			}
			rows = append(rows, strings.TrimRight(line.String(), " "))
		}
	}
	// Base the insets on the actual wrapped content. Center a short
	// workbench in the transcript viewport, without adding a scroll step.
	pad := min(2, max(0, height)/12)
	if spare := height - len(rows); spare >= 0 {
		pad = spare / 2
	}
	if pad > 0 {
		padded := make([]string, len(rows)+2*pad)
		copy(padded[pad:], rows)
		rows = padded
		if activity != nil {
			activity.gridRow += pad
		}
	}
	return Document{DocumentRows: PlainRows(rows), IsDashboard: true, dashboardActivity: activity}
}

func (widget dashboardWidget) header(w int, t config.Theme) []string {
	if widget.id == "activity" {
		widget.scope = countLabel(heatmapWeeks(w), "week")
	}
	title := widgetLines(widget.title, w, t.Text)
	for i := range title {
		title[i] = "\x1b[1m" + title[i] + "\x1b[22m"
	}
	if widget.scope != "" {
		meta := paint(widget.scope, t.Muted)
		if gap := w - ansi.StringWidth(title[0]) - ansi.StringWidth(meta); len(title) == 1 && gap >= 2 {
			title[0] += strings.Repeat(" ", gap) + meta
		} else {
			for _, line := range widgetLines(widget.scope, w, t.Muted) {
				title = append(title, strings.Repeat(" ", w-ansi.StringWidth(line))+line)
			}
		}
	}
	return title
}

// Wrap labels rather than dropping their values on small terminals. Only a
// grapheme wider than the entire column needs to be replaced by an ellipsis.
func widgetLines(s string, width int, color string) []string {
	raw := lines(ansi.Wrap(oneLine(s), width, ""))
	for i, line := range raw {
		raw[i] = paint(fit(line, width), color)
	}
	return raw
}

// Keep styled spans (keys, diff counts, etc.) intact when a column narrows.
// Callers clean external labels before applying styles.
func wrapWidget(styled string, width int) []string {
	if ansi.StringWidth(styled) <= width {
		return []string{styled}
	}
	// A wrapped ANSI span cannot run into the next widget in the same band.
	return widgetLines(ansi.Strip(styled), width, "")
}

func (d Dashboard) missing(w int, t config.Theme) widgetBody {
	s := "History unavailable"
	if d.ActivityLoading || d.StatsLoading {
		s = "Loading history…"
	}
	return widgetBody{rows: widgetLines(s, w, t.Muted)}
}

func (d Dashboard) stats() *session.DashboardStats {
	if d.Activity == nil {
		return nil
	}
	return d.Activity.Stats
}
