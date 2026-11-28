package ui

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
)

func TestDashboardActivityLoadsAndPulses(t *testing.T) {
	m := testModel(t, "")
	owner := m.current()
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 45})
	now := time.Date(2026, 4, 30, 12, 0, 0, 0, time.UTC)
	dir := filepath.Join(m.cfg.AgentDir, "sessions", "other-project")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	data := `{"type":"session","cwd":"/elsewhere"}` + "\n" + `{"type":"message","id":"prompt","timestamp":"2026-04-30T10:00:00Z","message":{"role":"user","content":"Hi"}}`
	if err := os.WriteFile(filepath.Join(dir, "saved.jsonl"), []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	cmd := m.requestActivity(now)
	if cmd == nil || m.requestActivity(now) != nil {
		t.Fatal("expected one background scan")
	}
	m.document(owner)
	m.frame = 0
	bright := m.View().Content
	m.frame = 8
	dim := m.View().Content
	if bright == dim || ansi.Strip(bright) != ansi.Strip(dim) || strings.Contains(ansi.Strip(bright), "Loading activity") || strings.Contains(ansi.Strip(bright), "Today: 0") {
		t.Fatal("expected a pulsing placeholder without fabricated counts")
	}
	m.Update(cmd())
	text := ansi.Strip(m.View().Content)
	if !strings.Contains(text, "ACTIVITY") || strings.Contains(text, "Today:") || strings.Contains(text, "26 weeks:") || strings.Contains(text, "Loading activity") {
		t.Fatal(text)
	}
	if m.requestActivity(now.Add(time.Second)) != nil {
		t.Fatal("unnecessary repeat scan")
	}
	hoverChecked := false
	stable := m.View().Content
	m.frame = 0
	if m.View().Content != stable {
		t.Fatal("loaded heatmap continues blinking")
	}
	// The latest day's cell has one prompt. Hover uses a floating
	// frame (not a replacement summary line), with a pointer only on the tile.
	for row := 0; row < owner.doc.LineCount(); row++ {
		for x := 0; x < m.mainWidth(); x++ {
			cell, ok := owner.doc.DashboardActivityAt(row, x)
			if !ok || cell.Count != 1 {
				continue
			}
			y := transcriptTop + row - owner.offset
			m.trackRecentTooltip(x, y)
			if m.pointerShapeAt(x, y) != "pointer" {
				t.Fatal("missing tile pointer")
			}
			hover := ansi.Strip(m.View().Content)
			if !strings.Contains(hover, "│ 2026-04-30 │") || !strings.Contains(hover, "│ 1 turn") || strings.Contains(owner.doc.FullText(), "1 turn") {
				t.Fatal("tooltip is not a floating frame", hover)
			}
			m.trackRecentTooltip(x+1, y)
			if m.pointerShapeAt(x+1, y) != "text" || strings.Contains(ansi.Strip(m.View().Content), "1 turn") {
				t.Fatal("area past the last week retained hover")
			}
			hoverChecked = true
		}
	}
	if !hoverChecked {
		t.Fatal("test day cell not found")
	}
	m.opts.NoSession = true
	if m.requestActivity(now.Add(time.Hour)) != nil {
		t.Fatal("scan in no-session mode")
	}
}
