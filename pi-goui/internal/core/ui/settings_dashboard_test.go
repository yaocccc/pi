package ui

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/render"
)

func openDashboardSettingsForTest(t *testing.T, m *Model) *dialog {
	t.Helper()
	tab := m.current()
	m.slash(tab, "/setting")
	for range 3 {
		press(m, tea.KeyDown, 0, "")
	}
	press(m, tea.KeyEnter, 0, "")
	if len(tab.dialogs) != 1 || tab.dialogs[0].kind != "dashboard-settings" {
		t.Fatal("Dashboard menu not reachable")
	}
	d := tab.dialogs[0]
	if len(d.options) != 10 || popupFilter(d) {
		t.Fatal("incomplete Widget list or unwanted filter")
	}
	return d
}

// Run the same captured write and deliver its completion as the event loop,
// intentionally allowing more key events before each acknowledgement.
func finishDashboardSaves(t *testing.T, m *Model) {
	t.Helper()
	for m.preferenceSaves.active != nil {
		c := m.preferenceSaves.active
		err := m.preferenceSaves.write()
		if err != nil {
			t.Fatal(err)
		}
		m.Update(preferenceSavedMsg{c, err})
	}
}

func TestDashboardSettingToggleMoveAndRestart(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 40, Height: 16})
	d := openDashboardSettingsForTest(t, m)
	defaults := m.cfg.Dashboard.Normalized()
	press(m, '[', 0, "[")
	if m.preferenceSaves.active != nil {
		t.Fatal("first row moved up")
	}
	press(m, tea.KeyEnter, 0, "")
	if m.preferenceSaves.active == nil || !strings.Contains(d.options[0].Label, "off") || m.cfg.Dashboard.Normalized()[0].Hidden {
		t.Fatal("dialog did not project pending hide")
	}
	press(m, ']', 0, "]")
	press(m, ']', 0, "]")
	if d.selected != 2 || d.options[2].Value != defaults[0].ID {
		t.Fatal("move lost selection", d.options)
	}
	press(m, tea.KeySpace, 0, " ")
	press(m, tea.KeyUp, 0, "")
	press(m, tea.KeySpace, 0, " ")
	if d.editor.Value() != "" {
		t.Fatal("reorder keys leaked into filter")
	}
	press(m, tea.KeyEsc, 0, "")
	if m.current().dialogs[0].kind != "setting" || m.current().dialogs[0].selected != 3 {
		t.Fatal("Esc did not return to Dashboard setting")
	}
	// A non-Dashboard preference queued during layout writes must still commit.
	d = m.current().dialogs[0]
	d.selected = 1
	press(m, tea.KeyEnter, 0, "")
	finishDashboardSaves(t, m)
	got, err := config.Load(m.cfg.AgentDir)
	if err != nil {
		t.Fatal(err)
	}
	want := slices.Clone(defaults)
	want[0], want[1], want[2] = defaults[1], defaults[2], defaults[0]
	want[1].Hidden = true
	if !slices.Equal(got.Dashboard, want) || got.SidebarPosition != "left" || !slices.Equal(m.cfg.Dashboard, want) {
		t.Fatalf("wrong committed settings: %+v", got.Dashboard)
	}
	warm := New(m.opts, got)
	defer warm.Close()
	d = openDashboardSettingsForTest(t, warm)
	if !strings.Contains(d.options[1].Label, "off") || d.options[2].Value != defaults[0].ID {
		t.Fatal("restart lost settings", d.options)
	}
	for range len(defaults) - 1 {
		press(warm, tea.KeyDown, 0, "")
	}
	press(warm, ']', 0, "]")
	if warm.preferenceSaves.active != nil {
		t.Fatal("last widget moved past Restore defaults")
	}
	press(warm, tea.KeyDown, 0, "") // Welcome message
	press(warm, tea.KeyDown, 0, "") // Restore defaults
	press(warm, tea.KeyEnter, 0, "")
	finishDashboardSaves(t, warm)
	cfg, err := config.Load(warm.cfg.AgentDir)
	if err != nil || !slices.Equal(cfg.Dashboard, defaults) || cfg.SidebarPosition != "left" {
		t.Fatal("restore failed or changed sidebar", cfg.Dashboard, err)
	}
	press(m, tea.KeyEsc, 0, "")
	if _, handled := m.slash(m.current(), "/reload"); !handled || !slices.Equal(m.cfg.Dashboard, defaults) {
		t.Fatal("reload did not see defaults saved by the other frontend")
	}
}

