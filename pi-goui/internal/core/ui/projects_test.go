package ui

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/render"
)

func seedProject(t *testing.T, m *Model, p config.Project) {
	t.Helper()
	list, err := config.AddProject(p)
	if err != nil {
		t.Fatal(err)
	}
	m.projects = list
}

func TestStartupProjectFormOnce(t *testing.T) {
	base := testModel(t, "")
	open := func(want bool) {
		opts := base.opts
		if want {
			opts.Cwd = t.TempDir()
		}
		m := New(opts, base.cfg)
		defer m.Close()
		m.Init()
		tab := m.current()
		if got := len(tab.dialogs) != 0; got != want {
			t.Fatalf("startup prompt = %v, want %v", got, want)
		}
		if want {
			d := tab.dialogs[0]
			if d.project == nil || !d.project.startup || d.projectEditor(false).Value() != filepath.Base(opts.Cwd) || d.projectEditor(true).Value() != render.DisplayPath(m.opts.Cwd) {
				t.Fatal("missing prefilled startup form")
			}
			for _, side := range []string{"left", "right"} {
				m.cfg.SidebarPosition = side
				m.Update(tea.WindowSizeMsg{Width: 120, Height: 32})
				p := m.popupGeometry(d)
				if p.width != 40 || p.height != 11 || p.x != (m.mainWidth()-p.width)/2 || p.y != transcriptTop+(m.transcriptHeight(tab)-p.height)/2 {
					t.Fatalf("startup form not centered with %s sidebar: %+v", side, p)
				}
				view := m.View()
				if !strings.Contains(ansi.Strip(view.Content), "Set up a project") || view.Cursor == nil || view.Cursor.Y != p.y+p.projectFieldRow(false) {
					t.Fatal("missing startup heading or misplaced name cursor")
				}
			}
			press(m, tea.KeyTab, 0, "")
			p := m.popupGeometry(d)
			m.clickProject(tab, d, p.x+4, p.y+p.projectFieldRow(true))
			if len(tab.dialogs) != 1 || d.project.pathActive || strings.Contains(m.View().Content, "Not now") {
				t.Fatal("required startup setup was dismissed or path gained focus")
			}
			d.editor.SetValue("")
			press(m, tea.KeyEscape, 0, "")
			if len(tab.dialogs) != 1 || d.message == "" {
				t.Fatal("empty name bypassed setup")
			}
			d.editor.SetValue("Local")
			press(m, tea.KeyEscape, 0, "")
			if len(tab.dialogs) != 0 || m.projects[m.selectedProject].Name != "Local" || m.projects[m.selectedProject].Cwd != m.opts.Cwd || tab.client != nil {
				t.Fatal("setup did not associate launch directory")
			}
		}
	}
	open(true)
	seedProject(t, base, config.Project{Name: "Other", Cwd: t.TempDir()})
	open(true)
	seedProject(t, base, config.Project{Name: "Local", Cwd: base.opts.Cwd})
	open(false)
}

