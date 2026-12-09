package ui

import (
	"fmt"
	"path/filepath"
	"time"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/render"
	"pi-goui/internal/core/session"
)

func (m *Model) recentDirectory() string {
	if m.selectedProject >= 0 && m.selectedProject < len(m.projects) {
		return m.projects[m.selectedProject].Cwd
	}
	return m.tabDirectory(m.current())
}

func (m *Model) sidebarContext() render.SidebarContext {
	directory := m.tabDirectory(m.current())
	context := render.SidebarContext{OnLeft: m.cfg.SidebarPosition == "left", Directory: directory, ProjectCount: len(m.projects), Usage: m.displayQuota(), TodoFrame: m.frame}
	if m.selectedProject >= 0 && m.selectedProject < len(m.projects) {
		context.ProjectName = m.projects[m.selectedProject].Name
		context.ProjectCwd = m.projects[m.selectedProject].Cwd
	}
	m.extendSidebar(&context)
	context.OpenCount = len(m.sidebarOpenTabs())
	context.OpenOffset = m.sidebarOpenOffset
	context.HistoryOffset = m.sidebarHistory.offset
	context.HistoryTabs = make(map[int]int)
	for i, item := range m.sidebarRecentEntries() {
		name := item.summary.Name
		if item.tab >= 0 {
			context.HistoryTabs[i] = item.tab
			// A newly opened tab may still be loading its transcript. Keep the
			// history row's label until the tab has a display name of its own.
			if liveName := session.DisplayName(m.tabs[item.tab].state); liveName != "" {
				name = liveName
			}
		}
		if name == "" {
			name = item.summary.FirstMessage
		}
		if name == "" {
			name = item.summary.ID
		}
		if name == "" && item.tab >= 0 {
			name = fmt.Sprintf("%d", item.tab+1)
		}
		context.History = append(context.History, name)
		context.HistoryDepth = append(context.HistoryDepth, item.depth)
	}
	if m.gitCwd == directory {
		context.Git = m.gitInfo
	}
	h := m.sidebarHistory
	if !h.pointerKnown || m.sidebarWidth() <= 0 {
		return context
	}
	t := m.current()
	layout := render.SidebarGeometry(m.height, context)
	// The highlighted step is the one whose detail is drawn, whether the
	// pointer rests on its row or inside that detail.
	context.TodoHovered = m.planHoverIndex(t, context, layout, h.pointerX, h.pointerY) + 1
	if m.sideContentContainsX(h.pointerX) && h.pointerY < m.height {
		if m.newMenuAllowed(t) {
			context.NewHover = m.newRowAction(h.pointerX, h.pointerY, layout)
		}
		// Like the detail, the row highlight never shows behind a modal or menu.
		row := h.pointerY - layout.HistoryStart
		if row >= 0 && row < layout.HistoryCount*render.SidebarHistoryRows && m.canShowSidebarTooltip(t) && !m.newMenuActive() {
			context.HistoryHovered = make([]bool, len(context.History))
			context.HistoryHovered[layout.HistoryOffset+row/render.SidebarHistoryRows] = true
		}
	}
	return context
}

func (m *Model) displayQuota() []render.PlanQuota {
	now := time.Now()
	var rows []render.PlanQuota
	if s := m.quotaSnapshot; s.LoggedIn {
		rows = append(rows, render.PlanQuota{Label: "Codex", Short: "Cx", RemainingPercent: s.RemainingPercent, ResetAt: s.ResetAt, Credits: s.Credits, UnlimitedCredits: s.UnlimitedCredits, Now: now})
	}
	if s := m.claudeSnapshot; s.LoggedIn {
		rows = append(rows, render.PlanQuota{Label: "Claude", Short: "Cl", RemainingPercent: s.Weekly.RemainingPercent, ResetAt: s.Weekly.ResetAt, Now: now})
		for _, w := range s.Models {
			rows = append(rows, render.PlanQuota{Label: w.Name, RemainingPercent: w.RemainingPercent, ResetAt: w.ResetAt, Now: now})
		}
	}
	return rows
}

