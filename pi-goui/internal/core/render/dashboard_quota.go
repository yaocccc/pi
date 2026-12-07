package render

import (
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	frames "pi-goui/internal/core/render/frame"
)

// PlanQuota contains presentation data only. The caller gates OAuth eligibility
// and supplies Now; rendering never reads the clock, credentials or network.
type PlanQuota struct {
	Label            string
	Short            string // Compact name for the sidebar status line; derived when empty.
	RemainingPercent *float64
	ResetAt          time.Time
	Credits          *float64
	UnlimitedCredits bool
	Now              time.Time
}

// quotaAlert is the color for a plan that is running out: the warning color at
// 25% remaining or less, the error color at 10% or less. Otherwise it is empty.
func quotaAlert(value *float64, t config.Theme) string {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) {
		return ""
	}
	switch {
	case *value <= 10:
		return t.Error
	case *value <= 25:
		return t.Warning
	}
	return ""
}

// planShort is a two-letter name such as "Fb" for "Fable": the initial and the
// first consonant after it.
func planShort(q *PlanQuota) string {
	if s := oneLine(q.Short); s != "" {
		return s
	}
	letters := []rune(oneLine(q.Label))
	if len(letters) < 2 {
		return string(letters)
	}
	for _, r := range letters[1:] {
		if !strings.ContainsRune("aeiouAEIOU -_.", r) {
			return string(letters[0]) + strings.ToLower(string(r))
		}
	}
	return string(letters[:2])
}

// PlanUsageLine is the one-row sidebar summary: the icon on the left and the
// plans right-aligned. Prefer two cells between plans, or one on narrow rows.
func PlanUsageLine(quotas []PlanQuota, width int, t config.Theme) string {
	const icon = "󰑐"
	parts := make([]string, len(quotas))
	for i := range quotas {
		q := &quotas[i]
		color := t.Text
		if alert := quotaAlert(q.RemainingPercent, t); alert != "" {
			color = alert
		} else if quotaPercent(q.RemainingPercent) == "—" {
			color = t.Muted
		}
		parts[i] = paint(planShort(q)+" ", t.Muted) + paint(quotaPercent(q.RemainingPercent), color)
	}
	dim := t.Dim
	if dim == "" {
		dim = t.Muted
	}
	items := strings.Join(parts, "  ")
	available := width - ansi.StringWidth(icon)
	if len(parts) > 1 && ansi.StringWidth(items)+1 > available { // Keep a cell after the icon.
		items = strings.Join(parts, " ")
	}
	gap := available - ansi.StringWidth(items)
	if gap < 1 { // Too narrow to align: keep the leading plans.
		return fit(paint(icon, dim)+" "+items, width)
	}
	return paint(icon, dim) + strings.Repeat(" ", gap) + items
}

// PlanUsageFrame is the framed detail shown for the sidebar summary: a title
// and the dashboard widget's rows at exactly the given outer width.
func PlanUsageFrame(quotas []PlanQuota, width int, t config.Theme) []string {
	width = max(5, width)
	inner := width - 4
	content := []string{"\x1b[1m" + paint(fit("󰑐 PLAN USAGE", inner), t.Text) + "\x1b[22m", ""}
	content = append(content, Dashboard{Quotas: quotas}.quotaWidget(inner, t).rows...)
	rows := []string{"╭" + strings.Repeat("─", width-2) + "╮"}
	for _, line := range content {
		line = fit(line, inner)
		rows = append(rows, "│ "+line+strings.Repeat(" ", inner-ansi.StringWidth(line))+" │")
	}
	rows = append(rows, "╰"+strings.Repeat("─", width-2)+"╯")
	return frames.Gradient("sidebar", rows, width, t)
}

// quotaWidget lists each signed-in subscription as name, rail, remaining
// share and time to reset, in columns shared by every row.
func (d Dashboard) quotaWidget(w int, t config.Theme) widgetBody {
	w = max(1, w)
	if len(d.Quotas) == 0 {
		return widgetBody{rows: widgetLines("Not signed in to Codex or Claude", w, t.Muted)}
	}
	type row struct{ label, share, reset string }
	items := make([]row, len(d.Quotas))
	labelWidth, shareWidth, resetWidth := 0, 0, 0
	for i := range d.Quotas {
		q := &d.Quotas[i]
		items[i] = row{oneLine(q.Label), quotaPercent(q.RemainingPercent), quotaCountdown(q)}
		labelWidth = max(labelWidth, ansi.StringWidth(items[i].label))
		shareWidth = max(shareWidth, ansi.StringWidth(items[i].share))
		resetWidth = max(resetWidth, ansi.StringWidth(items[i].reset))
	}
	// Long names give way to the rail, but keep at least eight cells.
	fixed := shareWidth + resetWidth + 4 // gutters: one after the name and rail, two before the reset
	labelWidth = min(labelWidth, max(min(labelWidth, 8), w-fixed-8))
	cells := w - labelWidth - fixed
	var rows []string
	for i, item := range items {
		value := d.Quotas[i].RemainingPercent
		known := value != nil && !math.IsNaN(*value) && !math.IsInf(*value, 0)
		accent, shareColor := t.Accent, t.Text
		if alert := quotaAlert(value, t); alert != "" {
			accent, shareColor = alert, alert
		} else if !known {
			shareColor = t.Muted
		}
		if cells < 3 { // No room for a rail: keep the name and both values.
			rows = append(rows, tokenRow(item.label, item.share+" "+item.reset, w, t)...)
			continue
		}
		label := ansi.Truncate(item.label, labelWidth, "…")
		filled := 0
		if known && *value > 0 {
			filled = min(cells, max(1, int(math.Round(float64(cells)*min(100.0, *value)/100))))
		}
		rows = append(rows, paint(label, t.Text)+strings.Repeat(" ", labelWidth-ansi.StringWidth(label)+1)+
			paint(strings.Repeat("━", filled), accent)+paint(strings.Repeat("─", cells-filled), t.Border)+
			strings.Repeat(" ", shareWidth-ansi.StringWidth(item.share)+1)+paint(item.share, shareColor)+
			strings.Repeat(" ", resetWidth-ansi.StringWidth(item.reset)+2)+paint(item.reset, t.Muted))
	}
	return widgetBody{rows: rows}
}

func quotaPercent(value *float64) string {
	if value == nil || math.IsNaN(*value) || math.IsInf(*value, 0) {
		return "—"
	}
	return fmt.Sprintf("%.0f%%", min(100.0, max(0.0, *value)))
}
func quotaCountdown(q *PlanQuota) string {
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
func quotaCredits(q *PlanQuota) string {
	if q.UnlimitedCredits {
		return "unlimited"
	}
	if q.Credits == nil || math.IsNaN(*q.Credits) || math.IsInf(*q.Credits, 0) || *q.Credits < 0 {
		return "—"
	}
	return strconv.FormatFloat(math.Floor(*q.Credits), 'f', 0, 64)
}
