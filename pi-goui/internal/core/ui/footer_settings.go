package ui

import (
	"encoding/json"
	"pi-goui/internal/core/extension"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/render"
	frames "pi-goui/internal/core/render/frame"
)

type footerSettings struct {
	model   [2]string
	ready   bool
	levels  []option
	menu    int // Open dropdown: 0 none, 1 thinking, 2 the extension setting.
	request *levelsRequest
}

type levelsRequest struct {
	model    [2]string
	revision uint64
}
type levelsReply struct {
	reply   replyMsg
	request *levelsRequest
}

func footerModelID(t *tab) [2]string { return [2]string{t.state.Model.Provider, t.state.Model.ID} }

// The model list is scoped independently of the intensity list: only the
// selected model (not the highlighted candidate) determines the levels.
func (m *Model) ensureFooterLevels(t *tab) tea.Cmd {
	if t == nil || t != m.current() || m.footerPopupKind(t) == "" {
		return nil
	}
	h := &t.footerHover
	s := &h.settings
	model := footerModelID(t)
	if s.model != model {
		*s = footerSettings{model: model}
	}
	if h.kind != "model" || h.loading || h.setting || h.failed || s.ready || s.request != nil || t.readOnly() || t.cycle.phase == cycleClosing {
		return nil
	}
	if t.client == nil {
		s.levels, _ = t.footerCatalog.options("thinking", &t.state, nil)
		s.ready = true
		return nil
	}
	if h.local {
		return nil
	}
	cmd := call(t, "get_available_thinking_levels", nil)
	if cmd == nil {
		return nil
	}
	req := &levelsRequest{model: model, revision: t.revision}
	s.request = req
	return func() tea.Msg { return levelsReply{cmd().(replyMsg), req} }
}
func (m *Model) receiveLevels(v levelsReply) {
	r := v.reply
	t := m.byID(r.id)
	if t == nil || t.client != r.client || t.cycle.generation != r.generation {
		return
	}
	t.cycle.inflight = max(0, t.cycle.inflight-1)
	s := &t.footerHover.settings
	if s.request != v.request {
		return
	}
	s.request = nil
	if footerModelID(t) != v.request.model || t.revision != v.request.revision {
		return
	}
	s.ready = true
	var data struct{ Levels []string }
	if r.err != nil || json.Unmarshal(r.data, &data) != nil {
		return
	}
	for _, level := range data.Levels {
		if strings.TrimSpace(level) != "" {
			s.levels = append(s.levels, option{Label: level, Value: level})
		}
	}
}
func (s footerSettings) current(t *tab) int {
	if s.model == footerModelID(t) {
		for i, o := range s.levels {
			if o.Value == t.state.Thinking {
				return i
			}
		}
	}
	return -1
}

// Each setting is one row below the model list: its name, the current value
// and a dropdown arrow. A click opens the options; the wheel steps them.
type settingRow struct {
	options  []option
	index    int
	editable bool
	control  extension.Control
}

func (m *Model) settingRow(t *tab, extra bool) settingRow {
	s := &t.footerHover.settings
	if !extra {
		return settingRow{options: s.levels, index: s.current(t), editable: true}
	}
	c := pickerControl(t)
	row := settingRow{index: -1, control: c}
	if c.PickerSetting == nil {
		return row
	}
	row.editable = c.Editable
	for i, o := range c.Options {
		row.options = append(row.options, option{Label: o.Label, Value: o.Value})
		if o.Value == c.Value {
			row.index = i
		}
	}
	return row
}
func (r settingRow) enabled(m *Model, t *tab) bool {
	return r.editable && len(r.options) >= 2 && r.index >= 0 && !t.footerHover.setting && !t.footerHover.loading && !t.draftSettingsPending() && !t.readOnly() && t.cycle.phase != cycleClosing && m.footerPopupKind(t) == "model"
}
func (r settingRow) label(i int) string {
	return strings.Join(strings.Fields(render.Clean(r.options[i].Label)), " ")
}

// Drawing and hit-testing share this row; a picker without the extension
// setting has no second row.
func (m *Model) settingRect(t *tab, extra bool) hitRect {
	box, _, count := m.footerPopup(t, "model")
	if box.width == 0 {
		return hitRect{}
	}
	row := box.y + count + 2
	if extra {
		if box.height != count+pickerOverhead+pickerExtraRows {
			return hitRect{}
		}
		row += pickerExtraRows
	}
	return hitRect{x: box.x + 2, y: row, width: max(0, box.width-4)}
}
func (m *Model) footerSettingLine(t *tab, inner int, extra bool) string {
	r := m.settingRow(t, extra)
	name, value := "Thinking", "—"
	if extra && r.control.PickerSetting != nil {
		name = strings.Join(strings.Fields(render.Clean(r.control.Label)), " ")
	}
	if r.index >= 0 && r.index < len(r.options) {
		value = r.label(r.index)
	}
	arrow := ""
	if r.enabled(m, t) {
		arrow = " ▾" // Shown only where a click or the wheel changes the value.
	}
	name = ansi.Truncate(name, max(0, inner-ansi.StringWidth(arrow)), "…")
	value = ansi.Truncate(value, max(0, inner-ansi.StringWidth(name)-ansi.StringWidth(arrow)-1), "…")
	gap := max(0, inner-ansi.StringWidth(name)-ansi.StringWidth(value)-ansi.StringWidth(arrow))
	return m.paint(name, m.cfg.Theme.Muted) + strings.Repeat(" ", gap) + m.paint(value, m.cfg.Theme.Text) + m.paint(arrow, m.cfg.Theme.Muted)
}