// Render, click and tooltip all resolve the same threaded row order.
func (m *Model) sidebarSummaries() []session.Summary {
	list := append([]session.Summary(nil), m.sidebarHistory.sessions...)
	type identity struct{ path, id string }
	live := make(map[identity]*tab, len(m.tabs))
	for _, t := range m.tabs {
		if t.state.File != "" {
			key := identity{filepath.Clean(t.state.File), t.state.ID}
			if live[key] == nil {
				live[key] = t // Preserve the first matching tab's precedence.
			}
		}
	}
	for i, saved := range list {
		if saved.Path == "" {
			continue
		}
		if t := live[identity{filepath.Clean(saved.Path), saved.ID}]; t != nil {
			if t.state.Name != "" {
				list[i].Name = t.state.Name
			}
			if t.origin.ID == t.state.ID {
				list[i].ParentSession, list[i].Fork = t.origin.ParentSession, t.origin.Fork
			}
		}
	}
	return list
}

type sidebarEntry struct {
	summary    session.Summary
	depth, tab int
}

// A locally accepted prompt is activity even before its JSONL write or first
// disk scan. Keep the floor on the tab rather than mutating the scan cache.
func (m *Model) noteSidebarSubmission(t *tab) {
	stamp := time.Now().UnixMilli()
	for _, other := range m.tabs {
		stamp = max(stamp, other.lastSubmitted+1)
	}
	t.lastSubmitted = stamp
	m.sidebarHistory.tooltip = nil
	if t == m.current() {
		m.revealSidebar()
	}
}

func (m *Model) sidebarEntries() []sidebarEntry       { return m.buildSidebarEntries(true) }
func (m *Model) sidebarRecentEntries() []sidebarEntry { return m.buildSidebarEntries(false) }

func (m *Model) buildSidebarEntries(includeOtherOpen bool) []sidebarEntry {
	cwd := m.recentDirectory()
	var saved []session.Summary
	if m.sidebarHistory.cwd == cwd {
		saved = m.sidebarSummaries()
	}
	open := make(map[string]int)
	pending := make(map[string]int)
	for i, t := range m.tabs {
		if t.state.File != "" {
			open[filepath.Clean(t.state.File)] = i
		} else if t.lastSubmitted != 0 && t.state.ID != "" && m.tabDirectory(t) == cwd {
			if _, ambiguous := pending[t.state.ID]; ambiguous {
				pending[t.state.ID] = -1
			} else {
				pending[t.state.ID] = i
			}
		}
	}
	// Use the ID only during the brief interval where the new file is in the
	// scan but RPC hasn't reported its path. Copied files may share an ID.
	if len(pending) > 0 {
		paths := make(map[string]string)
		for _, s := range saved {
			if _, ok := pending[s.ID]; !ok {
				continue
			}
			if path, ok := paths[s.ID]; ok && path != s.Path {
				delete(pending, s.ID)
			}
			paths[s.ID] = s.Path
		}
	}
	seen := make(map[int]bool)
	tabs := make(map[int]int)
	list := saved[:0] // sidebarSummaries returns a private copy.
	seenPaths := make(map[string]bool, len(saved))
	for _, s := range saved {
		path := filepath.Clean(s.Path)
		if s.Path != "" {
			if seenPaths[path] {
				continue
			}
			seenPaths[path] = true
		}
		i, ok := open[path]
		if !ok {
			i, ok = pending[s.ID]
		}
		if ok && i >= 0 {
			if seen[i] {
				continue
			}
			tabs[len(list)] = i
			s.Modified = max(s.Modified, m.tabs[i].lastSubmitted)
			seen[i] = true
		}
		list = append(list, s)
	}
	var tail []sidebarEntry
	for i, t := range m.tabs {
		if seen[i] || t.unlistedDraft() {
			continue
		}
		s := session.Summary{Path: t.state.File, ID: t.state.ID, Name: t.state.Name, Modified: t.lastSubmitted}
		if t.lastSubmitted == 0 || m.tabDirectory(t) != cwd {
			if includeOtherOpen {
				tail = append(tail, sidebarEntry{s, 0, i})
			}
			continue
		}
		if t.origin.ID != "" && t.origin.ID == t.state.ID {
			s.ParentSession, s.Fork = t.origin.ParentSession, t.origin.Fork
		}
		tabs[len(list)] = i
		list = append(list, s)
	}
	entries := make([]sidebarEntry, 0, len(list)+len(tail))
	for _, row := range session.ThreadRows(list) {
		idx, ok := tabs[row.Index]
		if !ok {
			idx = -1
		}
		entries = append(entries, sidebarEntry{list[row.Index], row.Depth, idx})
	}
	// Navigate remaining open tabs in their displayed order.
	return append(entries, tail...)
}

