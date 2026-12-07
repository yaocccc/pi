package ui

import (
	"errors"
	"runtime"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/render"
)

// newRowSpan is the screen column range [start, end) of action on the
// + New session row, in main-relative coordinates.
func newRowSpan(t *testing.T, m *Model, action string) (int, int) {
	t.Helper()
	start, width := m.sidebarContentBounds()
	first, end := -1, -1
	for i := 0; i < width; i++ {
		if render.SidebarNewHit(width, i) == action {
			if first < 0 {
				first = i
			}
			end = i + 1
		}
	}
	if first < 0 {
		t.Fatalf("%s not on the New session row within %d columns", action, width)
	}
	return start + first, start + end
}

func TestNewRowActions(t *testing.T) {
	for _, side := range []string{"left", "right"} {
		t.Run(side, func(t *testing.T) {
			m := testModel(t, "")
			m.cfg.SidebarPosition = side
			m.width, m.height = 120, 35
			project := t.TempDir()
			m.projects = []config.Project{{Name: "Selected", Cwd: project}}
			m.selectedProject = 0
			layout := m.sidebarLayout()
			if layout.ProjectRow != 0 || layout.NewRow < 0 {
				t.Fatalf("unexpected layout %+v", layout)
			}
			row := layout.NewRow
			chatStart, chatEnd := newRowSpan(t, m, "chat")
			moreStart, moreEnd := newRowSpan(t, m, "more")
			contentX, contentWidth := m.sidebarContentBounds()
			if chatStart != contentX || moreEnd != contentX+contentWidth || chatEnd != moreStart {
				t.Fatalf("chat [%d,%d) more [%d,%d) in content [%d,%d)", chatStart, chatEnd, moreStart, moreEnd, contentX, contentX+contentWidth)
			}
			screen := func() []string { return strings.Split(m.View().Content, "\n") }
			rowText := func() string {
				return ansi.Cut(ansi.Strip(screen()[row]), contentX+m.mainScreenX(), contentX+contentWidth+m.mainScreenX())
			}
			move := func(x, y int) { m.Update(tea.MouseMotionMsg{X: x + m.mainScreenX(), Y: y}) }
			click := func(x, y int) { m.Update(tea.MouseClickMsg{Button: tea.MouseLeft, X: x + m.mainScreenX(), Y: y}) }
			menuShown := func() bool { return strings.Contains(ansi.Strip(m.View().Content), "+ >_") }
			// At rest the row has no ⋯; padding is inert.
			move(m.sideX()+m.mainScreenX()+m.sidebarWidth()/2, m.height-3)
			resting := screen()[row]
			if got := rowText(); !strings.Contains(got, "+ New session") || strings.Contains(got, "⋯") || menuShown() {
				t.Fatalf("resting row %q", got)
			}
			for _, padding := range []int{contentX - 1, contentX + contentWidth} {
				if m.pointerShapeAt(padding, row) == "pointer" {
					t.Fatal("sidebar padding became clickable")
				}
			}
			// Hovering the label changes nothing; only nearing the end reveals ⋯,
			// and neither hover opens the menu or paints a background.
			for _, x := range []int{chatStart, chatEnd - 1} {
				move(x, row)
				if m.pointerShapeAt(x, row) != "pointer" || m.sidebarContext().NewHover != "chat" || screen()[row] != resting {
					t.Fatalf("chat hover at %d changed the row %q", x, rowText())
				}
			}
			for _, x := range []int{moreStart, moreEnd - 1} {
				move(x, row)
				got := screen()[row]
				if m.pointerShapeAt(x, row) != "pointer" || m.sidebarContext().NewHover != "more" || !strings.HasSuffix(strings.TrimRight(rowText(), " "), "⋯") || strings.Contains(got, "\x1b[48;") || menuShown() || m.newMenu.open {
					t.Fatalf("more hover at %d: row %q, menu %v", x, rowText(), m.newMenu.open)
				}
			}
			// A dialog suppresses the ⋯ and the menu.
			chat := m.current()
			chat.dialogs = []*dialog{m.newDialog("close", "Confirm?", "")}
			move(moreStart, row)
			if m.sidebarContext().NewHover != "" || strings.Contains(rowText(), "⋯") {
				t.Fatal("⋯ shown behind a dialog")
			}
			chat.dialogs = nil
			openMenu := func() newMenuBox {
				t.Helper()
				move(moreEnd-1, row)
				click(moreEnd-1, row)
				box, ok := m.newMenuGeometry()
				if !ok || !menuShown() {
					t.Fatal("clicking ⋯ did not open the menu")
				}
				return box
			}
			tabs := len(m.tabs)
			box := openMenu()
			// The menu is its own framed popup beside the row: the row keeps
			// its label and ⋯, and the menu stays inside the sidebar, clear
			// of the divider.
			rows := screen()
			if got := rowText(); !strings.Contains(got, "+ New session") || !strings.HasSuffix(strings.TrimRight(got, " "), "⋯") || strings.Contains(got, ">_") || box.y == row || box.y+box.height-1 == row {
				t.Fatalf("menu replaced the row %q (box %+v)", got, box)
			}
			if box.x < m.sideX() || box.x+box.width > m.sideX()+m.sidebarWidth() || (side == "left" && box.x+box.width > -1) || (side == "right" && box.x <= m.sideX()) {
				t.Fatalf("menu %+v leaves the sidebar content or covers its divider", box)
			}
			item := ansi.Strip(rows[box.y+1])
			if got := ansi.Cut(item, box.x+m.mainScreenX(), box.x+box.width+m.mainScreenX()); got != "│ + >_ │" {
				t.Fatalf("menu item row %q", got)
			}
			// Esc closes it without starting a shell.
			press(m, tea.KeyEscape, 0, "")
			if menuShown() || m.newMenu.open || len(m.tabs) != tabs {
				t.Fatal("Esc did not close the menu, or started a shell")
			}
			// A click outside closes it and does not reach the row below it.
			openMenu()
			click(chatStart, row)
			if menuShown() || len(m.tabs) != tabs || m.current() != chat || chat.explicitNew {
				t.Fatal("outside click did not close the menu or passed through")
			}
			box = openMenu()
			click(box.x, box.y) // The frame is inert but keeps the menu.
			if !m.newMenu.open || len(m.tabs) != tabs {
				t.Fatal("frame click closed the menu or acted")
			}
			// Switching tabs or opening a dialog closes it for good.
			m.Update(tea.WindowSizeMsg{Width: 121, Height: 35})
			if m.newMenu.open || menuShown() {
				t.Fatal("resize kept the menu")
			}
			m.Update(tea.WindowSizeMsg{Width: 120, Height: 35})
			openMenu()
			chat.dialogs = []*dialog{m.newDialog("close", "Confirm?", "")}
			m.Update(tea.MouseMotionMsg{X: 0, Y: 0})
			chat.dialogs = nil
			if m.newMenu.open || menuShown() {
				t.Fatal("menu reappeared after a dialog")
			}
			// The item is hoverable and opens the terminal.
			box = openMenu()
			move(box.x+2, box.y+1)
			if strings.Contains(rowText(), "⋯") || !menuShown() {
				t.Fatal("moving into the menu must hide the row's ⋯ without dismissing the menu")
			}
			if m.pointerShapeAt(box.x+2, box.y+1) != "pointer" || m.pointerShapeAt(box.x, box.y) == "pointer" {
				t.Fatal("menu item pointer shape")
			}
			click(box.x+2, box.y+1)
			shell := m.current()
			if shell.terminal == nil || m.newMenu.open || m.tabDirectory(shell) != project || len(m.sidebarOpenTabs()) != 1 || len(m.sidebarRecentEntries()) != 0 {
				t.Fatal("terminal not an independent active instance in the selected project")
			}
			if shell.client != nil || shell.draftOnly() || m.beginCycle(shell, nil) != nil || m.pollSession(shell, time.Now(), true) != nil {
				t.Fatal("terminal entered agent lifecycle")
			}
			m.sessionDialog(chat, nil)
			if len(chat.dialogs[0].options) != 0 {
				t.Fatal("terminal appeared in Agent resume selector")
			}
			chat.dialogs = nil
			// A menu opened on one tab closes when another becomes current.
			openMenu()
			m.activate(0)
			if m.newMenuActive() || menuShown() {
				t.Fatal("tab switch kept the menu")
			}
			// The chat part opens (or reuses) the local New session draft,
			// even without a preceding motion.
			m.sidebarHistory.pointerKnown = false
			click(chatStart, row)
			if c := m.current(); c.terminal != nil || !c.draftOnly() || !c.explicitNew {
				t.Fatal("chat part did not open a New session draft")
			}
			// Closing a terminal never asks, even when confirmation is requested.
			for _, confirm := range []bool{false, true} {
				m.openTerminal()
				live := m.current()
				m.requestCloseSession(live, confirm)
				if len(live.dialogs) != 0 || m.byID(live.id) != nil || !live.terminal.cancelled.Load() {
					t.Fatalf("confirm=%v: terminal close asked or kept the tab", confirm)
				}
			}
			m.closeSession(shell)
			if m.byID(shell.id) != nil || !shell.terminal.cancelled.Load() || m.current().terminal != nil {
				t.Fatal("closing terminal changed its sibling")
			}
		})
	}
}

