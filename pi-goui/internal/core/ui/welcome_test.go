package ui

import (
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/render"
)

func TestEmptySessionDashboard(t *testing.T) {
	m := testModel(t, `{"app.session.resume":"ctrl+y"}`)
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
	for _, explicit := range []bool{false, true} {
		if explicit {
			m.open("")
		}
		m.document(m.current())
		text := ansi.Strip(m.current().doc.FullText())
		for _, want := range []string{"A quiet place to work.", "ACTIVITY", "TODAY", "WORKTREE", "MODEL USAGE", "TOKEN USAGE", "PROJECT ACTIVITY", "WEEKLY ACTIVITY", "SHORTCUTS", "^L", "Shift+Tab", "^Y", "/hotkeys", "All shortcuts"} {
			if !strings.Contains(text, want) {
				t.Fatalf("missing %q: %s", want, text)
			}
		}
		for _, old := range []string{"All projects ·", "16 weeks · responses", "Quick Actions", "Hourly Activity", "Less ■■■■■ More", "Switch model", "Turns vs. daily average"} {
			if strings.Contains(text, old) {
				t.Fatal("unexpected dashboard section", old)
			}
		}
	}
}

func TestWorktreeDashboardUsesCacheUntilLiveResult(t *testing.T) {
	m := testModel(t, "")
	cwd := m.opts.Cwd
	cached := &render.GitStatus{Branch: "main", Staged: 2, ChangedFiles: 2, LinesKnown: true, AddedLines: 10}
	if err := saveWorktreeStatus(worktreeDiskPath(m.cfg.AgentDir, cwd), cached, time.Now()); err != nil {
		t.Fatal(err)
	}
	warm := New(m.opts, m.cfg)
	t.Cleanup(func() { _ = warm.Close() })
	text := func() string { return ansi.Strip(warm.current().doc.FullText()) }
	if !strings.Contains(text(), "2 changed files · cached") || !strings.Contains(text(), "+10  −0") {
		t.Fatal("Worktree first paint did not use the local snapshot", text())
	}
	live := &render.GitStatus{Branch: "main", LinesKnown: true}
	warm.Update(gitStatusMsg{cwd: cwd, info: live, withLines: true})
	warm.Update(worktreePreviewMsg{cwd: cwd, info: cached}) // A slower disk read may not overwrite live Git.
	if strings.Contains(text(), "cached") || !strings.Contains(text(), "+0  −0") {
		t.Fatal("Worktree remained stale after live result", text())
	}
}

func TestWelcomeWrapsAndScrolls(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 20, Height: 10})
	tab := m.current()
	m.document(tab)
	for _, row := range strings.Split(tab.doc.FullText(), "\n") {
		if ansi.StringWidth(row) > m.mainWidth() {
			t.Fatalf("welcome overflow: %q", row)
		}
	}
	if tab.offset != 0 {
		t.Fatal("welcome should start at the top")
	}
	if _, _, visible := m.latestButton(tab); visible || strings.Contains(ansi.Strip(m.View().Content), "[↓ Latest]") {
		t.Fatal("empty Dashboard exposes transcript-only Latest action")
	}
	m.scroll(tab, 1000)
	if tab.offset == 0 {
		t.Fatal("long welcome cannot scroll")
	}
	if len(tab.state.Items) != 0 {
		t.Fatal("welcome leaked into conversation history")
	}
}
