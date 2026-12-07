package ui

import (
	tea "charm.land/bubbletea/v2"
	"fmt"
	"github.com/charmbracelet/x/ansi"
	"strings"
	"testing"
)

func click(m *Model, x, y int) tea.Cmd {
	return m.mouse(tea.Mouse{Button: tea.MouseLeft, X: x, Y: y})
}

func TestSettingDropdownMatchesPaintAndClick(t *testing.T) {
	for _, width := range []int{24, 52, 120} {
		for n := 2; n <= 6; n++ {
			t.Run(fmt.Sprintf("%d/%d", width, n), func(t *testing.T) {
				m := testModel(t, "")
				m.Update(tea.WindowSizeMsg{Width: width, Height: 36})
				owner := m.current()
				owner.state.Model.Provider, owner.state.Model.ID = "test", "fixture"
				owner.state.Thinking = "level0"
				m.openModelPopup(owner)
				s := &owner.footerHover.settings
				s.levels = nil
				for i := 0; i < n; i++ {
					v := fmt.Sprintf("level%d", i)
					s.levels = append(s.levels, option{Label: v, Value: v})
				}
				r := m.settingRect(owner, false)
				for i := range n {
					before := owner.state.Thinking
					row := strings.Split(ansi.Strip(m.View().Content), "\n")[r.y]
					if got := ansi.Cut(row, r.x, r.x+r.width); !strings.HasPrefix(got, "Thinking") || !strings.HasSuffix(got, before+" ▾") {
						t.Fatalf("setting row %q", got)
					}
					if _, open := m.settingMenu(owner); open {
						t.Fatal("dropdown open before a click")
					}
					click(m, r.x+r.width-1, r.y)
					menu, open := m.settingMenu(owner)
					if !open || menu.count != n || menu.x < 0 || menu.y < 0 || menu.x+menu.width > m.mainWidth() || menu.y+menu.height != r.y {
						t.Fatalf("dropdown geometry %+v", menu)
					}
					lines := strings.Split(ansi.Strip(m.View().Content), "\n")
					if width == 120 && n == 4 && i == 2 {
						box, _, _ := m.footerPopup(owner, "model")
						for _, line := range lines[menu.y : box.y+box.height] {
							t.Log(ansi.Cut(line, box.x, box.x+box.width))
						}
					}
					// Every option is drawn on the row that selects it.
					for j := range n {
						line := ansi.Cut(lines[menu.y+1+j], menu.x, menu.x+menu.width)
						if ansi.StringWidth(lines[menu.y+1+j]) > width || !strings.Contains(line, s.levels[j].Label) || strings.Contains(line, "> ") != (s.levels[j].Value == before) {
							t.Fatalf("option %d: %q", j, line)
						}
					}
					if owner.state.Thinking != before {
						t.Fatal("opening the dropdown changed the level")
					}
					if cmd := click(m, menu.x+2, menu.y+1+i); cmd != nil || owner.state.Thinking != s.levels[i].Value {
						t.Fatalf("draft choice %d did not stage: %q", i, owner.state.Thinking)
					}
					if _, open := m.settingMenu(owner); open || m.footerPopupKind(owner) != "model" {
						t.Fatal("choice must close only the dropdown")
					}
				}
			})
		}
	}
}
func TestSettingBindingsAndUnavailableLevels(t *testing.T) {
	m := testModel(t, `{"tui.editor.cursorLeft":[],"tui.editor.cursorRight":["ctrl+y"]}`)
	owner := m.current()
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	owner.state.Model.ID = "model"
	m.openModelPopup(owner)
	if got := ansi.Strip(m.inputFooter(owner).text); !strings.HasSuffix(got, "model(—)") {
		t.Fatal(got)
	}
	s := &owner.footerHover.settings
	s.levels = []option{{Value: "low", Label: "low"}, {Value: "high", Label: "high"}}
	r := m.settingRect(owner, false)
	inert := func(reason string) {
		t.Helper()
		click(m, r.x, r.y)
		m.sidebarHistory.pointerX, m.sidebarHistory.pointerY = r.x, r.y
		cmd, handled := m.wheelFooterSetting(owner, 1)
		row := strings.Split(ansi.Strip(m.View().Content), "\n")[r.y]
		if _, open := m.settingMenu(owner); open || cmd != nil || !handled || strings.Contains(row, "▾") || m.footerPopupKind(owner) != "model" {
			t.Fatal(reason)
		}
	}
	inert("unknown level is interactive")
	owner.state.Thinking = "low"
	m.key(tea.KeyPressMsg{Code: tea.KeyRight})
	if owner.state.Thinking != "low" {
		t.Fatal("physical right ignored remap")
	}
	m.key(tea.KeyPressMsg{Code: 'y', Mod: tea.ModCtrl})
	if owner.state.Thinking != "high" {
		t.Fatal("remapped right did not step")
	}
	m.key(tea.KeyPressMsg{Code: tea.KeyLeft})
	if owner.state.Thinking != "high" {
		t.Fatal("disabled left stepped")
	}
	s.levels = s.levels[1:]
	inert("single level interactive")
}
func TestSettingLevelsRejectLateModelAndRevision(t *testing.T) {
	m := testModel(t, "")
	owner := m.current()
	owner.client, _ = fakeClient(t)
	owner.footerPinned = true
	owner.footerHover = footerHoverState{kind: "model"}
	owner.state.Model.ID = "a"
	a := m.ensureFooterLevels(owner)().(levelsReply)
	owner.state.Model.ID = "b"
	b := m.ensureFooterLevels(owner)().(levelsReply)
	m.receiveLevels(a)
	s := &owner.footerHover.settings
	if s.ready || s.request != b.request {
		t.Fatal("late model response replaced new lookup")
	}
	owner.revision++
	m.receiveLevels(b)
	if s.ready || s.request != nil {
		t.Fatal("stale revision accepted")
	}
	v := m.ensureFooterLevels(owner)().(levelsReply)
	m.receiveLevels(v)
	if !s.ready || len(s.levels) == 0 || owner.cycle.inflight != 0 {
		t.Fatal("fresh response rejected")
	}
}
func TestSettingWheelStepsAndUnchangedChoiceDoesNotSet(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 36})
	owner := m.current()
	owner.client, _ = fakeClient(t)
	owner.state.Thinking = "low"
	owner.footerPinned = true
	owner.footerHover = footerHoverState{kind: "model", settings: footerSettings{ready: true, levels: []option{{Label: "low", Value: "low"}, {Label: "high", Value: "high"}}}}
	r := m.settingRect(owner, false)
	click(m, r.x, r.y)
	menu, open := m.settingMenu(owner)
	if !open {
		t.Fatal("dropdown did not open")
	}
	// Esc closes the dropdown first, then the picker.
	m.key(tea.KeyPressMsg{Code: tea.KeyEscape})
	if _, open = m.settingMenu(owner); open || m.footerPopupKind(owner) != "model" {
		t.Fatal("Esc did not close only the dropdown")
	}
	click(m, r.x, r.y)
	if cmd := click(m, menu.x+2, menu.y+1); cmd != nil || owner.cycle.inflight != 0 || owner.footerHover.setting {
		t.Fatal("choosing the current level sent a setting")
	}
	// The wheel steps only while the pointer is on the row, and stops at the ends.
	m.sidebarHistory.pointerX, m.sidebarHistory.pointerY = r.x, r.y-1
	if _, handled := m.wheelFooterSetting(owner, 1); handled {
		t.Fatal("wheel outside the row was taken from the model list")
	}
	m.sidebarHistory.pointerY = r.y
	if cmd, handled := m.wheelFooterSetting(owner, -1); cmd != nil || !handled || owner.cycle.inflight != 0 {
		t.Fatal("wheel stepped past the first level")
	}
	cmd, handled := m.wheelFooterSetting(owner, 1)
	if cmd == nil || !handled || !owner.footerHover.setting {
		t.Fatal("wheel did not request the next level")
	}
	if next, _ := m.wheelFooterSetting(owner, 1); next != nil {
		t.Fatal("pending setting accepted another step")
	}
}
