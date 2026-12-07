package ui

import (
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
)

func TestFullscreenInspectorBlocksHiddenDraft(t *testing.T) {
	m := inspectorFixture(t)
	tab := m.current()
	r := inspectorTarget(t, m)
	m.Update(tea.MouseMotionMsg{X: r.x, Y: r.y})
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: r.x, Y: r.y})
	m.Update(tea.WindowSizeMsg{Width: 59, Height: 30})
	if !m.inspectorFullscreen() {
		t.Fatal("expected fullscreen")
	}
	tab.setValue("/quit")
	if cmd := m.key(tea.KeyPressMsg{Code: tea.KeyEnter}); cmd != nil || tab.editor.Value() != "/quit" {
		t.Fatal("submitted hidden draft")
	}
	press(m, 'x', 0, "x")
	m.Update(tea.PasteMsg{Content: "paste"})
	assertValue(t, tab, "/quit")
	m.Update(tea.WindowSizeMsg{Width: 100, Height: 30})
	press(m, 'x', 0, "x")
	assertValue(t, tab, "/quitx")
	m.Update(tea.WindowSizeMsg{Width: 59, Height: 30})
	press(m, tea.KeyEscape, 0, "")
	if m.inspectorOpen() {
		t.Fatal("escape did not dismiss inspector")
	}
}

func TestInvisibleCompletionDoesNotReplaceSubmission(t *testing.T) {
	for _, height := range []int{7, 8, 30} {
		t.Run(map[int]string{7: "compact", 8: "clipped", 30: "visible"}[height], func(t *testing.T) {
			m := testModel(t, "")
			tab := m.current()
			c, wire := fakeClient(t)
			tab.client = c
			tab.commands = []command{{Name: "zunique1"}, {Name: "zunique2"}, {Name: "zunique3"}}
			tab.setValue("/zuniq")
			m.Update(tea.WindowSizeMsg{Width: 90, Height: height})
			m.completionIndex = 2
			want := "/zuniq"
			if height == 30 {
				want = "/zunique3"
			}
			if strings.Contains(ansi.Strip(m.View().Content), "› /zunique3") != (height == 30) {
				t.Fatal("unexpected fixture geometry")
			}
			commandResult(m.key(tea.KeyPressMsg{Code: tea.KeyEnter}))
			if got := wireRecords(t, wire, 1)[0]["message"]; got != want {
				t.Fatalf("submitted %q, want %q", got, want)
			}
		})
	}
}

func TestProjectTabRespectsBinding(t *testing.T) {
	for _, binding := range []string{`[]`, `["ctrl+y"]`} {
		t.Run(binding, func(t *testing.T) {
			m := testModel(t, `{"tui.input.tab":`+binding+`}`)
			tab := m.current()
			m.openProject(tab, false)
			d := tab.dialogs[0]
			press(m, tea.KeyTab, 0, "")
			if d.project.pathActive {
				t.Fatal("unbound tab switched fields")
			}
			press(m, 'y', tea.ModCtrl, "")
			if d.project.pathActive != (binding != `[]`) {
				t.Fatal("remapped field switch ignored")
			}
		})
	}
}

func TestCompletionQuotesUnicodeWhitespace(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	tab.setValue("@a")
	mention, _ := mentionAt(tab.editor.Value(), tab.editor.CursorOffset())
	path := "a\u00a0b/"
	m.insertFile(tab, mention, command{Name: path, Description: "directory"})
	next, ok := mentionAt(tab.editor.Value(), tab.editor.CursorOffset())
	if !ok || next.query != path {
		t.Fatalf("completed directory lost: %q %v", next.query, ok)
	}
}

func TestProjectMoreRequiresPreviousHover(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	seedProject(t, m, config.Project{Name: "test", Cwd: m.opts.Cwd})
	m.openProjectPicker(tab)
	p := m.projectMenuLayout(tab.dialogs[0])
	x, y := p.x+p.inner, p.y+1
	if !p.onProjectMore(x, y) {
		t.Fatal("fixture misses button")
	}
	m.Update(tea.MouseClickMsg{Button: tea.MouseLeft, X: x + m.mainScreenX(), Y: y})
	if projectPickerOpen(tab) {
		t.Fatal("first click opened an invisible actions button")
	}
}

func TestCompactFilterSharesPaintCursorAndInput(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	d := m.newDialog("model", "Choose model", "")
	d.options = []option{{Label: "red"}, {Label: "green"}}
	tab.dialogs = []*dialog{d}
	m.focus(tab)
	m.Update(tea.WindowSizeMsg{Width: 80, Height: 8})
	p := m.popupGeometry(d)
	if p.framed || p.height < 2 {
		t.Fatal("not a compact popup")
	}
	press(m, 'g', 0, "g")
	v := m.View()
	row := strings.Split(ansi.Strip(v.Content), "\n")[p.y]
	if !strings.Contains(row, "g") || strings.Contains(row, "green") || v.Cursor == nil || v.Cursor.Y != p.y || p.optionY != p.y+1 {
		t.Fatalf("query, cursor and option hit row disagree: %q %+v", row, v.Cursor)
	}
	m.Update(tea.WindowSizeMsg{Width: 80, Height: 6})
	if p := m.popupGeometry(d); p.inputRows != 0 {
		t.Fatal("fixture should only fit the option")
	}
	press(m, 'r', 0, "r")
	m.Update(tea.PasteMsg{Content: "ee"})
	if d.editor.Value() != "g" {
		t.Fatalf("hidden filter consumed input: %q", d.editor.Value())
	}
}
