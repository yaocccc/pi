package render

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"charm.land/lipgloss/v2"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/session"
)

// Columns show the newest weeks that fit, oldest on the left.
const weekDays = 7

type dashboardActivity struct {
	window                        session.ActivityWindow
	columns, gridRow, left, width int
	stride                        int // uniform distance between adjacent weeks
	loading                       bool
	loadingTile, dimTile          string
	skeleton, pulse               [weekDays]string
}

func heatmapWeeks(width int) int { return min(session.ActivityWeeks, (width+1)/2) }

func activityRows(window session.ActivityWindow, top, left, columns int, theme config.Theme, loading bool, palette [activityShades]string) ([]string, *dashboardActivity) {
	window.TodayIndex = min(window.TodayIndex, len(window.Counts)-1)
	days := max(0, window.TodayIndex+1)
	const stride = 2 // One gutter between weeks; use extra room for older weeks.
	a := &dashboardActivity{window: window, columns: columns, stride: stride, gridRow: top, left: left, width: stride*(columns-1) + 1, loading: loading, loadingTile: paint(activityGlyph, theme.Muted), dimTile: paint(activityGlyph, theme.Dim)}
	var active []int
	for _, count := range window.Counts[min(days, (session.ActivityWeeks-columns)*7):days] {
		if count > 0 {
			active = append(active, count)
		}
	}
	slices.Sort(active)
	levels := slices.Compact(active)
	var rows []string
	for weekday := 0; weekday < weekDays; weekday++ {
		var line strings.Builder
		for col := 0; col < columns; col++ {
			day := a.dayIndex(col, weekday)
			tile := " "
			if day >= 0 && day < days {
				tile = a.loadingTile
				if !loading {
					tile = palette[activityLevel(window.Counts[day], levels)]
				}
			}
			if col > 0 {
				line.WriteString(strings.Repeat(" ", a.stride-1))
			}
			line.WriteString(tile)
		}
		s := line.String()
		rows = append(rows, s)
		if loading {
			a.skeleton[weekday] = strings.TrimRight(s, " ")
			a.pulse[weekday] = strings.ReplaceAll(a.skeleton[weekday], a.loadingTile, a.dimTile)
		}
	}
	return rows, a
}

// Inset squares leave vertical gutters even on terminals with no line spacing.
const activityGlyph = "■"
const activityShades = 5

func activityPalette(theme config.Theme) [activityShades]string {
	br, bg, bb, _ := lipgloss.Color(theme.Background).RGBA()
	ar, ag, ab, _ := lipgloss.Color(theme.Accent).RGBA()
	var tiles [activityShades]string
	for i, weight := range [...]uint32{16, 37, 58, 79, 100} {
		mix := func(base, accent uint32) uint32 {
			return ((100-weight)*base + weight*accent) / 100 >> 8
		}
		color := fmt.Sprintf("#%02x%02x%02x", mix(br, ar), mix(bg, ag), mix(bb, ab))
		tiles[i] = paint(activityGlyph, color)
	}
	return tiles
}

// Rank distinct nonzero counts within this window. Busy months don't turn
// into a single colour, and an outlier can't wash out all the ordinary days.
func activityLevel(count int, levels []int) int {
	if count == 0 {
		return 0
	}
	if len(levels) == 1 {
		return 2
	}
	i, _ := slices.BinarySearch(levels, count)
	return 1 + (i*(activityShades-2)+(len(levels)-1)/2)/(len(levels)-1)
}

// Pulse the whole skeleton together using the UI tick, without changing layout
// or rebuilding the document. The rest of the dashboard stays steady.
func (d Document) DashboardActivityPulse(visible []string, offset, frame int) {
	a := d.dashboardActivity
	if a == nil || !a.loading || frame/8%2 == 0 {
		return
	}
	for row := max(offset, a.gridRow); row < min(offset+len(visible), a.gridRow+weekDays); row++ {
		i := row - offset
		y := row - a.gridRow
		if a.skeleton[y] != "" {
			visible[i] = strings.Replace(visible[i], a.skeleton[y], a.pulse[y], 1)
		}
	}
}

func (a *dashboardActivity) dayIndex(week, weekday int) int {
	return (session.ActivityWeeks-a.columns+week)*weekDays + weekday
}

type ActivityCell struct {
	Date  time.Time
	Count int
}

// DashboardActivityAt resolves only a rendered data cell, never a gutter or a
// loading placeholder. row is absolute; cell is relative to the transcript.
func (d Document) DashboardActivityAt(row, cell int) (ActivityCell, bool) {
	a := d.dashboardActivity
	if a == nil || a.loading {
		return ActivityCell{}, false
	}
	y, x := row-a.gridRow, cell-a.left
	if y < 0 || y >= weekDays || x < 0 || x >= a.width {
		return ActivityCell{}, false
	}
	if x%a.stride != 0 {
		return ActivityCell{}, false
	}
	day := a.dayIndex(x/a.stride, y)
	if day < 0 || day > a.window.TodayIndex {
		return ActivityCell{}, false
	}
	return ActivityCell{Date: a.window.Start.AddDate(0, 0, day), Count: a.window.Counts[day]}, true
}
