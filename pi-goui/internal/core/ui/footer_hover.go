package ui

import (
	"encoding/json"
	"errors"
	"sort"
	"strings"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/render"
	"pi-goui/internal/core/session"
)

type footerHoverState struct {
	kind                  string
	options               []option
	loading, setting      bool
	failed, local         bool
	offset, width, cursor int
	available             bool
	models                []session.ModelInfo
	settings              footerSettings
}

// Provider headings occupy list rows but cannot be selected.
type footerProviderHeading struct{}

type footerReplyMsg struct {
	reply    replyMsg
	kind     string
	setting  bool
	selected option
	model    [2]string
	revision uint64
}

func (m *Model) footerPopupKind(t *tab) string {
	if t == nil || !t.footerPinned || m.inspectorFullscreen() || t.readOnly() || t.cycle.phase == cycleClosing || len(t.dialogs) > 0 || t.selection.dragging || m.searching != "" {
		return ""
	}
	return "model"
}

func (m *Model) footerTargetKind(t *tab, x, y int) string {
	if m.inspectorFullscreen() {
		return ""
	}
	if y != m.height-2 || t == nil || t.terminal != nil || t.readOnly() || t.cycle.phase == cycleClosing || len(t.dialogs) > 0 || t.selection.dragging || m.searching != "" {
		return ""
	}
	f := m.inputFooter(t)
	if !f.visible {
		return ""
	}
	if f.model.contains(x, y) {
		return "model"
	}
	return ""
}

func footerCall(t *tab, kind, op string, data map[string]any, setting bool, selected option) tea.Cmd {
	cmd := call(t, op, data)
	if cmd == nil {
		return nil
	}
	model, revision := footerModelID(t), t.revision
	return func() tea.Msg {
		return footerReplyMsg{reply: cmd().(replyMsg), kind: kind, setting: setting, selected: selected, model: model, revision: revision}
	}
}

func (m *Model) dismissFooterPopup(t *tab) {
	t.footerPinned = false
	t.footerHover.settings.menu = 0
}

func (m *Model) openModelPopup(t *tab) tea.Cmd {
	if t != m.current() || t.readOnly() || t.cycle.phase == cycleClosing || t.cycle.priming {
		return nil
	}
	h := &t.footerHover
	if !t.footerPinned {
		if h.failed {
			h.kind, h.failed = "", false
		}
		if h.settings.ready && len(h.settings.levels) == 0 {
			h.settings.ready = false
		}
		if h.available {
			h.available = false
			m.updateFooterModels(t)
		}
	}
	t.footerPinned = true
	cmd := m.loadFooterOptions(t)
	m.focusCurrentFooterModel(t)
	return cmd
}

func (m *Model) loadFooterOptions(t *tab) tea.Cmd {
	kind := m.footerPopupKind(t)
	if kind == "" {
		return nil
	}
	h := &t.footerHover
	if h.setting || h.loading || (h.kind == kind && (!h.local || t.client == nil)) {
		return nil
	}
	*h = footerHoverState{kind: kind}
	if t.client == nil {
		h.local = true
		patterns, _ := m.cfg.Settings["enabledModels"].([]any)
		h.options, h.width = t.footerCatalog.options(kind, &t.state, patterns)
		m.focusCurrentFooterModel(t)
		m.ensureFooterLevels(t)
		return nil
	}
	cmd := footerCall(t, kind, footerListOp(kind), nil, false, option{})
	h.loading = cmd != nil
	if cmd == nil {
		h.failed = true
	}
	return cmd
}

func (m *Model) updateFooterModels(t *tab) {
	h := &t.footerHover
	patterns, _ := m.cfg.Settings["enabledModels"].([]any)
	if h.local && t.draftOnly() {
		if h.available {
			h.options, h.width = footerModelOptions(t.footerCatalog.localModels())
		} else {
			h.options, h.width = t.footerCatalog.options("model", &t.state, patterns)
		}
	} else {
		models := h.models
		if !h.available {
			models = configuredModels(models, patterns)
		}
		h.options, h.width = footerModelOptions(models)
	}
	m.focusCurrentFooterModel(t)
}

func (m *Model) focusCurrentFooterModel(t *tab) {
	h := &t.footerHover
	h.offset, h.cursor = 0, 0
	current := t.state.Model.Provider + "/" + t.state.Model.ID
	for i, o := range h.options {
		if o.Value == current {
			_, _, count := m.footerPopup(t, "model")
			h.cursor = i
			h.offset = max(0, i-max(1, count)+1)
			return
		}
	}
}