func TestProjectDeleteHoverAndConfirmation(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	tab.setValue("draft")
	dir := t.TempDir()
	seedProject(t, m, config.Project{Name: "One", Cwd: dir})
	seedProject(t, m, config.Project{Name: "Two", Cwd: m.opts.Cwd})
	m.selectedProject = 1
	request := func(index int) {
		if !projectPickerOpen(tab) {
			m.openProjectPicker(tab)
		}
		p := m.projectMenuLayout(tab.dialogs[0])
		x, y := p.x+p.inner, p.y+1+2*(index-p.start)
		m.Update(tea.MouseMotionMsg{X: x + m.mainScreenX(), Y: y + 1})
		if row := ansi.Strip(m.projectPickerRows(tab.dialogs[0], p)[y-p.y]); !strings.Contains(row, "⋯  │") {
			t.Fatalf("missing name-row Delete on hover: %q", row)
		}
		m.Update(tea.MouseMotionMsg{X: x + m.mainScreenX(), Y: y})
		if strings.Contains(ansi.Strip(m.View().Content), "重命名") || p.onProjectMore(x+1, y) || p.onProjectMore(x-1, y) {
			t.Fatal("hover opened menu or ellipsis padding is clickable")
		}
		m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: y})
		if !strings.Contains(ansi.Strip(m.View().Content), "重命名") {
			t.Fatal("missing menu")
		}
		m.Update(tea.MouseMotionMsg{X: x + m.mainScreenX(), Y: y + 1})
		m.Update(tea.MouseMotionMsg{X: x + m.mainScreenX(), Y: y + 2})
		m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: y + 3})
		if d := tab.dialogs[0]; d.kind != "project-delete" || d.options[0].Label != "删除" || d.options[1].Label != "取消" || d.selected != 1 {
			t.Fatal("missing confirmation")
		}
	}
	request(0)
	press(m, tea.KeyEnter, 0, "")
	if len(m.projects) != 2 || !projectPickerOpen(tab) {
		t.Fatal("default confirmation removed project")
	}
	request(0)
	press(m, tea.KeyUp, 0, "")
	press(m, tea.KeyEnter, 0, "")
	if len(m.projects) != 1 || m.selectedProject != 0 || m.projects[0].Name != "Two" {
		t.Fatal("lost selection after deletion")
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatal("removed directory", err)
	}
	request(0)
	press(m, tea.KeyUp, 0, "")
	press(m, tea.KeyEnter, 0, "")
	saved, err := config.LoadProjects()
	if err != nil || len(saved) != 0 || len(m.projects) != 0 || m.recentDirectory() != m.tabDirectory(tab) || tab.editor.Value() != "draft" {
		t.Fatal("last project deletion corrupted state", err)
	}
}

func TestProjectRenameFromActions(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 32})
	seedProject(t, m, config.Project{Name: "One", Cwd: t.TempDir()})
	seedProject(t, m, config.Project{Name: "Two", Cwd: t.TempDir()})
	original := append([]config.Project(nil), m.projects...)
	tab := m.current()
	m.openProjectPicker(tab)
	p := m.projectMenuLayout(tab.dialogs[0])
	x, y := p.x+p.inner, p.y+3 // second project's trigger
	move := func(x, y int) { m.Update(tea.MouseMotionMsg{X: x + m.mainScreenX(), Y: y}) }
	move(x, y)
	move(p.x+2, p.y+1)
	if tab.dialogs[0].moreProject >= 0 {
		t.Fatal("leftover submenu after pointer left")
	}
	move(x, y)
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: y})
	move(x-2, y+2)
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x - 2, Y: y + 2})
	d := tab.dialogs[0]
	if d.project == nil || d.editor.Value() != "Two" || !strings.Contains(ansi.Strip(m.View().Content), "重命名项目") {
		t.Fatal("missing prefilled rename form")
	}
	d.editor.SetValue("discard")
	press(m, tea.KeyEscape, 0, "")
	if !projectPickerOpen(tab) || m.projects[1] != original[1] {
		t.Fatal("cancel changed the project")
	}
	press(m, tea.KeyDown, 0, "")
	press(m, tea.KeyRight, 0, "")
	press(m, tea.KeyDown, 0, "")
	press(m, tea.KeyEnter, 0, "")
	d = tab.dialogs[0]
	d.editor.SetValue("  ")
	press(m, tea.KeyEnter, 0, "")
	if tab.dialogs[0] != d || d.message == "" {
		t.Fatal("blank name accepted")
	}
	d.editor.SetValue("Updated")
	press(m, tea.KeyEnter, 0, "")
	original[1].Name = "Updated"
	saved, err := config.LoadProjects()
	if err != nil || len(saved) != 2 || saved[0] != original[0] || saved[1] != original[1] || m.projects[1] != saved[1] || m.selectedProject != 0 || !projectPickerOpen(tab) {
		t.Fatal("rename changed selection/order/other metadata", saved, err)
	}
	seedProject(t, m, config.Project{Name: "Third", Cwd: t.TempDir()})
	if _, err := config.RenameProject(1, saved, "stale"); err == nil {
		t.Fatal("stale rename accepted")
	}
}

