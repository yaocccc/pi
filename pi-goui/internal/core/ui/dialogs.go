package ui

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/input"
	"pi-goui/internal/core/session"
)

func (m *Model) newDialog(kind, title, message string) *dialog {
	e := input.New()
	e.Area.SetStyles(m.editorStyles())
	e.Area.Focus()
	d := &dialog{kind: kind, title: title, message: message, editor: e}
	m.resizeDialog(d)
	return d
}
func (m *Model) filtered(d *dialog) []option {
	if d.kind == "cwd" {
		if d.cwd == nil || d.cwd.pending || d.cwd.query != d.editor.Value() {
			return nil
		}
		return d.options
	}
	if d.extension.Unfiltered() {
		return d.options
	}
	if d.kind == "input" || d.kind == "editor" || d.kind == "name" || d.kind == "session-rename" || d.kind == "help" {
		return nil
	}
	query := strings.ToLower(d.editor.Value())
	if d.kind == "fork" && query == "" && !d.reverseSort && !d.namedOnly {
		return d.options
	}
	if d.kind == "session" {
		query = strings.TrimSpace(query)
	}
	if d.kind == "confirm" || d.kind == "close" || d.kind == "resume" || d.kind == "session-delete" || d.kind == "project-delete" || d.kind == "session-send-confirm" {
		query = ""
	}
	var options []option
	for _, o := range d.options {
		if d.namedOnly {
			s, ok := o.Data.(session.Summary)
			if ok && s.Name == "" {
				continue
			}
		}
		search := o.Label + " " + o.Detail
		if d.kind == "session" {
			if s, ok := o.Data.(session.Summary); ok {
				search += " " + s.FirstMessage + " " + s.Path
			}
		}
		if !strings.Contains(strings.ToLower(search), query) {
			continue
		}
		if d.kind == "session" && !d.showPath {
			o.Detail = ""
		}
		options = append(options, o)
	}
	if d.reverseSort {
		sort.SliceStable(options, func(i, j int) bool { return options[i].Label < options[j].Label })
	} else if d.kind == "session" && query == "" {
		list := make([]session.Summary, len(options))
		for i, o := range options {
			list[i], _ = o.Data.(session.Summary)
		}
		threaded := make([]option, 0, len(options))
		for _, row := range session.ThreadRows(list) {
			o := options[row.Index]
			o.Label = session.ThreadPrefix(row.Depth) + o.Label
			threaded = append(threaded, o)
		}
		return threaded
	}
	return options
}
func (m *Model) sessionDialog(t *tab, list []session.Summary, hideCurrent ...bool) {
	d := m.newDialog("session", "Sessions", m.sessionSelectorHelp())
	d.hideCurrent = len(hideCurrent) > 0 && hideCurrent[0]
	m.refreshSessionOptions(t, d, list)
	t.dialogs = append(t.dialogs, d)
}