// Cycle in the order of the active-session cards, never opening saved history.
func (m *Model) stepSidebarSession(delta int) tea.Cmd {
	tabs := m.sidebarOpenTabs()
	if len(tabs) == 0 {
		return nil
	}
	next := 0
	if delta < 0 {
		next = len(tabs) - 1
	}
	for i, idx := range tabs {
		if idx == m.active {
			next = (i + delta + len(tabs)) % len(tabs)
			break
		}
	}
	return m.activate(tabs[next])
}

func (m *Model) selectSidebarEntry(entry sidebarEntry) tea.Cmd {
	if entry.tab >= 0 {
		return m.activate(entry.tab)
	}
	return m.openRecentIn(entry.summary.Path, m.recentDirectory())
}

func (m *Model) sidebarOpenTabs() []int {
	var tabs []int
	for i, t := range m.tabs {
		if !t.unlistedDraft() {
			tabs = append(tabs, i)
		}
	}
	return tabs
}
func (m *Model) sidebarHistoryAt(index int) session.Summary {
	list := m.sidebarRecentEntries()
	if index < 0 || index >= len(list) {
		return session.Summary{}
	}
	return list[index].summary
}

// Hover uses the same inner card rectangle and scroll offset as rendering.
func (m *Model) sidebarSessionHoverIndex(layout render.SidebarLayout) int {
	t := m.current()
	h := m.sidebarHistory
	if t == nil || len(t.dialogs) > 0 || !h.pointerKnown || m.sidebarWidth() == 0 || !m.sideContentContainsX(h.pointerX) {
		return -1
	}
	row := h.pointerY - layout.OpenStart
	if row >= 0 && row < layout.OpenCount*render.SidebarSessionRows {
		return m.sidebarOpenTabs()[layout.OpenOffset+row/render.SidebarSessionRows]
	}
	return -1
}

func (m *Model) sidebarLayout() render.SidebarLayout {
	return render.SidebarGeometry(m.height, m.sidebarContext())
}
func (m *Model) revealSidebar() {
	ctx := m.sidebarContext()
	l := render.SidebarGeometry(m.height, ctx)
	m.sidebarOpenOffset = l.OpenOffset
	for row, tab := range m.sidebarOpenTabs() {
		if tab == m.active && l.OpenCount > 0 {
			m.sidebarOpenOffset = min(row, max(l.OpenOffset, row-l.OpenCount+1))
			break
		}
	}
	m.sidebarHistory.offset = l.HistoryOffset
	for row, tab := range ctx.HistoryTabs {
		if tab == m.active && l.HistoryCount > 0 {
			m.sidebarHistory.offset = min(row, max(l.HistoryOffset, row-l.HistoryCount+1))
			break
		}
	}
}

type sidebarHistoryCache struct {
	sessions  []session.Summary
	summaries session.SummaryCache
	offset    int
	checked   time.Time
}

type sidebarHistoryState struct {
	cache              map[string]sidebarHistoryCache
	tooltip            *sidebarTooltip
	pointerKnown       bool
	pointerX, pointerY int
	offset             int
	cwd                string
	sessions           []session.Summary
	summaries          session.SummaryCache
	pending            bool
	generation         uint64
	checked            time.Time
}

type sidebarHistoryMsg struct {
	openTab     int // only for a selector opened without a cached list
	hideCurrent bool
	generation  uint64
	cwd         string
	sessions    []session.Summary
	summaries   session.SummaryCache
	err         error
}