func TestProjectActionsFitLastVisibleRow(t *testing.T) {
	for _, w := range []int{8, 9, 10, 28} {
		p := popupLayout{x: -30, y: 3, width: w + 4, inner: w, start: 5, count: 4, height: 12}
		i := p.start + p.count - 1
		x, y, width := p.moreRect(i)
		if w < 10 {
			if width != 0 || p.onProjectMore(p.x+w, p.y+7) {
				t.Fatal("invisible actions are reachable")
			}
			continue
		}
		if x <= p.x || x+width >= p.x+p.width || y+len(projectActions) > p.y+p.height-1 {
			t.Fatalf("actions outside picker: %+v", p)
		}
		for n := range projectActions {
			if p.moreActionAt(i, x+width-1, y+n) != n {
				t.Fatal("menu action missed")
			}
		}
	}
}

func TestProjectPinActions(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 32})
	for _, name := range []string{"A", "B", "C", "D"} {
		seedProject(t, m, config.Project{Name: name, Cwd: t.TempDir()})
	}
	original := append([]config.Project(nil), m.projects...)
	m.selectedProject = 1
	tab := m.current()
	m.openProjectPicker(tab)
	d := tab.dialogs[0]
	open := func(index int) {
		t.Helper()
		p := m.projectMenuLayout(d)
		x, y := p.x+p.inner, p.y+1+2*(index-p.start)
		move := func(x, y int) { m.Update(tea.MouseMotionMsg{X: x + m.mainScreenX(), Y: y}) }
		click := func() { m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: y}) }
		move(x, y)
		if d.moreProject >= 0 {
			t.Fatal("hover opened menu")
		}
		click()
		click()
		if d.moreProject >= 0 {
			t.Fatal("second click did not toggle closed")
		}
		click()
		move(p.x-1, p.y)
		if d.moreProject != index {
			t.Fatal("pointer movement dismissed menu")
		}
	}
	pin := func(i int, wantNames, wantPinned string) {
		t.Helper()
		open(i)
		if m.projects[i].Pinned && !strings.Contains(ansi.Strip(m.View().Content), "取消置顶") {
			t.Fatal("missing unpin action")
		}
		press(m, tea.KeyEnter, 0, "")
		loaded, err := config.LoadProjects()
		if err != nil || len(loaded) != len(original) {
			t.Fatal(loaded, err)
		}
		var names, pinned string
		for j, p := range loaded {
			names += p.Name
			if p.Pinned {
				pinned += p.Name
			}
			orig := original[p.Name[0]-'A']
			if p != m.projects[j] || p.LastUsed != orig.LastUsed || p.Cwd != orig.Cwd {
				t.Fatal("lost project metadata", p)
			}
		}
		if names != wantNames || pinned != wantPinned || m.projects[m.selectedProject].Name != "B" {
			t.Fatal(names, pinned, m.selectedProject)
		}
	}
	pin(3, "DABC", "D")
	if _, _, err := config.ToggleProjectPin(3, original); err == nil {
		t.Fatal("accepted stale list")
	}
	pin(2, "DBAC", "DB")
	pin(0, "BDAC", "B")
}

func TestProjectDeletionRejectsStaleSnapshot(t *testing.T) {
	m := testModel(t, "")
	p := config.Project{Name: "Same", Cwd: m.opts.Cwd}
	seedProject(t, m, p)
	stale := m.projects
	seedProject(t, m, p)
	if _, err := config.DeleteProject(0, stale); err == nil {
		t.Fatal("stale delete accepted")
	}
	if saved, err := config.LoadProjects(); err != nil || len(saved) != 2 {
		t.Fatal("concurrent project lost", err)
	}
}

