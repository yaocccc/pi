package render

import (
	"fmt"
	"math"
	"math/big"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/session"
)

func (d Dashboard) projectWidget(w int, t config.Theme) widgetBody {
	if d.stats() == nil {
		return d.missing(w, t)
	}
	return projectDistribution(d.stats().Projects, w, t)
}

type projectRow struct {
	name, turns, share string
	n                  float64
	other              bool
}

// The history snapshot is already sorted by turns, with stable name tie-breaks.
// Keep only four named contributors even if history contains thousands of paths.
func projectDistribution(counts []session.ActivityCount, w int, t config.Theme) widgetBody {
	w = max(1, w)
	if len(counts) == 0 {
		return widgetBody{rows: widgetLines("No project activity", w, t.Muted)}
	}
	top := counts[:min(4, len(counts))]
	var items []projectRow
	var total, peak float64
	for _, c := range top {
		name := filepath.Base(c.Name)
		for _, peer := range top {
			if peer.Name != c.Name && filepath.Base(peer.Name) == name {
				name = c.Name
				break
			}
		}
		items = append(items, projectRow{name: oneLine(name), turns: strconv.Itoa(c.Count), n: float64(c.Count)})
	}
	if len(counts) > len(top) {
		// Keep the exact remainder even if several large individual counts sum past int64.
		var rest, term big.Int
		for _, c := range counts[len(top):] {
			rest.Add(&rest, term.SetInt64(int64(c.Count)))
		}
		n, _ := rest.Float64()
		items = append(items, projectRow{name: "Other", turns: rest.String(), n: n, other: true})
	}
	for _, item := range items {
		total += item.n
		peak = max(peak, item.n)
	}
	nameWidth, turnWidth, pctWidth := 0, 0, 0
	for i := range items {
		item := &items[i]
		item.share = "—"
		if total > 0 {
			item.share = fmt.Sprintf("%.0f%%", 100*item.n/total)
			if item.n > 0 && item.share == "0%" {
				item.share = "<1%"
			}
		}
		nameWidth = max(nameWidth, ansi.StringWidth(item.name))
		turnWidth = max(turnWidth, len(item.turns))
		pctWidth = max(pctWidth, ansi.StringWidth(item.share))
	}
	// Reserve the numeric columns first, then a readable label and an eighth-cell plot.
	available := w - turnWidth - pctWidth - 3
	plotWidth := max(0, min(18, available-min(nameWidth, max(5, available-12))))
	nameWidth = available - plotWidth
	if plotWidth == 0 {
		nameWidth++ // No gutter after an omitted plot.
	}
	var rows []string
	seen := map[string]bool{}
	for i, item := range items {
		if nameWidth < 1 { // Not even one name cell fits beside the numeric columns.
			rows = append(rows, paint(fit(item.name, w), t.Muted))
			rows = append(rows, widgetLines(item.turns+" "+item.share, w, t.Text)...)
			continue
		}
		name := fit(item.name, nameWidth)
		if seen[name] { // Very long identical prefixes must not collapse to an identical displayed label.
			rank := strconv.Itoa(i + 1)
			name = rank
			if nameWidth > len(rank)+1 {
				name += " " + fit(item.name, nameWidth-len(rank)-1)
			}
		}
		seen[name] = true
		color := t.Text
		if item.other {
			color = t.Muted
		}
		line := paint(name, color) + strings.Repeat(" ", nameWidth-ansi.StringWidth(name)+1)
		if plotWidth > 0 {
			line += paint(horizontalTurns(item.n, peak, plotWidth), t.Accent) + " "
		}
		line += strings.Repeat(" ", turnWidth-len(item.turns)) + paint(item.turns, t.Text) + strings.Repeat(" ", pctWidth-ansi.StringWidth(item.share)+1) + paint(item.share, t.Muted)
		rows = append(rows, line)
	}
	return widgetBody{rows: rows}
}

func horizontalTurns(n, peak float64, cells int) string {
	units := 0
	if n > 0 && peak > 0 {
		units = max(1, min(cells*8, int(math.Round(n/peak*float64(cells*8)))))
	}
	bar := strings.Repeat("█", units/8)
	if part := units % 8; part != 0 {
		bar += string([]rune(" ▏▎▍▌▋▊▉")[part])
	}
	return bar + strings.Repeat(" ", cells-(units+7)/8)
}

func (d Dashboard) weeklyWidget(w int, t config.Theme) widgetBody {
	a := d.Activity
	if d.stats() == nil || a.TodayIndex < 6 || a.TodayIndex >= len(a.Counts) {
		return d.missing(w, t)
	}
	w = max(1, w)
	counts := a.Counts[a.TodayIndex-6 : a.TodayIndex+1]
	peak := 0
	for _, n := range counts {
		peak = max(peak, n)
	}
	const height = 4
	var levels [7]int
	var days, values [7]string
	for i, n := range counts {
		days[i] = a.Start.AddDate(0, 0, a.TodayIndex-6+i).Format("Mon")
		values[i] = strconv.Itoa(n)
		if n > 0 {
			levels[i] = max(1, min(height*8, int(math.Round(float64(n)/float64(peak)*(height*8)))))
		}
	}
	// A band uses three cells per day and a gutter between columns, so both
	// dates and exact counts stay separable. Narrow bands share the same scale.
	across := min(7, max(1, (w+1)/4))
	var rows []string
	for first := 0; first < 7; first += across {
		last := min(7, first+across)
		if first > 0 {
			rows = append(rows, "")
		}
		var band [height + 2]strings.Builder
		inline := true
		// Don't spread seven dates across a wide widget. Fit their labels
		// and exact values, keeping a single-cell gutter between columns.
		space := min(w-(across-1), across*max(3, len(strconv.Itoa(peak))))
		for i := first; i < last; i++ {
			col := i - first
			cells := space / across
			if col < space%across {
				cells++
			}
			color := t.Muted
			if i == 6 {
				color = t.Accent
			}
			write := func(row int, s, c string) {
				pad := cells - ansi.StringWidth(s)
				if col > 0 {
					band[row].WriteByte(' ')
				}
				band[row].WriteString(strings.Repeat(" ", pad/2) + paint(s, c) + strings.Repeat(" ", pad-pad/2))
			}
			for row := 0; row < height; row++ {
				part := max(0, min(8, levels[i]-(height-row-1)*8))
				glyph := string([]rune(" ▁▂▃▄▅▆▇█")[part])
				write(row, strings.Repeat(glyph, min(2, cells)), color)
			}
			if cells >= 3 {
				write(height, days[i], color)
			}
			if cells < 3 || len(values[i]) > cells {
				inline = false
			} else {
				write(height+1, values[i], t.Text)
			}
		}
		for row := 0; row < height; row++ {
			rows = append(rows, band[row].String())
		}
		if w >= 3 {
			rows = append(rows, band[height].String())
		}
		if inline {
			rows = append(rows, band[height+1].String())
			continue
		}
		// An exact count can exceed a bar's column. Keep the plot and label the
		// values below it instead of rounding, clipping or splitting columns.
		for i := first; i < last; i++ {
			color := t.Muted
			if i == 6 {
				color = t.Accent
			}
			if 4+len(values[i]) <= w {
				rows = append(rows, paint(days[i], color)+" "+paint(values[i], t.Text))
			} else {
				rows = append(rows, widgetLines(days[i], w, color)...)
				rows = append(rows, widgetLines(values[i], w, t.Text)...)
			}
		}
	}
	return widgetBody{rows: rows}
}