// Without room below the row the menu opens above it, never off screen.
func TestNewMenuPlacement(t *testing.T) {
	for _, side := range []string{"left", "right"} {
		m := testModel(t, "")
		m.cfg.SidebarPosition = side
		m.width, m.height = 120, 20
		layout := m.sidebarLayout()
		below, ok := m.placeNewMenu(layout)
		if !ok || below.y != layout.NewRow+1 {
			t.Fatalf("%s: menu %+v below row %d", side, below, layout.NewRow)
		}
		layout.NewRow = m.height - 2
		above, ok := m.placeNewMenu(layout)
		if !ok || above.y != layout.NewRow-above.height || above.x != below.x {
			t.Fatalf("%s: menu %+v above row %d", side, above, layout.NewRow)
		}
		layout.NewRow = -1
		if _, ok := m.placeNewMenu(layout); ok {
			t.Fatalf("%s: menu placed without its row", side)
		}
	}
}

func TestTerminalKeepsScreenAcrossTabSwitch(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("PTY backend unavailable")
	}
	m := testModel(t, "")
	m.width, m.height = 120, 32
	t.Setenv("SHELL", "/bin/sh")
	t.Setenv("ENV", "")
	t.Setenv("PS1", "test$ ")
	chat := m.current()
	chat.setValue("keep my draft")
	chat.explicitNew = true
	start := m.openTerminal()
	shell := m.current()
	v := start().(terminalStartMsg)
	if v.err != nil {
		t.Fatal(v.err)
	}
	next := m.terminalStarted(v)
	m.Update(tea.PasteMsg{Content: "printf 'terminal-%s\\n' isolated"})
	press(m, tea.KeyEnter, 0, "")
	m.activate(0)
	deadline := time.After(5 * time.Second)
	for !strings.Contains(ansi.Strip(shell.terminal.screen), "terminal-isolated") {
		out := make(chan tea.Msg, 1)
		go func(cmd tea.Cmd) { out <- cmd() }(next)
		select {
		case result := <-out:
			next = m.terminalUpdated(result.(terminalFrameMsg))
			if next == nil {
				t.Fatal("shell exited early")
			}
		case <-deadline:
			t.Fatalf("shell did not print output: %q", shell.terminal.screen)
		}
	}
	if m.current() != chat || chat.editor.Value() != "keep my draft" || strings.Contains(ansi.Strip(m.View().Content), "terminal-isolated") {
		t.Fatal("background output affected chat")
	}
	m.stepSidebarSession(1)
	if m.current() != shell || !strings.Contains(ansi.Strip(m.View().Content), "terminal-isolated") || shell.editor.Value() != "" {
		t.Fatal("terminal screen or routing lost on switch")
	}
	m.openRecent(actionFile(t, "other"))
	if m.current() == shell || m.byID(shell.id) != shell {
		t.Fatal("history replaced a live terminal")
	}
	// Closing an active shell needs no confirmation, and the resulting command,
	// not a future global shutdown, must release its PTY.
	runClose := m.requestCloseSession(shell, false)
	if len(shell.dialogs) != 0 {
		t.Fatal("closing a live terminal asked for confirmation")
	}
	var run func(tea.Cmd)
	run = func(cmd tea.Cmd) {
		if cmd != nil {
			if batch, ok := cmd().(tea.BatchMsg); ok {
				for _, sub := range batch {
					run(sub)
				}
			}
		}
	}
	run(runClose)
	if m.byID(shell.id) != nil {
		t.Fatal("close kept terminal tab")
	}
	for running := true; running; {
		select {
		case _, running = <-v.session.Updates():
		case <-deadline:
			t.Fatal("close left PTY running")
		}
	}
	if m.terminalUpdated(terminalFrameMsg{id: shell.id, session: v.session, screen: "late"}) != nil {
		t.Fatal("closed terminal accepted late output")
	}
}