func TestStartupProjectPreference(t *testing.T) {
	m := testModel(t, "")
	a, b := t.TempDir(), t.TempDir()
	seedProject(t, m, config.Project{Name: "First", Cwd: a})
	seedProject(t, m, config.Project{Name: "Second", Cwd: a})
	seedProject(t, m, config.Project{Name: "Other", Cwd: b})
	check := func(cwd string, want int) {
		t.Helper()
		opts := m.opts
		opts.Cwd = cwd
		reopened := New(opts, m.cfg)
		defer reopened.Close()
		if reopened.selectedProject != want {
			t.Fatalf("startup in %s: got %d, want %d", cwd, reopened.selectedProject, want)
		}
	}
	check(a, 1)
	check(t.TempDir(), 2)
	// A different instance appends after this picker's list was loaded.
	if _, err := config.AddProject(config.Project{Name: "Another", Cwd: t.TempDir()}); err != nil {
		t.Fatal(err)
	}
	m.openProjectPicker(m.current())
	m.chooseProject(m.current(), 0)
	check(a, 0)
	check(t.TempDir(), 0)
	check(b, 2)
	if len(m.projects) != 4 || m.projects[3].Name != "Another" {
		t.Fatal("selection lost a concurrently appended project")
	}
	// A legacy list has no recency field; prefer the last matching entry.
	home, err := os.UserHomeDir()
	if err != nil {
		t.Fatal(err)
	}
	legacy := fmt.Sprintf(`[{"name":"First","cwd":%q},{"name":"Second","cwd":%q},{"name":"Other","cwd":%q}]`, a, a, b)
	if err := os.WriteFile(filepath.Join(home, ".pi", "projects.json"), []byte(legacy), 0600); err != nil {
		t.Fatal(err)
	}
	check(a, 1)
	check(t.TempDir(), 2)
}

func TestProjectPickerNavigation(t *testing.T) {
	for _, side := range []string{"left", "right"} {
		m := testModel(t, "")
		m.cfg.SidebarPosition = side
		m.Update(tea.WindowSizeMsg{Width: 120, Height: 24})
		tab := m.current()
		for i := 0; i < 24; i++ {
			seedProject(t, m, config.Project{Name: "Saved", Cwd: "/long/path"})
		}
		m.openProjectPicker(tab)
		d := tab.dialogs[0]
		for i := 0; i < 15; i++ {
			press(m, tea.KeyDown, 0, "")
		}
		p := m.projectMenuLayout(d)
		if p.start == 0 || p.x <= m.sideX() || p.x+p.width >= m.sideX()+m.sidebarWidth() || p.y != m.sidebarLayout().ProjectRow+1 || !strings.Contains(ansi.Strip(m.View().Content), "/long/path") {
			t.Fatalf("invalid dropdown on %s: %+v", side, p)
		}
		m.mouse(tea.Mouse{Button: tea.MouseLeft, X: p.x + 2, Y: p.y + 2})
		if m.selectedProject != p.start || projectPickerOpen(tab) {
			t.Fatal("path row did not select project")
		}
		m.openProjectPicker(tab)
		press(m, tea.KeyEscape, 0, "")
		if len(tab.dialogs) != 0 {
			t.Fatal("escape did not close dropdown")
		}
	}
}