func (m *Model) refreshSessionOptions(t *tab, d *dialog, list []session.Summary) {
	selected := ""
	if rows := m.filtered(d); d.selected >= 0 && d.selected < len(rows) {
		selected = rows[d.selected].Value
	}
	d.options = nil
	seen := map[string]bool{}
	for _, other := range m.tabs {
		if other.terminal != nil || other.unlistedDraft() {
			continue
		}
		seen[other.state.File] = true
		if d.hideCurrent && other == t {
			continue
		}
		label := m.sessionLabel(other)
		status := "open"
		if other.state.Busy {
			status = "working"
		}
		if len(other.dialogs) > 0 {
			status = "needs input"
		}
		if other == t {
			status = "current"
		}
		summary := summaryOf(other)
		summary.Name = other.state.Name
		for _, saved := range list {
			if sameSessionPath(saved.Path, summary.Path) && saved.ID == summary.ID {
				summary.Modified, summary.FirstMessage = saved.Modified, saved.FirstMessage
				// The selector was just read from disk. A matching cached header
				// can still have stale ancestry, so prefer the fresh relationship.
				summary.ParentSession, summary.Fork = saved.ParentSession, saved.Fork
				break
			}
		}
		d.options = append(d.options, option{Label: label + "  [" + status + "]", Detail: other.state.File, Value: fmt.Sprintf("@%d", other.id), Data: summary})
	}
	for _, s := range list {
		if seen[s.Path] {
			continue
		}
		label := s.Name
		if label == "" {
			label = s.FirstMessage
		}
		if label == "" {
			label = s.ID
		}
		d.options = append(d.options, option{Label: label, Detail: s.Path, Value: s.Path, Data: s})
	}
	if selected != "" {
		rows := m.filtered(d)
		d.selected = min(d.selected, max(0, len(rows)-1))
		for i, row := range rows {
			if row.Value == selected {
				d.selected = i
				break
			}
		}
	}
}
func (m *Model) dialogKey(t *tab, k tea.KeyPressMsg, chord string) tea.Cmd {
	d := t.dialogs[0]
	defer func() {
		if len(t.dialogs) > 0 && t.dialogs[0] == d {
			m.previewTheme(d)
		}
	}()
	if cmd, handled := m.extensionKey(t, d, k); handled {
		return cmd
	}
	match := func(a string) bool { return m.cfg.Keys.Match(a, chord) }
	if d.welcomeEditor {
		switch {
		case chord == "ctrl+s":
			return m.saveWelcome(t, d)
		case k.Code == tea.KeyEnter && k.Mod == 0:
			return d.editor.Update("tui.input.newLine", k)
		}
	}
	if d.kind == "dashboard-settings" {
		switch {
		case match("tui.select.cancel"):
			t.dialogs = t.dialogs[1:]
			return m.showSettings(t, 3)
		case chord == "[":
			return m.editDashboardLayout(t, d, -1)
		case chord == "]":
			return m.editDashboardLayout(t, d, 1)
		case chord == "space":
			return m.editDashboardLayout(t, d, 0)
		}
	}
	if d.kind == "project-picker" {
		return m.projectPickerKey(t, d, chord)
	}
	if d.editor.Jumping() && m.popupGeometry(d).inputRows > 0 {
		return d.editor.Update("", k)
	}
	if match("tui.select.cancel") {
		if d.project != nil && d.project.startup {
			return m.finishProject(t, d)
		}
		if cmd, handled := m.extensionCancel(t, d); handled {
			return cmd
		}
		m.restoreTheme(d)
		if d.kind == "branch-loading" {
			m.branchEpoch++
			t.originJump = nil
		}
		t.dialogs = t.dialogs[1:]
		return tea.Batch(respond(t, d, map[string]any{"cancelled": true}), m.focus(t))
	}
	if d.kind == "session" {
		switch {
		case match("app.session.toggleNamedFilter"):
			d.namedOnly = !d.namedOnly
			d.selected = 0
			return nil
		case match("app.session.togglePath"):
			d.showPath = !d.showPath
			return nil
		case match("app.session.toggleSort"):
			d.reverseSort = !d.reverseSort
			d.selected = 0
			return nil
		case match("app.session.delete"):
			return m.requestSessionAction(t, d, "delete")
		case match("app.session.rename"):
			return m.requestSessionAction(t, d, "rename")
		}
	}
	options := m.filtered(d)
	layout := m.popupGeometry(d)
	page := max(1, layout.count)
	if d.kind == "help" {
		switch {
		case match("tui.select.up"):
			d.selected = max(0, d.selected-1)
		case match("tui.select.down"):
			d.selected++
		case match("tui.select.pageUp"):
			d.selected = max(0, d.selected-page)
		case match("tui.select.pageDown"):
			d.selected += page
		case match("tui.select.confirm"):
			t.dialogs = t.dialogs[1:]
			return m.focus(t)
		}
		d.selected = min(d.selected, max(0, len(popupHelpLines(d, m.popupGeometry(d).inner))-page))
		return nil
	}
	multiline := d.kind == "editor"
	textOnly := multiline || d.kind == "input" || d.kind == "name" || d.kind == "session-rename"
	if d.project != nil && match("tui.input.tab") {
		return d.focusProjectField(!d.project.pathActive)
	}
	if d.kind == "cwd" && match("tui.input.tab") {
		return m.completeCwd(d)
	}
	if !textOnly {
		switch {
		case match("tui.select.up"):
			d.selected = max(0, d.selected-1)
			return nil
		case match("tui.select.down"):
			d.selected = min(max(0, len(options)-1), d.selected+1)
			return nil
		case match("tui.select.pageUp"):
			d.selected = max(0, d.selected-page)
			return nil
		case match("tui.select.pageDown"):
			d.selected = min(max(0, len(options)-1), d.selected+page)
			return nil
		}
	}
	if !d.welcomeEditor && (match("tui.select.confirm") || match("tui.input.submit")) {
		return m.confirmDialog(t, d)
	}
	if layout.inputRows == 0 || d.kind == "confirm" || d.kind == "close" || d.kind == "resume" || d.kind == "session-delete" || d.kind == "project-delete" || d.kind == "session-send-confirm" || d.kind == "branch-loading" || d.kind == "dashboard-settings" {
		return nil
	}
	for _, action := range m.cfg.Keys.Actions() {
		if (strings.HasPrefix(action, "tui.editor.") || action == "tui.input.newLine") && match(action) {
			if action == "tui.input.newLine" && !multiline {
				return nil
			}
			d.selected = 0
			return d.editor.Update(action, k)
		}
	}
	d.selected = 0
	return d.editor.Update("", k)
}
func (m *Model) confirmDialog(t *tab, d *dialog) (cmd tea.Cmd) {
	if cmd, handled := m.extensionInput(t, d); handled {
		return cmd
	}
	defer func() {
		if t == m.current() {
			cmd = tea.Batch(cmd, m.focus(t))
		}
	}()
	if d.project != nil {
		return m.finishProject(t, d)
	}
	if d.kind == "cwd" {
		return m.finishCwd(t, d)
	}
	value := d.editor.Value()
	options := m.filtered(d)
	var selected option
	if len(options) > 0 {
		d.selected = min(d.selected, len(options)-1)
		selected = options[d.selected]
		value = selected.Value
	} else if d.kind != "input" && d.kind != "editor" && d.kind != "name" && d.kind != "session-rename" && d.kind != "cwd" {
		return nil
	}
	if cmd, handled := m.extensionOption(t, d, value); handled {
		return cmd
	}
	if d.kind == "dashboard-settings" {
		return m.editDashboardLayout(t, d, 0)
	}
	if d.kind == "session-rename" || d.kind == "session-delete" {
		return m.beginSessionAction(t, d, value)
	}
	if d.kind == "tree" {
		for _, b := range t.doc.Blocks {
			if b.ID == value || strings.HasPrefix(b.ID, value+"/") {
				t.offset = b.Start
				t.follow = false
				break
			}
		}
		t.dialogs = t.dialogs[1:]
		return nil
	}
	t.dialogs = t.dialogs[1:]
	switch d.kind {
	case "project-delete":
		if value == "yes" {
			return m.deleteProject(t, selected.Data.(int))
		}
		return nil
	case "session-send-confirm":
		return m.confirmSessionSend(t, d, value)
	case "setting":
		return m.changeSetting(t, value)
	case "theme":
		m.restoreTheme(d)
		return m.chooseTheme(t, value)
	case "session":
		if strings.HasPrefix(value, "@") {
			var id int
			_, _ = fmt.Sscanf(value, "@%d", &id)
			for i, other := range m.tabs {
				if other.id == id {
					return m.activate(i)
				}
			}
			return nil
		}
		return m.resume(value)
	case "resume":
		return m.finishResume(t, value)
	case "branch-loading":
		m.branchEpoch++
		t.originJump = nil
		return nil
	case "fork":
		return m.requestFork(t, value)
	case "name":
		return m.requestCall(t, "set_session_name", map[string]any{"name": value})
	case "close":
		if value != "yes" {
			return nil
		}
		return m.finishTabClose(t, d.exitWhenLast)
	case "confirm":
		return respond(t, d, map[string]any{"confirmed": value == "yes"})
	default:
		return respond(t, d, map[string]any{"value": value})
	}
}