func TestDashboardSettingHideAllAndRestoreByClick(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 80, Height: 30})
	d := openDashboardSettingsForTest(t, m)
	defaults := m.cfg.Dashboard.Normalized()
	for range defaults {
		press(m, tea.KeySpace, 0, " ")
		press(m, tea.KeyDown, 0, "")
	}
	finishDashboardSaves(t, m)
	for _, w := range m.cfg.Dashboard {
		if !w.Hidden {
			t.Fatal("still enabled", w.ID)
		}
	}
	press(m, tea.KeyDown, 0, "") // past Welcome message to Restore defaults
	p := m.popupGeometry(d)
	m.Update(tea.MouseClickMsg{X: m.mainScreenX() + p.x + 2, Y: p.optionY + (d.selected - p.start), Button: tea.MouseLeft})
	finishDashboardSaves(t, m)
	if !slices.Equal(m.cfg.Dashboard, defaults) {
		t.Fatal("click did not restore defaults", m.cfg.Dashboard)
	}
}
func TestDashboardWelcomeEditor(t *testing.T) {
	m := testModel(t, "")
	m.Update(tea.WindowSizeMsg{Width: 82, Height: 34})
	tab := m.current()
	parent := openDashboardSettingsForTest(t, m)
	open := func() *dialog {
		t.Helper()
		parent.selected = slices.IndexFunc(parent.options, func(o option) bool { return o.Value == "welcome" })
		press(m, tea.KeyEnter, 0, "")
		if len(tab.dialogs) != 2 || !tab.dialogs[0].welcomeEditor {
			t.Fatal("did not open welcome textarea")
		}
		return tab.dialogs[0]
	}
	editor := open()
	if m.popupGeometry(editor).inputRows < 3 || editor.editor.Area.Height() < 3 || editor.editor.Value() != render.DefaultDashboardWelcome {
		t.Fatal("not a prefilled multiline textarea")
	}
	editor.editor.SetValue("")
	m.Update(tea.PasteMsg{Content: "开工 👋"})
	press(m, tea.KeyEnter, 0, "")
	m.Update(tea.PasteMsg{Content: "\nSecond line"})
	const want = "开工 👋\n\nSecond line"
	if editor.editor.Value() != want || tab.dialogs[0] != editor || m.preferenceSaves.active != nil {
		t.Fatal("newline submitted instead of editing", editor.editor.Value())
	}
	press(m, 's', tea.ModCtrl, "")
	if tab.dialogs[0] != parent {
		t.Fatal("save did not return to Dashboard settings")
	}
	if got := open().editor.Value(); got != want {
		t.Fatal("lost pending text on reopen", got)
	}
	tab.dialogs[0].editor.SetValue("discard me")
	press(m, tea.KeyEscape, 0, "")
	finishDashboardSaves(t, m)
	if tab.dialogs[0] != parent || m.cfg.DashboardWelcome == nil || *m.cfg.DashboardWelcome != want || tab.editor.Value() != "" {
		t.Fatal("cancel leaked edits")
	}
	cfg, err := config.Load(m.cfg.AgentDir)
	if err != nil || cfg.DashboardWelcome == nil || *cfg.DashboardWelcome != want {
		t.Fatal("welcome did not persist", cfg.DashboardWelcome, err)
	}
	doc := ansi.Strip(m.dashboardDocument(tab).FullText())
	if !strings.Contains(doc, "开工 👋") || !strings.Contains(doc, "Second line") || strings.Contains(doc, render.DefaultDashboardWelcome) {
		t.Fatal(doc)
	}
	open().editor.SetValue(" \n ")
	press(m, 's', tea.ModCtrl, "")
	finishDashboardSaves(t, m)
	if cfg, err = config.Load(m.cfg.AgentDir); err != nil || cfg.DashboardWelcome == nil || *cfg.DashboardWelcome != "" || strings.Contains(m.dashboardDocument(tab).FullText(), render.DefaultDashboardWelcome) {
		t.Fatal("empty welcome was not persisted or was replaced with the default")
	}
	if got := open().editor.Value(); got != "" {
		t.Fatalf("expected empty editor when reopening, got %q", got)
	}
}

func TestDashboardSettingFailedWriteRestoresCommittedRows(t *testing.T) {
	m := testModel(t, "")
	d := openDashboardSettingsForTest(t, m)
	if err := os.WriteFile(filepath.Join(m.cfg.AgentDir, "goui.json"), []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	press(m, tea.KeySpace, 0, " ")
	change := m.preferenceSaves.active
	err := m.preferenceSaves.write()
	if err == nil {
		t.Fatal("expected save failure")
	}
	m.Update(preferenceSavedMsg{change, err})
	if !m.cfg.Dashboard.Enabled("activity") || !strings.Contains(d.options[0].Label, "[on]") || !strings.Contains(m.current().toast.text, "Settings:") {
		t.Fatal("failed save did not roll back and notify", m.current().toast.text)
	}
}