func TestProjectCwdOpensPickerAndRowsHover(t *testing.T) {
	for _, side := range []string{"left", "right"} {
		t.Run(side, func(t *testing.T) {
			m := testModel(t, "")
			m.cfg.SidebarPosition = side
			m.Update(tea.WindowSizeMsg{Width: 120, Height: 24})
			tab := m.current()
			seedProject(t, m, config.Project{Name: "First", Cwd: "/first"})
			seedProject(t, m, config.Project{Name: "Second", Cwd: "/second"})
			layout := m.sidebarLayout()
			x := m.sideX() + 3
			if m.pointerShapeAt(x, layout.ProjectRow+1) != "pointer" {
				t.Fatal("project cwd is not marked clickable")
			}
			m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: layout.ProjectRow + 2})
			if projectPickerOpen(tab) {
				t.Fatal("blank spacer opened the project picker")
			}
			m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: layout.ProjectRow + 1})
			if !projectPickerOpen(tab) {
				t.Fatal("project cwd did not open the picker")
			}
			d := tab.dialogs[0]
			p := m.projectMenuLayout(d)
			move := func(x, y int) {
				m.Update(tea.MouseMotionMsg{X: x + m.mainScreenX(), Y: y})
			}
			checkHover := func(want bool) {
				t.Helper()
				rows := strings.Split(m.View().Content, "\n")
				for y := p.y + 1; y <= p.y+4; y++ {
					row := rows[y]
					selected := y <= p.y+2
					if strings.Contains(row, "\x1b[48;2;57;64;66m") != (selected || want) {
						t.Fatalf("unexpected card background at row %d: %q", y, row)
					}
					x := p.x + m.mainScreenX()
					if strings.Contains(ansi.Cut(ansi.Strip(row), x, x+p.width), "▎") != selected {
						t.Fatal("only the selected project should have a guide on both rows")
					}
				}
			}
			for _, y := range []int{p.y + 3, p.y + 4} {
				move(p.x+2, y)
				checkHover(true)
			}
			move(p.x+2, p.y+1)
			checkHover(false) // Hover must not override the selected project's background.
			move(p.x, p.y)
			checkHover(false)
			if d.selected != 0 {
				t.Fatal("mouse hover changed keyboard focus")
			}
			press(m, tea.KeyDown, 0, "")
			checkHover(true)
			press(m, tea.KeyEnter, 0, "")
			if projectPickerOpen(tab) || m.selectedProject != 1 {
				t.Fatal("keyboard selection did not work after hover")
			}
		})
	}
}

func TestProjectRecentsScope(t *testing.T) {
	for _, draft := range []string{"", "unfinished work"} {
		m := testModel(t, "")
		m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
		tab := m.current()
		base, project := tab.state.Cwd, t.TempDir()
		dir := filepath.Join(m.cfg.AgentDir, "sessions", "test")
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		for name, cwd := range map[string]string{"local": base, "remote": project} {
			header := fmt.Sprintf("{\"type\":\"session\",\"id\":%q,\"cwd\":%q}\n", name, cwd)
			if err := os.WriteFile(filepath.Join(dir, name+".jsonl"), []byte(header), 0600); err != nil {
				t.Fatal(err)
			}
		}
		now := time.Now()
		m.applyHistoryList(m.requestSidebarHistory(now)().(sidebarHistoryMsg))
		if h := m.sidebarContext().History; len(h) != 1 || h[0] != "local" {
			t.Fatalf("fallback history: %v", h)
		}
		stale := m.requestSidebarHistory(now.Add(time.Minute))().(sidebarHistoryMsg)
		m.sidebarHistory.tooltip = &sidebarTooltip{}
		m.sidebarHistory.offset = 4
		tab.editor.SetValue(draft)
		seedProject(t, m, config.Project{Name: "Local", Cwd: base})
		seedProject(t, m, config.Project{Name: "Other", Cwd: project})
		m.openProjectPicker(tab)
		cmd := m.chooseProject(tab, 1)
		if m.sidebarHistory.cwd != project || !m.sidebarHistory.pending || m.sidebarHistory.tooltip != nil || m.sidebarHistory.offset != 0 || m.current() != tab || tab.state.Cwd != base {
			t.Fatal("switch failed to isolate history from active tab")
		}
		m.applyHistoryList(stale)
		if len(m.sidebarContext().History) != 0 || !m.sidebarHistory.pending {
			t.Fatal("old scan leaked after project switch")
		}
		runProjectCommands(m, cmd)
		if h := m.sidebarContext().History; len(h) != 1 || h[0] != "remote" {
			t.Fatalf("selected history: %v", h)
		}
		m.Update(m.listSessions(tab, false)())
		local := false
		for _, opt := range m.filtered(tab.dialogs[0]) {
			if opt.Value == filepath.Join(dir, "remote.jsonl") {
				t.Fatal("session selector leaked project history")
			}
			local = local || opt.Value == filepath.Join(dir, "local.jsonl")
		}
		if !local {
			t.Fatal("session selector lost the active tab's directory")
		}
		tab.dialogs = nil
		m.mouse(tea.Mouse{Button: tea.MouseLeft, X: m.sideX() + 3, Y: m.sidebarLayout().HistoryStart})
		if m.current().state.Cwd != project || m.current().state.File != filepath.Join(dir, "remote.jsonl") || (draft != "" && (len(m.tabs) != 2 || tab.editor.Value() != draft)) || (draft == "" && len(m.tabs) != 1) {
			t.Fatal("recent opened in wrong directory or displaced draft")
		}
	}
}