// Sidebar close can close an idle tab directly; /close and in-flight work require consent.
func (m *Model) requestCloseSession(t *tab, confirm bool) tea.Cmd {
	return m.requestTabClose(t, confirm, false)
}

// agent_settled ends only the main run. Until the release check confirms a
// fully idle backend and closes it, this tab's writer may still own background
// workers or extension activity that the local run flags cannot see. A
// --no-session backend is never checked and keeps its direct close.
func (m *Model) backendUnreleased(t *tab) bool {
	return !m.opts.NoSession && t.client != nil && !t.dead && t.cycle.phase == cycleActive
}

func (m *Model) requestTabClose(t *tab, confirm, exitWhenLast bool) tea.Cmd {
	last := len(m.sidebarOpenTabs()) <= 1
	draft := t.editor.Value() != "" || len(t.images) > 0 || t.imagePending > 0
	if exitWhenLast && last {
		for _, other := range m.tabs {
			draft = draft || other.editor.Value() != "" || len(other.images) > 0 || other.imagePending > 0
		}
	}
	if t.terminal != nil && !(exitWhenLast && last && draft) {
		return m.finishTabClose(t, exitWhenLast) // Don't prompt unless quitting would discard another draft.
	}
	if confirm || draft || m.backendUnreleased(t) || t.ownRunActive() || t.cycle.phase == cycleStarting || t.cycle.intent != nil || t.resume.pending || t.resume.submit != nil || t.sessionGuard.submitting || t.cycle.inflight > 0 || len(t.state.Steering)+len(t.state.FollowUp) > 0 || len(t.dialogs) > 0 {
		message := "Saved history stays on disk. Running work will be stopped."
		if draft {
			message += " Unsent drafts will be discarded."
		}
		d := m.newDialog("close", "Close this session?", message)
		d.exitWhenLast = exitWhenLast
		d.options = []option{{Label: "Cancel", Value: "no"}, {Label: "Close session", Value: "yes"}}
		t.dialogs = append([]*dialog{d}, t.dialogs...)
		for i, other := range m.tabs {
			if other == t && t != m.current() {
				return m.activate(i)
			}
		}
		return m.focus(t)
	}
	return m.finishTabClose(t, exitWhenLast)
}