func (m *Model) toggleFooterModels(t *tab) tea.Cmd {
	h := &t.footerHover
	if h.kind != "model" {
		if cmd := m.loadFooterOptions(t); cmd != nil {
			h.available = true
			return cmd
		}
	}
	if h.loading && !h.local && h.kind == "model" {
		h.available = !h.available
		return nil
	}
	if h.loading || h.setting || h.failed || h.kind != "model" {
		return nil
	}
	if h.local && t.draftOnly() {
		h.available = !h.available
		m.updateFooterModels(t)
		return nil
	}
	if h.local {
		cmd := m.beginCycle(t, &writeIntent{run: func() tea.Cmd {
			return footerCall(t, "model", footerListOp("model"), nil, false, option{})
		}})
		h.loading = cmd != nil
		h.available = h.loading
		return cmd
	}
	h.available = !h.available
	m.updateFooterModels(t)
	return nil
}

func footerListOp(kind string) string {
	if kind == "thinking" {
		return "get_available_thinking_levels"
	}
	return "get_available_models"
}

func footerSetCall(t *tab, kind string, o option) tea.Cmd {
	if model, ok := o.Data.(session.ModelInfo); ok {
		return footerCall(t, kind, "set_model", map[string]any{"provider": model.Provider, "modelId": model.ID}, true, o)
	}
	return footerCall(t, kind, "set_thinking_level", map[string]any{"level": o.Value}, true, o)
}

func (m *Model) clickFooterPopup(t *tab, x, y int) (tea.Cmd, bool) {
	if t == nil || t.readOnly() || t.cycle.phase == cycleClosing {
		return nil, false
	}
	if m.footerTargetKind(t, x, y) == "model" {
		return m.openModelPopup(t), true
	}
	kind := m.footerPopupKind(t)
	if kind == "" {
		return nil, false
	}
	box, start, count := m.footerPopup(t, kind)
	if !box.contains(x, y) {
		return nil, false
	}
	h := &t.footerHover
	if m.pressFooterSetting(t, x, y) {
		return nil, true
	}
	row := y - box.y - 1
	if h.loading || h.setting || h.kind != kind || row < 0 || row >= count || start+row >= len(h.options) {
		return nil, true
	}
	h.cursor = start + row
	return m.applyFooterOption(t, kind, h.options[h.cursor]), true
}

// Resolve the cursor within the visible rows after a scope change or mouse scroll.
func (h *footerHoverState) visibleModel(start, count int) int {
	end := min(len(h.options), start+count)
	if h.cursor >= start && h.cursor < end && h.options[h.cursor].Value != "" {
		return h.cursor
	}
	for i := start; i < end; i++ {
		if h.options[i].Value != "" {
			return i
		}
	}
	return -1
}

func (m *Model) footerModelKey(t *tab, direction int) tea.Cmd {
	h := &t.footerHover
	if h.kind != "model" || h.loading || h.setting || h.failed {
		return nil
	}
	_, start, count := m.footerPopup(t, "model")
	i := h.visibleModel(start, count)
	if i < 0 {
		return nil
	}
	if direction == 0 {
		return m.applyFooterOption(t, "model", h.options[i])
	}
	for i += direction; i >= 0 && i < len(h.options); i += direction {
		if h.options[i].Value == "" {
			continue
		}
		h.cursor = i
		h.offset = min(max(start, i-count+1), i)
		break
	}
	return nil
}

func (m *Model) applyFooterOption(t *tab, kind string, o option) tea.Cmd {
	if t.draftSettingsPending() {
		return nil
	}
	h := &t.footerHover
	if _, heading := o.Data.(footerProviderHeading); heading {
		return nil
	}
	if t.draftOnly() {
		if kind == "model" {
			if model, ok := o.Data.(session.ModelInfo); ok {
				m.stageDraftModel(t, model)
			}
		} else if kind == "thinking" {
			m.stageDraftThinking(t, o.Value)
		}
		return nil
	}
	t.materialized = true
	var cmd tea.Cmd
	if h.local || t.client == nil || t.resume.pending {
		// A cached ID is not evidence of availability for this Pi or account.
		cmd = m.beginCycle(t, &writeIntent{run: func() tea.Cmd { return footerCall(t, kind, footerListOp(kind), nil, false, o) }})
	} else {
		cmd = footerSetCall(t, kind, o)
	}
	h.setting = cmd != nil
	return cmd
}