func runProjectCommands(m *Model, cmd tea.Cmd) {
	if cmd == nil {
		return
	}
	switch v := cmd().(type) {
	case tea.BatchMsg:
		for _, c := range v {
			runProjectCommands(m, c)
		}
	case sidebarHistoryMsg:
		m.applyHistoryList(v)
	}
}

func TestProjectDialogPaneAndCursor(t *testing.T) {
	for _, tc := range []struct {
		side  string
		width int
	}{{"left", 120}, {"right", 120}, {"hidden", 80}} {
		t.Run(tc.side, func(t *testing.T) {
			m := testModel(t, "")
			m.cfg.SidebarPosition = tc.side
			m.Update(tea.WindowSizeMsg{Width: tc.width, Height: 22})
			tab := m.current()
			paneX, paneWidth := 0, m.mainWidth()
			if tc.side != "hidden" {
				paneX, paneWidth = m.sideX(), m.sidebarWidth()
			} else if m.sidebarWidth() != 0 {
				t.Fatal("test requires hidden sidebar")
			}
			click := func(x, y int) {
				m.Update(tea.MouseClickMsg{Button: tea.MouseLeft, X: x + m.mainScreenX(), Y: y})
			}
			assertPane := func(p popupLayout) {
				t.Helper()
				if p.x <= paneX || p.x+p.width >= paneX+paneWidth {
					t.Fatalf("popup not inset in pane [%d,%d): %+v", paneX, paneX+paneWidth, p)
				}
			}
			_, handled := m.slash(tab, "/project")
			if !handled || !projectPickerOpen(tab) {
				t.Fatal("/project did not open picker")
			}
			picker := m.projectMenuLayout(tab.dialogs[0])
			assertPane(picker)
			if m.View().Cursor != nil {
				t.Fatal("picker shows an input cursor")
			}
			click(picker.x-1, picker.y)
			if projectPickerOpen(tab) {
				t.Fatal("outside click did not dismiss picker")
			}
			m.slash(tab, "/project")
			click(picker.x+3, picker.y+2)
			if len(tab.dialogs) != 1 || tab.dialogs[0].project == nil {
				t.Fatal("could not open Add Project by mouse")
			}
			d := tab.dialogs[0]
			p := m.popupGeometry(d)
			assertPane(p)
			for _, path := range []bool{false, true} {
				y := p.y + p.projectFieldRow(path)
				click(p.x+2, y)
				view := m.View()
				x := p.x + m.mainScreenX()
				if view.Cursor == nil || view.Cursor.Y != y || view.Cursor.X < x+1 || view.Cursor.X >= x+p.width-1 {
					t.Fatalf("field %v cursor not in sidebar form: %+v", path, view.Cursor)
				}
				rows := strings.Split(view.Content, "\n")
				label := "Name"
				if path {
					label = "Path"
				}
				if !strings.Contains(rows[y-1], m.paint(label, m.cfg.Theme.Text)) ||
					strings.ContainsAny(ansi.Cut(ansi.Strip(rows[y-1]), x, x+p.width), "›>") {
					t.Fatalf("%s focus should use normal text color without a marker", label)
				}
				field := ansi.Strip(rows[y])
				if !strings.HasPrefix(ansi.Cut(field, x, x+p.width), "│") || !strings.Contains(rows[y], "\x1b[4m") || !strings.Contains(rows[y], "\x1b[24m") {
					t.Fatalf("form field not painted under cursor: %q", field)
				}
			}
			if d.editor.Value() != render.DisplayPath(m.opts.Cwd) {
				t.Fatal("narrow form changed the underlying path")
			}
			if m.pointerShapeAt(p.x+4, p.y+7) != "pointer" {
				t.Fatal("form action has no pointer affordance")
			}
			click(p.x+4+len(projectAdd)+2, p.y+7)
			if projectDialogOpen(tab) {
				t.Fatal("Back click did not dismiss form")
			}
		})
	}
}