func (m *Model) finishTabClose(t *tab, exitWhenLast bool) tea.Cmd {
	if exitWhenLast && len(m.sidebarOpenTabs()) <= 1 && t.mutation == nil {
		return tea.Quit // The pool shuts down the final client on frontend exit.
	}
	cmd := m.closeSession(t)
	if exitWhenLast && m.current() != nil && m.current().unlistedDraft() {
		if tabs := m.sidebarOpenTabs(); len(tabs) > 0 {
			return tea.Batch(cmd, m.activate(tabs[len(tabs)-1]))
		}
	}
	return cmd
}

// Remove only this tab. Pending openedMsg handlers close any client whose tab
// vanished during startup; the pool owns final shutdown of the last session.
func (m *Model) closeSession(t *tab) tea.Cmd {
	if t != nil && t.mutation != nil {
		t.status = "Session operation in progress."
		return nil
	}
	index := -1
	for i, other := range m.tabs {
		if other == t {
			index = i
			break
		}
	}
	if index < 0 {
		return nil
	}
	var releaseTerminal tea.Cmd
	if s := t.terminal; s != nil {
		s.cancelled.Store(true)
		releaseTerminal = m.terminals.release(s.session)
	}
	client := t.client
	t.editor.Area.Blur()
	t.selection = transcriptSelection{}
	for _, d := range t.dialogs {
		d.editor.Area.Blur()
	}
	m.tabs = append(m.tabs[:index], m.tabs[index+1:]...)
	if len(m.tabs) == 0 {
		return tea.Quit
	}
	if index < m.active {
		m.active--
	}
	m.active = min(m.active, len(m.tabs)-1)
	focus := m.activate(m.active)
	pool := m.pool
	return tea.Batch(focus, releaseTerminal, func() tea.Msg {
		if client != nil {
			// An unconfirmed exit stays registered: frontend shutdown closes it again.
			_ = pool.closeClient(client)
		}
		return nil
	})
}