func (m *Model) scrollFooterPopup(t *tab, delta int) bool {
	kind := m.footerPopupKind(t)
	if kind == "" {
		return false
	}
	box, _, count := m.footerPopup(t, kind)
	if !box.contains(m.sidebarHistory.pointerX, m.sidebarHistory.pointerY) {
		return false
	}
	t.footerHover.offset = min(max(0, t.footerHover.offset+delta), max(0, len(t.footerHover.options)-count))
	return true
}

func (m *Model) footerReply(v footerReplyMsg) tea.Cmd {
	t := m.byID(v.reply.id)
	if t == nil || (v.reply.client != nil && (t.client != v.reply.client || t.cycle.generation != v.reply.generation)) {
		return nil
	}
	if v.reply.client != nil {
		t.cycle.inflight = max(0, t.cycle.inflight-1)
	}
	h := &t.footerHover
	h.loading, h.setting = false, false
	if v.kind == "thinking" && (v.model != footerModelID(t) || v.revision != t.revision) {
		// The operation may have completed; refresh authoritative state, never replay it.
		if v.setting {
			return m.refresh(t)
		}
		return nil
	}
	fail := func(err error) tea.Cmd {
		t.status = err.Error()
		if v.kind == "thinking" {
			t.notify(err.Error())
			return nil
		}
		*h = footerHoverState{kind: v.kind, failed: true}
		return nil
	}
	if v.reply.err != nil {
		return fail(v.reply.err)
	}
	if v.setting {
		if model, ok := v.selected.Data.(session.ModelInfo); ok {
			t.state.Model = model
		} else {
			t.state.Thinking = v.selected.Value
		}
		if t == m.current() {
			return tea.Batch(m.refresh(t), m.loadFooterOptions(t))
		}
		return m.refresh(t)
	}
	var options []option
	if v.kind == "model" {
		*h = footerHoverState{kind: v.kind, available: h.available}
		var data struct{ Models []session.ModelInfo }
		if err := json.Unmarshal(v.reply.data, &data); err != nil {
			return fail(err)
		}
		if data.Models == nil {
			return fail(errors.New("backend did not return a model list"))
		}
		h.models = data.Models
		m.updateFooterModels(t)
		options = h.options
	} else {
		var data struct{ Levels []string }
		if err := json.Unmarshal(v.reply.data, &data); err != nil {
			return fail(err)
		}
		if data.Levels == nil {
			return fail(errors.New("backend did not return thinking levels"))
		}
		for _, level := range data.Levels {
			options = append(options, option{Label: level, Value: level})
		}
	}
	if v.selected.Value != "" { // Explicit selection from a disconnected preview.
		for _, o := range options {
			if o.Value != v.selected.Value {
				continue
			}
			if model, ok := v.selected.Data.(session.ModelInfo); ok {
				live, ok := o.Data.(session.ModelInfo)
				if !ok || live.Provider != model.Provider || live.ID != model.ID {
					continue
				}
			}
			cmd := footerSetCall(t, v.kind, o)
			h.setting = cmd != nil
			return cmd
		}
		t.notify("Option no longer available; choose from the current Pi list")
		if t != m.current() {
			return nil
		}
		return m.openModelPopup(t)
	}
	if t == m.current() {
		return m.loadFooterOptions(t)
	}
	return nil
}

func footerModelOptions(models []session.ModelInfo) ([]option, int) {
	models = append([]session.ModelInfo(nil), models...)
	sort.SliceStable(models, func(i, j int) bool { return models[i].Provider < models[j].Provider })
	var options []option
	var width int
	for i, model := range models {
		if i == 0 || model.Provider != models[i-1].Provider {
			options = append(options, option{Label: model.Provider, Data: footerProviderHeading{}})
			width = max(width, ansi.StringWidth(render.Clean(model.Provider))+6)
		}
		options = append(options, option{Label: model.ID, Value: model.Provider + "/" + model.ID, Data: model})
		width = max(width, ansi.StringWidth(render.Clean(model.ID))+8)
	}
	return options, width
}

type footerPopupRect struct{ x, y, width, height int }

// Rows around the model list: both borders, a blank row and the thinking
// row; an extension setting adds its own row.
const pickerOverhead, pickerExtraRows = 4, 1

func (r footerPopupRect) contains(x, y int) bool {
	return x >= r.x && x < r.x+r.width && y >= r.y && y < r.y+r.height
}

