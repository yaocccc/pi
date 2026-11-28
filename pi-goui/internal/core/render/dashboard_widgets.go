package render

import (
	"charm.land/lipgloss/v2"
	"fmt"
	"math"
	"slices"
	"strings"

	"github.com/charmbracelet/x/ansi"

	"pi-goui/internal/core/config"
	"pi-goui/internal/core/session"
)

func (d Dashboard) activityWidget(w int, t config.Theme) widgetBody {
	cols := heatmapWeeks(w)
	if d.Activity == nil && !d.ActivityLoading {
		return d.missing(w, t)
	}
	window := session.ActivityWindow{TodayIndex: session.ActivityWeeks*7 - 1}
	if d.Activity != nil {
		window = *d.Activity
	}
	palette := activityPalette(t)
	rows, a := activityRows(window, 0, 0, cols, t, d.ActivityLoading, palette)
	if s := d.stats(); s != nil {
		if total := s.TotalsForWeeks(cols); total != nil {
			rows = append(rows, widgetLines(countLabel(total.Sessions, "session")+" · "+countLabel(total.Projects, "active project"), w, t.Muted)...)
		}
	} else if a.loading {
		rows = append(rows, widgetLines("Loading history…", w, t.Muted)...)
	}
	return widgetBody{rows: rows, activity: a}
}

func countLabel(n int, singular string) string {
	if n != 1 {
		singular += "s"
	}
	return dashboardNumber(int64(n)) + " " + singular
}

// Metric rows align at ordinary widths and fall back to wrapping rather than clipping digits.
func metricRow(label, value string, labelWidth, w int) []string {
	n := ansi.StringWidth(label)
	gap := max(1, labelWidth-n+2)
	if n+gap+ansi.StringWidth(value) <= w {
		return []string{label + strings.Repeat(" ", gap) + value}
	}
	return wrapWidget(label+" "+value, w)
}

func measured(value string, nonzero bool, color string, t config.Theme) string {
	if !nonzero {
		color = t.Muted
	}
	return paint(value, color)
}

func (d Dashboard) todayWidget(w int, t config.Theme) widgetBody {
	s := d.stats()
	if s == nil {
		return d.missing(w, t)
	}
	var rows []string
	for _, m := range []struct {
		label string
		n     int
	}{{"Sessions", s.TodaySessions}, {"Turns", s.TodayTurns}, {"Active projects", s.TodayProjects}, {"Tool calls", s.TodayTools}} {
		value := dashboardNumber(int64(m.n))
		rows = append(rows, metricRow(paint(m.label, t.Muted), measured(value, m.n != 0, t.Text, t), w-len(value)-2, w)...)
	}
	return widgetBody{rows: rows}
}

func (d Dashboard) worktreeWidget(w int, t config.Theme) widgetBody {
	g := d.Git
	if g == nil {
		s := "Checking Git…"
		if d.GitReady {
			s = "Not a worktree or Git unavailable"
		}
		return widgetBody{rows: widgetLines(s, w, t.Muted)}
	}
	state, color := countLabel(g.ChangedFiles, "changed file"), t.Muted
	switch {
	case g.Truncated:
		state, color = dashboardNumber(int64(g.ChangedFiles))+"+ changed files · partial", t.Warning
	case g.Conflicts > 0:
		state, color = state+" · conflicts", t.Error
	case g.ChangedFiles == 0:
		state, color = "clean", t.Success
	}
	status := paint(oneLine(g.Branch), t.Text) + paint(" · ", t.Muted) + paint(state, color)
	if d.GitCached {
		status += paint(" · cached", t.Muted)
	}
	rows := wrapWidget(status, w)
	if g.LinesKnown {
		diff := measured("+"+dashboardNumber(int64(g.AddedLines)), g.AddedLines != 0, t.Success, t) + "  " +
			measured("−"+dashboardNumber(int64(g.DeletedLines)), g.DeletedLines != 0, t.Error, t)
		rows = append(rows, wrapWidget(diff, w)...)
	} else {
		rows = append(rows, widgetLines("Tracked lines unavailable", w, t.Muted)...)
	}
	return widgetBody{rows: rows}
}