func respond(t *tab, d *dialog, payload map[string]any) tea.Cmd {
	if d.requestID == "" || t.client == nil || t.dead || t.readOnly() || t.cycle.phase == cycleClosing {
		return nil
	}
	c, id, generation := t.client, t.id, t.cycle.generation
	t.cycle.inflight++
	payload["type"] = "extension_ui_response"
	payload["id"] = d.requestID
	return func() tea.Msg {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		err := c.Send(ctx, payload)
		return replyMsg{id: id, client: c, generation: generation, op: "extension_ui_response", err: err}
	}
}
func (m *Model) extension(t *tab, raw json.RawMessage) tea.Cmd {
	var e struct {
		ID, Method, Title, Message, DefaultValue, Prefill, Text, StatusKey, StatusText, WidgetKey, Placeholder string
		Options, WidgetLines                                                                                   []string
		Timeout                                                                                                int64
	}
	if err := json.Unmarshal(raw, &e); err != nil {
		t.status = err.Error()
		return nil
	}
	switch e.Method {
	case "notify":
		if !t.extensionEvent(e.Message) {
			t.notify(e.Message)
		} else {
			return m.syncInstanceBackends()
		}
	case "setStatus":
		if e.StatusText == "" {
			delete(t.statuses, e.StatusKey)
		} else {
			t.statuses[e.StatusKey] = e.StatusText
		}
	case "setWidget":
		if e.WidgetLines == nil {
			delete(t.widgets, e.WidgetKey)
		} else {
			t.widgets[e.WidgetKey] = e.WidgetLines
		}
	case "setTitle":
		t.title = e.Title
	case "setWorkingMessage":
		t.status = e.Message
	case "set_editor_text":
		t.setValue(e.Text)
		m.resizeEditor(t)
	case "select", "confirm", "input", "editor":
		// Duplicate requests must not replace a partial answer or stack a question.
		if e.ID != "" {
			for _, existing := range t.dialogs {
				if existing.requestID == e.ID {
					return nil
				}
			}
		}
		d := m.newDialog(e.Method, e.Title, e.Message)
		d.requestID = e.ID
		if e.Timeout > 0 {
			d.deadline = time.Now().Add(time.Duration(e.Timeout) * time.Millisecond)
		}
		if e.Method == "confirm" {
			d.options = []option{{Label: "No", Value: "no"}, {Label: "Yes", Value: "yes"}}
		} else {
			for _, o := range e.Options {
				d.options = append(d.options, option{Label: o, Value: o})
			}
		}
		if e.Method == "editor" {
			d.editor.SetValue(e.Prefill)
		} else {
			d.editor.SetValue(e.DefaultValue)
		}
		d.editor.Area.Placeholder = e.Placeholder
		if e.Method == "input" {
			reason := m.openExtensionDialog(t, d, e.Title, e.Placeholder)
			if reason != "" {
				t.notify(reason)
				return respond(t, d, map[string]any{"cancelled": true})
			}
		}
		t.dialogs = append(t.dialogs, d)
		if t == m.current() {
			return m.focus(t)
		}
	}
	return nil
}
