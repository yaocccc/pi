package render

import (
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/session"
)

// Compact nonnegative counts. Promote before rounding would produce 1000
// of the smaller unit; use scientific notation beyond the supported units.
func dashboardNumber(n int64) string {
	if n < 1000 {
		return strconv.FormatInt(n, 10)
	}
	for _, u := range [...]struct {
		scale  int64
		suffix string
	}{{1000, "K"}, {1_000_000, "M"}, {1_000_000_000, "B"}} {
		if n < 1000*u.scale-u.scale/20 {
			tenths := (n + u.scale/20) / (u.scale / 10)
			value := strconv.FormatInt(tenths/10, 10)
			if tenths%10 != 0 {
				value += "." + strconv.FormatInt(tenths%10, 10)
			}
			return value + u.suffix
		}
	}
	return strconv.FormatFloat(float64(n), 'g', 3, 64)
}

func tokenRow(label, value string, w int, t config.Theme) []string {
	color := t.Text
	if value == "—" {
		color = t.Muted
	}
	gap := w - ansi.StringWidth(label) - ansi.StringWidth(value)
	if gap >= 1 {
		return []string{paint(label, t.Muted) + strings.Repeat(" ", gap) + paint(value, color)}
	}
	rows := widgetLines(label, w, t.Muted)
	for _, line := range widgetLines(value, w, color) {
		rows = append(rows, strings.Repeat(" ", max(0, w-ansi.StringWidth(line)))+line)
	}
	return rows
}

func (d Dashboard) tokenWidget(w int, t config.Theme) widgetBody {
	s := d.stats()
	if s == nil {
		return d.missing(w, t)
	}
	var rows []string
	amount := func(label string, n int64, field session.TokenFields) {
		value := "—"
		if s.TokenKnown&field != 0 {
			value = dashboardNumber(n)
		}
		rows = append(rows, tokenRow(label, value, w, t)...)
	}
	amount("Uncached input", s.Input, session.TokenInput)
	amount("Output", s.Output, session.TokenOutput)

	rows = append(rows, "")
	amount("Reused input", s.CacheRead, session.TokenCacheRead)
	const label = "Cache hit"
	if s.CacheHit == nil {
		return widgetBody{rows: append(rows, tokenRow(label, "—", w, t)...)}
	}
	share := *s.CacheHit
	pct := fmt.Sprintf("%.1f%%", 100*share)
	cells := w - len(label) - len(pct) - 2
	if cells < 1 {
		return widgetBody{rows: append(rows, tokenRow(label, pct, w, t)...)}
	}
	filled := int(math.Round(share * float64(cells)))
	if cells > 1 && share > 0 && share < 1 {
		filled = min(cells-1, max(1, filled))
	}
	rail := paint(strings.Repeat("━", filled), t.Accent) + paint(strings.Repeat("─", cells-filled), t.Border)
	rows = append(rows, paint(label, t.Muted)+" "+rail+" "+paint(pct, t.Text))
	return widgetBody{rows: rows}
}