// The dropdown opens upward from its row, right-aligned with the row's text
// (two cells inside the picker's border). A short terminal shows a window of
// options around the current one.
type settingMenu struct {
	footerPopupRect
	start, count int
	extra        bool
	row          settingRow
}

func (m *Model) settingMenu(t *tab) (settingMenu, bool) {
	if t == nil || t.footerHover.settings.menu == 0 {
		return settingMenu{}, false
	}
	extra := t.footerHover.settings.menu == 2
	rect, r := m.settingRect(t, extra), m.settingRow(t, extra)
	count := min(len(r.options), rect.y-2)
	if rect.width == 0 || count < 1 || !r.enabled(m, t) {
		return settingMenu{}, false
	}
	width := 0
	for i := range r.options {
		width = max(width, ansi.StringWidth(r.label(i)))
	}
	width = min(width+6, rect.width)
	return settingMenu{
		footerPopupRect: footerPopupRect{x: max(0, rect.x+rect.width-width), y: rect.y - count - 2, width: width, height: count + 2},
		start:           min(max(0, r.index-count+1), len(r.options)-count), count: count, extra: extra, row: r,
	}, true
}
func (m *Model) settingMenuBox(menu settingMenu) []string {
	inner := max(0, menu.width-4)
	rows := []string{"╭" + strings.Repeat("─", max(0, menu.width-2)) + "╮"}
	for i := menu.start; i < menu.start+menu.count; i++ {
		text := "  "
		if i == menu.row.index {
			text = "> "
		}
		text = ansi.Truncate(text+menu.row.label(i), inner, "…")
		rows = append(rows, "│ "+m.paint(text+strings.Repeat(" ", max(0, inner-ansi.StringWidth(text))), m.cfg.Theme.Text)+" │")
	}
	rows = append(rows, "╰"+strings.Repeat("─", max(0, menu.width-2))+"╯")
	box := frames.Gradient("sidebar", rows, menu.width, m.cfg.Theme)
	if hover := m.sidebarHistory.pointerY - menu.y; menu.contains(m.sidebarHistory.pointerX, m.sidebarHistory.pointerY) && hover >= 1 && hover <= menu.count {
		box[hover] = hoverInner(box[hover], menu.width, m.cfg.Theme)
	}
	return box
}

// Handles a click while a dropdown is open; false lets the picker handle it.
func (m *Model) clickSettingMenu(t *tab, x, y int) (tea.Cmd, bool) {
	menu, open := m.settingMenu(t)
	if !open {
		return nil, false
	}
	t.footerHover.settings.menu = 0
	if menu.contains(x, y) {
		if row := y - menu.y - 1; row >= 0 && row < menu.count {
			return m.applySetting(t, menu.row, menu.start+row), true
		}
		return nil, true
	}
	// Its own row toggles it closed; the other row opens instead, and a click
	// outside the picker dismisses the picker as usual.
	box, _, _ := m.footerPopup(t, "model")
	return nil, m.settingRect(t, menu.extra).contains(x, y) || (box.contains(x, y) && !m.settingRect(t, !menu.extra).contains(x, y))
}
func (m *Model) pressFooterSetting(t *tab, x, y int) bool {
	for i, extra := range []bool{false, true} {
		if m.settingRect(t, extra).contains(x, y) {
			if m.settingRow(t, extra).enabled(m, t) {
				t.footerHover.settings.menu = i + 1
			}
			return true
		}
	}
	return false
}

// The wheel over a setting row steps its value; over an open dropdown it is
// consumed so the model list beneath does not scroll.
func (m *Model) wheelFooterSetting(t *tab, delta int) (tea.Cmd, bool) {
	x, y := m.sidebarHistory.pointerX, m.sidebarHistory.pointerY
	if menu, open := m.settingMenu(t); open && menu.contains(x, y) {
		return nil, true
	}
	for _, extra := range []bool{false, true} {
		if m.settingRect(t, extra).contains(x, y) {
			return m.stepFooterSetting(t, delta, extra), true
		}
	}
	return nil, false
}
func (m *Model) applySetting(t *tab, r settingRow, idx int) tea.Cmd {
	t.footerHover.settings.menu = 0
	if idx < 0 || idx >= len(r.options) || idx == r.index {
		return nil
	}
	if r.control.PickerSetting != nil {
		choice, control := r.options[idx].Value, r.control
		request := func() tea.Cmd { return control.Request(t.id, t.client, t.dead, choice, time.Now()) }
		if t.client == nil || t.dead || t.resume.pending {
			// An unsent draft starts no writer: the extension records the choice
			// for the next one. A saved session starts its writer to apply it.
			if t.draftOnly() {
				return control.Request(t.id, nil, false, choice, time.Now())
			}
			return m.beginCycle(t, &writeIntent{run: request})
		}
		return request()
	}
	return m.applyFooterOption(t, "thinking", r.options[idx])
}
func (m *Model) stepFooterSetting(t *tab, dir int, extra bool) tea.Cmd {
	r := m.settingRow(t, extra)
	if dir == 0 || !r.enabled(m, t) {
		return nil
	}
	return m.applySetting(t, r, r.index+dir)
}