func TestUnavailableTerminalDoesNotBecomeAgent(t *testing.T) {
	m := testModel(t, `{"app.session.next":["ctrl+c"]}`)
	m.width, m.height = 120, 32
	m.current().explicitNew = true
	m.openTerminal()
	shell := m.current()
	press(m, 'c', tea.ModCtrl, "")
	if m.current() != shell {
		t.Fatal("a remapped app key captured shell interrupt")
	}
	m.Update(terminalStartMsg{id: shell.id, err: errors.New("PTY is unsupported")})
	m.Update(tea.PasteMsg{Content: "no fallback"})
	press(m, tea.KeyEnter, 0, "")
	if !strings.Contains(ansi.Strip(m.View().Content), "Terminal unavailable: PTY is unsupported") || shell.editor.Value() != "" || shell.client != nil || !shell.terminal.ended {
		t.Fatal("failed terminal launched or edited an Agent session")
	}
}

func TestCloseBeforeTerminalStart(t *testing.T) {
	m := testModel(t, "")
	cmd := m.openTerminal()
	t1 := m.current()
	m.closeSession(t1)
	v := cmd().(terminalStartMsg)
	if v.session != nil || v.err == nil || m.terminalStarted(v) != nil {
		t.Fatal("removed tab launched a shell")
	}
}