// Share popup geometry between drawing and pointer hit testing.
func (m *Model) footerPopup(t *tab, kind string) (footerPopupRect, int, int) {
	if t == nil || kind == "" {
		return footerPopupRect{}, 0, 0
	}
	h := &t.footerHover
	options := h.options
	if h.kind != kind || h.setting {
		options = nil
	}
	width := 30 // Fits both name/value rows; longer model names widen it.
	if len(options) != 0 {
		width = max(width, h.width)
	}
	width = min(width, 40, m.mainWidth())
	f := m.inputFooter(t)
	anchor := f.model
	overhead := pickerOverhead
	if pickerControl(t).PickerSetting != nil && anchor.y > pickerOverhead+pickerExtraRows {
		overhead += pickerExtraRows // A short terminal keeps the picker and omits the setting.
	}
	count := min(8, anchor.y-overhead)
	if width < 12 || count < 1 {
		return footerPopupRect{}, 0, 0
	}
	count = min(count, max(1, len(options)))
	start := min(h.offset, max(0, len(options)-count))
	height := count + overhead
	return footerPopupRect{x: min(anchor.x, max(0, m.mainWidth()-width)), y: anchor.y - height, width: width, height: height}, start, count
}

func (m *Model) overlayFooterHover(t *tab, view string) string {
	kind := m.footerPopupKind(t)
	if kind == "" {
		return view
	}
	rect, start, count := m.footerPopup(t, kind)
	if rect.width == 0 {
		return view
	}
	h := t.footerHover
	var rows []string
	switch {
	case h.loading:
		rows = []string{"Loading…"}
	case h.setting:
		rows = []string{"Applying selection…"}
	case t.cycle.phase == cycleStarting:
		rows = []string{"Opening session…"}
	case h.kind != kind || (h.local && len(h.options) == 0):
		rows = []string{"No local model preview"}
	case h.failed:
		rows = []string{"Options unavailable"}
	default:
		cursor := h.visibleModel(start, count)
		for row, o := range h.options[start:min(len(h.options), start+count)] {
			prefix := "    "
			if _, heading := o.Data.(footerProviderHeading); heading {
				prefix = ""
			} else if start+row == cursor {
				prefix = "  > "
			}
			rows = append(rows, prefix+ansi.Truncate(render.Clean(o.Label), rect.width-4-ansi.StringWidth(prefix), "…"))
		}
		if len(rows) == 0 {
			rows = []string{"No available options"}
		}
	}
	for len(rows) < count {
		rows = append(rows, "")
	}
	details := []string{""}
	if rect.height == count+pickerOverhead+pickerExtraRows {
		details = append(details, "")
	}
	box := render.SidebarDetailFrame(rows, details, rect.width, m.cfg.Theme)
	menu, menuOpen := m.settingMenu(t)
	for i := range details {
		row := count + 2 + i
		box[row] = ansi.Cut(box[row], 0, 2) + m.footerSettingLine(t, rect.width-4, i > 0) + ansi.Cut(box[row], rect.width-2, rect.width)
		if !menuOpen && m.settingRect(t, i > 0).contains(m.sidebarHistory.pointerX, m.sidebarHistory.pointerY) && m.settingRow(t, i > 0).enabled(m, t) {
			box[row] = hoverInner(box[row], rect.width, m.cfg.Theme)
		}
	}
	// Apply hover styling after framing so the frame's text style cannot override it.
	hover := m.sidebarHistory.pointerY - rect.y - 1
	if h.kind == kind && !menuOpen && !h.loading && !h.setting && rect.contains(m.sidebarHistory.pointerX, m.sidebarHistory.pointerY) && hover >= 0 && hover < count && start+hover < len(h.options) {
		if _, heading := h.options[start+hover].Data.(footerProviderHeading); !heading {
			box[hover+1] = hoverInner(box[hover+1], rect.width, m.cfg.Theme)
		}
	}
	lines := strings.Split(view, "\n")
	put := func(box []string, r footerPopupRect) {
		for i, line := range box {
			if r.y+i >= 0 && r.y+i < len(lines) {
				lines[r.y+i] = popupBackdropSlice(lines[r.y+i], 0, r.x) + line + popupBackdropSlice(lines[r.y+i], r.x+r.width, m.mainWidth())
			}
		}
	}
	put(box, rect)
	if menuOpen {
		put(m.settingMenuBox(menu), menu.footerPopupRect)
	}
	return strings.Join(lines, "\n")
}

// Apply hover styling after framing so the frame's text style cannot override it.
func hoverInner(line string, width int, theme config.Theme) string {
	return ansi.Cut(line, 0, 1) + render.SidebarHoverText(ansi.Strip(ansi.Cut(line, 1, width-1)), theme) + ansi.Cut(line, width-1, width)
}