func (d Dashboard) modelWidget(w int, t config.Theme) widgetBody {
	s := d.stats()
	if s == nil {
		return d.missing(w, t)
	}
	if s.Models == nil {
		return widgetBody{rows: widgetLines("—", w, t.Muted)}
	}
	if len(s.Models) == 0 {
		return widgetBody{rows: widgetLines("No model activity", w, t.Muted)}
	}
	// Keep the chart and legend in the same order. Group the tail when
	// there are more than three models, without changing the denominator.
	named := s.Models
	if len(named) > 3 {
		named = named[:2]
	}
	models := slices.Clone(named)
	// Keep the color assignment stable when proportions change but the
	// displayed models do not. Input is already sorted by response volume.
	slices.SortFunc(models, func(a, b session.ActivityCount) int { return strings.Compare(a.Name, b.Name) })
	if len(s.Models) > len(named) {
		other := 0
		for _, c := range s.Models[len(named):] {
			other += c.Count
		}
		models = append(models, session.ActivityCount{Name: "Other", Count: other})
	}
	total := 0
	for _, c := range models {
		total += c.Count
	}
	if total == 0 {
		return widgetBody{rows: widgetLines("No model activity", w, t.Muted)}
	}
	second := t.Thinking
	if second == "" || second == t.Muted || second == t.Accent {
		ar, ag, ab, _ := lipgloss.Color(t.Accent).RGBA()
		mr, mg, mb, _ := lipgloss.Color(t.Muted).RGBA()
		second = fmt.Sprintf("#%02x%02x%02x", (ar+mr)/2>>8, (ag+mg)/2>>8, (ab+mb)/2>>8)
	}
	colors := []string{t.Accent, second, t.Muted}
	var rows []string
	cells := w - len(models) + 1 // one blank cell between segments
	if cells >= len(models) {
		var bar strings.Builder
		used, running := 0, 0
		for i, model := range models {
			running += model.Count
			end := max(used+1, min(cells-(len(models)-i-1), int(math.Round(float64(running)/float64(total)*float64(cells)))))
			if i > 0 {
				bar.WriteByte(' ')
			}
			bar.WriteString(paint(strings.Repeat("█", end-used), colors[i]))
			used = end
		}
		rows = append(rows, bar.String())
	}
	for i, model := range models {
		pct := fmt.Sprintf("%.0f%%", float64(model.Count)*100/float64(total))
		if pct == "0%" && model.Count > 0 {
			pct = "<1%"
		}
		nameWidth := w - ansi.StringWidth(pct) - 4 // marker, space and a two-cell value gutter
		nameColor := t.Text
		if colors[i] == t.Muted {
			nameColor = t.Muted
		}
		marker := paint("■", colors[i])
		if nameWidth < 1 {
			rows = append(rows, widgetLines("■ "+oneLine(model.Name)+" "+pct, w, nameColor)...)
			continue
		}
		label := widgetLines(model.Name, nameWidth, nameColor)
		if len(label) == 0 {
			label = []string{"—"}
		}
		rows = append(rows, metricRow(marker+" "+label[0], paint(pct, t.Text), w-ansi.StringWidth(pct)-2, w)...)
		for _, part := range label[1:] {
			rows = append(rows, "  "+part)
		}
	}
	return widgetBody{rows: rows}
}
func (d Dashboard) shortcutsWidget(w int, t config.Theme) widgetBody {
	var rows []string
	keyWidth := 9 // Shift+Tab; all four default descriptions start on the same cell.
	for _, shortcut := range d.Shortcuts {
		keyWidth = max(keyWidth, ansi.StringWidth(oneLine(shortcut.Key)))
	}
	for _, shortcut := range d.Shortcuts {
		rows = append(rows, metricRow(paint(oneLine(shortcut.Key), t.Accent), paint(oneLine(shortcut.Label), t.Muted), keyWidth, w)...)
	}
	return widgetBody{rows: rows}
}
