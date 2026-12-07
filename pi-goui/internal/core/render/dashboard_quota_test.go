package render

import (
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/session"
)

func TestDashboardPlanUsageWidget(t *testing.T) {
	theme := testTheme()
	theme.Warning, theme.Error = "#d75f00", "#d70000"
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	codex, claude, low := 62., 94.4, 4.
	d := Dashboard{Layout: config.DashboardLayout{{ID: "plan-usage"}}, Quotas: []PlanQuota{
		{Label: "Codex", RemainingPercent: &codex, ResetAt: now.Add(84 * time.Hour), Now: now},
		{Label: "Claude", RemainingPercent: &claude, ResetAt: now.Add(62 * time.Hour), Now: now},
		{Label: "Fable\x1b[31m\n", RemainingPercent: &low, ResetAt: now.Add(30 * time.Minute), Now: now},
		{Label: "Unknown"},
	}}
	for _, hidden := range []bool{false, true} {
		layout := config.DashboardLayout{{ID: "plan-usage", Hidden: hidden}}
		doc := Dashboard{Layout: layout, Quotas: d.Quotas}.Document(60, 20, theme)
		if got := strings.Contains(ansi.Strip(doc.FullText()), "PLAN USAGE"); got == hidden {
			t.Fatalf("hidden=%v but shown=%v", hidden, got)
		}
	}
	body := d.quotaWidget(40, theme).rows
	plain := strings.Split(ansi.Strip(strings.Join(body, "\n")), "\n")
	t.Log("\n" + strings.Join(plain, "\n"))
	want := []string{
		"Codex   " + strings.Repeat("━", 13) + strings.Repeat("─", 8) + " 62%  3d12h",
		"Claude  " + strings.Repeat("━", 20) + strings.Repeat("─", 1) + " 94%  2d14h",
		"Fable   " + strings.Repeat("━", 1) + strings.Repeat("─", 20) + "  4%    30m",
		"Unknown " + strings.Repeat("─", 21) + "   —      —",
	}
	if len(plain) != len(want) {
		t.Fatalf("rows: %q", plain)
	}
	for i := range want {
		if plain[i] != want[i] || ansi.StringWidth(plain[i]) != 40 {
			t.Fatalf("row %d:\n%q\n%q", i, plain[i], want[i])
		}
	}
	// A plan that is running out is highlighted; an unknown one is muted and empty.
	if !strings.Contains(body[2], paint("━", theme.Error)) || !strings.Contains(body[2], paint("4%", theme.Error)) || strings.Contains(body[0], paint("62%", theme.Warning)) {
		t.Fatalf("low plan not highlighted: %q", body[2])
	}
	for _, tc := range []struct {
		percent float64
		color   string
	}{{100, ""}, {25.1, ""}, {25, theme.Warning}, {10.1, theme.Warning}, {10, theme.Error}, {0, theme.Error}} {
		if got := quotaAlert(&tc.percent, theme); got != tc.color {
			t.Fatalf("%g%%: alert %q", tc.percent, got)
		}
	}
	if quotaAlert(nil, theme) != "" {
		t.Fatal("unknown plan raised an alert")
	}
	if !strings.Contains(body[3], paint("—", theme.Muted)) || strings.Contains(body[3], "━") {
		t.Fatalf("unknown plan drew a value: %q", body[3])
	}
	// Every width keeps both values and never overflows its column.
	for width := 1; width <= 60; width++ {
		for _, row := range d.quotaWidget(width, theme).rows {
			if ansi.StringWidth(row) > width {
				t.Fatalf("width %d overflow: %q", width, ansi.Strip(row))
			}
		}
		if text := ansi.Strip(strings.Join(d.quotaWidget(width, theme).rows, "")); width >= 12 && (!strings.Contains(text, "62%") || !strings.Contains(text, "3d12h")) {
			t.Fatalf("width %d lost a value: %q", width, text)
		}
	}
	if rows := (Dashboard{}).quotaWidget(40, theme).rows; len(rows) != 1 || ansi.Strip(rows[0]) != "Not signed in to Codex or Claude" {
		t.Fatalf("signed-out state: %q", rows)
	}
}