// Restore a directory immediately; disk refreshes never clear its visible list.
func (m *Model) restoreSidebarHistory() {
	cwd := m.recentDirectory()
	h := &m.sidebarHistory
	if h.cwd == cwd {
		return
	}
	if h.cache == nil {
		h.cache = make(map[string]sidebarHistoryCache)
	}
	if h.cwd != "" {
		checked := h.checked
		if h.pending {
			checked = time.Time{}
		}
		h.cache[h.cwd] = sidebarHistoryCache{sessions: h.sessions, summaries: h.summaries, offset: h.offset, checked: checked}
	}
	cached := h.cache[cwd]
	h.cwd, h.sessions, h.summaries, h.offset, h.checked = cwd, cached.sessions, cached.summaries, cached.offset, cached.checked
	h.pending = false
	h.tooltip = nil
	h.generation++ // Ignore a scan for the directory we just left.
}

func (m *Model) requestSidebarHistory(now time.Time) tea.Cmd {
	m.restoreSidebarHistory()
	cwd := m.recentDirectory()
	h := &m.sidebarHistory
	if m.opts.NoSession || h.pending || (cwd == h.cwd && now.Sub(h.checked) < 5*time.Second) {
		return nil
	}
	return m.scanHistory(cwd, now, 0, false)
}

func (m *Model) scanHistory(cwd string, now time.Time, openTab int, hideCurrent bool) tea.Cmd {
	h := &m.sidebarHistory
	h.pending = true
	h.checked = now
	h.generation++
	generation := h.generation
	root, summaries := m.cfg.AgentDir, h.summaries
	return func() tea.Msg {
		list, next, err := summaries.Refresh(root, cwd)
		return sidebarHistoryMsg{openTab: openTab, hideCurrent: hideCurrent, generation: generation, cwd: cwd, sessions: list, summaries: next, err: err}
	}
}

// One scan feeds both RECENTS and any open selector for this directory.
func (m *Model) applyHistoryList(v sidebarHistoryMsg) {
	h := &m.sidebarHistory
	if v.generation != h.generation {
		return
	}
	h.pending = false
	if h.cwd != v.cwd {
		h.offset = 0
	}
	h.cwd = v.cwd
	if v.err == nil {
		h.sessions, h.summaries = v.sessions, v.summaries
		if h.sessions == nil {
			h.sessions = []session.Summary{}
		} // distinguish a successful empty scan
		m.refreshDashboard()
		for _, t := range m.tabs {
			if m.tabDirectory(t) != v.cwd {
				continue
			}
			for _, d := range t.dialogs {
				if d.kind == "session" {
					m.refreshSessionOptions(t, d, v.sessions)
				}
			}
		}
	} else if t := m.current(); t != nil && len(t.dialogs) != 0 && t.dialogs[0].kind == "session" {
		t.status = v.err.Error()
	}
	if t := m.byID(v.openTab); t != nil && t == m.current() && m.tabDirectory(t) == v.cwd {
		if v.err != nil {
			t.status = v.err.Error()
		} else {
			m.sessionDialog(t, v.sessions, v.hideCurrent)
		}
	}
	m.sidebarHistory.offset = m.sidebarLayout().HistoryOffset
}

func (m *Model) requestGit(now time.Time) tea.Cmd {
	directory := m.tabDirectory(m.current())
	dashboard := m.showStartupInfo(m.current()) && m.cfg.Dashboard.Enabled("worktree")
	if m.gitPending || (directory == m.gitCwd && (!dashboard || m.gitWithLines) && now.Sub(m.gitChecked) < 5*time.Second) {
		return nil
	}
	m.gitPending = true
	m.gitChecked = now
	if dashboard {
		path := worktreeDiskPath(m.cfg.AgentDir, directory)
		live := m.git.worktreeCommand(directory, path)
		if m.worktreeCwd != directory {
			m.worktreeCwd, m.worktreeCache = directory, nil
			return tea.Batch(live, func() tea.Msg { return worktreePreviewMsg{directory, loadWorktreeStatus(path, now)} })
		}
		return live
	}
	return m.git.command(directory)
}