func TestSidebarProjectCreation(t *testing.T) {
	home := t.TempDir()
	// This flow uses both chords to navigate between fields.
	m := testModel(t, `{"tui.input.tab":["tab","shift+tab"]}`)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 40})
	tab := m.current()
	m.opts.Cwd = home
	tab.state.Cwd = t.TempDir() // Active session and launch directories differ.
	tab.editor.SetValue("keep draft")
	l := m.sidebarLayout()
	start := 0
	click := func(x, y int) { m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: y}) }
	x := m.sideX() + 2 + start
	click(x-1, l.ProjectRow)
	if len(tab.dialogs) != 0 {
		t.Fatal("padding opened form")
	}
	add := func() {
		click(x, l.ProjectRow)
		if !projectPickerOpen(tab) || !strings.Contains(ansi.Strip(m.View().Content), "+ Add Project…") {
			t.Fatal("missing project dropdown")
		}
		menu := m.projectMenuLayout(tab.dialogs[0])
		click(menu.x+3, menu.y+2+2*menu.count)
	}
	add()
	if len(tab.dialogs) != 1 {
		t.Fatal("form did not open")
	}
	d := tab.dialogs[0]
	enter := func() { press(m, tea.KeyEnter, 0, "") }
	view := ansi.Strip(m.View().Content)
	for _, text := range []string{"Name", "Path", "┌──", "~", "+ Add", "Close", "Tab next · Esc close"} {
		if !strings.Contains(view, text) {
			t.Fatalf("missing %q in project form: %s", text, view)
		}
	}
	d.editor.SetValue("  ")
	enter()
	if !strings.Contains(d.message, "required") {
		t.Fatal("blank name accepted")
	}
	d.editor.SetValue(" Demo ")
	press(m, tea.KeyTab, 0, "")
	if d.editor.Value() != "~" {
		t.Fatal("cwd not initialized to launch directory")
	}
	p := m.popupGeometry(d)
	click(p.x+4+len(projectAdd)+2, p.y+7)
	file := filepath.Join(home, ".pi", "projects.json")
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("cancel wrote data", err)
	}
	add()
	d = tab.dialogs[0]
	d.editor.SetValue("Demo")
	click(p.x+2, p.y+p.projectFieldRow(true))
	d.editor.SetValue(filepath.Join(home, "missing"))
	enter()
	if len(tab.dialogs) != 1 || !strings.Contains(d.message, "Root directory:") || d.projectEditor(false).Value() != "Demo" {
		t.Fatal("invalid path lost the form")
	}
	click(p.x+2, p.y+p.projectFieldRow(false))
	if d.editor.Value() != "Demo" {
		t.Fatal("click did not refocus name")
	}
	press(m, tea.KeyTab, tea.ModShift, "")
	d.editor.SetValue("~")
	click(p.x+4, p.y+7)
	if len(tab.dialogs) != 0 || len(m.projects) != 1 || m.projects[0].Cwd != home || m.sidebarHistory.cwd != home || !m.sidebarHistory.pending {
		t.Fatalf("project not saved: %+v", m.projects)
	}
	if _, err := os.Stat(file); err != nil {
		t.Fatal(err)
	}
	rows := strings.Split(ansi.Strip(m.View().Content), "\n")
	if !strings.Contains(rows[l.ProjectRow], "󰉖 Demo") || !strings.Contains(rows[l.ProjectRow], "1 ⌄") || !strings.Contains(rows[l.ProjectRow+1], "~") {
		t.Fatal("project header or list missing")
	}
	click(x, l.ProjectRow)
	enter()
	if len(m.tabs) != 1 || m.current() != tab || tab.editor.Value() != "keep draft" || m.tabDirectory(tab) == home || len(tab.dialogs) != 0 {
		t.Fatal("project changed session")
	}
	reopened := New(m.opts, m.cfg)
	defer reopened.Close()
	if len(reopened.projects) != 1 || reopened.projects[0] != m.projects[0] {
		t.Fatal("project did not survive restart")
	}
}