func TestSidebarPlanUsageStatusRow(t *testing.T) {
	theme := testTheme()
	theme.Warning, theme.Error, theme.Dim = "#d75f00", "#d70000", "#667788"
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	codex, claude, fable := 56., 25., 9.5
	quotas := []PlanQuota{
		{Label: "Codex", Short: "Cx", RemainingPercent: &codex, ResetAt: now.Add(74 * time.Hour), Now: now},
		{Label: "Claude", Short: "Cl", RemainingPercent: &claude, ResetAt: now.Add(45 * time.Hour), Now: now},
		{Label: "Fable", RemainingPercent: &fable, ResetAt: now.Add(45 * time.Hour), Now: now},
		{Label: "Opus"},
	}
	line := PlanUsageLine(quotas, 40, theme)
	// The icon stays left; the plans are right-aligned.
	if got := ansi.Strip(line); got != "󰑐"+strings.Repeat(" ", 11)+"Cx 56%  Cl 25%  Fb 10%  Op —" || ansi.StringWidth(got) != 40 {
		t.Fatalf("status line %q", got)
	}
	// The icon is dim and names muted; a share is plain text, yellow at 25% or
	// less, red at 10% or less, and muted when unknown.
	for _, want := range []string{paint("󰑐", theme.Dim), paint("Cx ", theme.Muted) + paint("56%", theme.Text), paint("25%", theme.Warning), paint("10%", theme.Error), paint("Op ", theme.Muted) + paint("—", theme.Muted)} {
		if !strings.Contains(line, want) {
			t.Fatalf("status line lacks %q in %q", want, line)
		}
	}
	// At exact fit keep two cells. One cell narrower, compact before clipping.
	wide := "󰑐 Cx 56%  Cl 25%  Fb 10%  Op —"
	cutoff := ansi.StringWidth(wide)
	compact := "Cx 56% Cl 25% Fb 10% Op —"
	for width, want := range map[int]string{cutoff: wide, cutoff - 1: "󰑐   " + compact, cutoff - 3: "󰑐 " + compact} {
		if got := ansi.Strip(PlanUsageLine(quotas, width, theme)); got != want {
			t.Fatalf("width %d: got %q, want %q", width, got, want)
		}
	}
	for width := 0; width <= 40; width++ {
		if ansi.StringWidth(PlanUsageLine(quotas, width, theme)) > width {
			t.Fatalf("width %d overflow", width)
		}
	}
	// The row is pinned to the last row. Plan steps above it are divided from
	// it by a separator.
	ctx := SidebarContext{History: []string{"a", "b", "c"}, Todo: make([]session.PlanStep, 4), OpenCount: 3}
	plain, with := SidebarGeometry(30, ctx), SidebarLayout{}
	ctx.Usage = quotas
	with = SidebarGeometry(30, ctx)
	if plain.UsageRow != -1 || with.UsageRow != 29 || with.TodoStart+with.TodoCount != 28 || plain.TodoStart+plain.TodoCount != 30 || with.NewRow != plain.NewRow || with.HistoryStart != plain.HistoryStart {
		t.Fatalf("usage row geometry: %+v / %+v", plain, with)
	}
	raw := strings.Split(Sidebar(session.State{}, make([]SessionRow, 3), theme, 36, 30, ctx), "\n")
	// No background anywhere on the row: hovering never restyles it.
	if !strings.Contains(ansi.Strip(raw[29]), "Cx 56%  Cl 25%  Fb 10%  Op — ") || strings.Contains(raw[29], "\x1b[48;") || len(raw) != 30 {
		t.Fatalf("usage row %q", raw[29])
	}
	if !strings.Contains(ansi.Strip(raw[28]), strings.Repeat("─", 30)) {
		t.Fatalf("missing separator between the steps and the usage row: %q", raw[28])
	}
	checkWidth(t, strings.Join(raw, "\n"), 36)
	// Without steps there is no separator.
	ctx.Todo = nil
	with = SidebarGeometry(30, ctx)
	raw = strings.Split(Sidebar(session.State{}, make([]SessionRow, 3), theme, 36, 30, ctx), "\n")
	if with.UsageRow != 29 || with.TodoCount != 0 || strings.Contains(ansi.Strip(raw[28]), "─") || !strings.Contains(ansi.Strip(raw[29]), "Cx 56%") {
		t.Fatalf("usage row without steps: %+v, %q", with, raw[28])
	}
	// A sidebar too short to keep its navigation drops the row.
	if SidebarGeometry(4, ctx).UsageRow != -1 {
		t.Fatal("tiny sidebar kept the usage row")
	}
	// The detail is exactly as wide as asked (the sidebar's width).
	frame := PlanUsageFrame(quotas, 32, theme)
	text := ansi.Strip(strings.Join(frame, "\n"))
	t.Log("\n" + text)
	for _, want := range []string{"╭", "󰑐 PLAN USAGE", "Codex  ━━━━━━──── 56%   3d2h", "Claude ━━━─────── 25%  1d21h", "Fable  ━───────── 10%  1d21h", "Opus   ──────────   —      —", "╰"} {
		if !strings.Contains(text, want) {
			t.Fatalf("detail lacks %q:\n%s", want, text)
		}
	}
	for _, width := range []int{80, 32, 24, 12, 5} {
		for _, row := range PlanUsageFrame(quotas, width, theme) {
			if w := ansi.StringWidth(row); w != width {
				t.Fatalf("width %d: detail row is %d wide: %q", width, w, ansi.Strip(row))
			}
		}
	}
}
