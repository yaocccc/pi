package ui

import (
	tea "charm.land/bubbletea/v2"
	"encoding/json"
	"fmt"
	"github.com/charmbracelet/x/ansi"
	"os"
	"path/filepath"
	"pi-goui/internal/core/render"
	"pi-goui/internal/core/session"
	"strings"
	"testing"
	"time"
)

func TestUnifiedSidebarDeduplicatesLiveSessionAndKeepsDraft(t *testing.T) {
	m := testModel(t, "")
	live := m.current()
	live.state.File = filepath.Join(t.TempDir(), "live.jsonl")
	live.state.Name = "Live"
	m.addTab("")
	m.current().editor.SetValue("draft")
	m.sidebarHistory = sidebarHistoryState{cwd: m.recentDirectory(), sessions: []session.Summary{{Path: live.state.File, Name: "stale"}, {Path: live.state.File, Name: "duplicate"}}}
	ctx := m.sidebarContext()
	if len(ctx.History) != 1 || ctx.History[0] != "Live" || ctx.HistoryTabs[0] != 0 {
		t.Fatalf("expected only the saved session: %+v", ctx.History)
	}
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: m.sideX() + 3, Y: m.sidebarLayout().HistoryStart})
	if m.current() != live || len(m.tabs) != 2 || m.tabs[1].editor.Value() != "draft" {
		t.Fatal("merged row did not reuse live session or preserve draft")
	}
	m.open("")
	if m.current().editor.Value() != "draft" || len(m.tabs) != 2 || len(m.sidebarOpenTabs()) != 2 {
		t.Fatal("New session did not list and recover the existing draft")
	}
}

func TestSidebarKeepsSavedTitleWhileOpeningSession(t *testing.T) {
	for _, tc := range []struct{ name, first, want string }{
		{"Saved title", "First message", "Saved title"},
		{"", "First message", "First message"},
		{"", "", "saved-id"},
	} {
		t.Run(tc.want, func(t *testing.T) {
			m := testModel(t, "")
			file := actionFile(t, "saved-id")
			m.sidebarHistory = sidebarHistoryState{cwd: m.recentDirectory(), sessions: []session.Summary{{
				Path: file, ID: "saved-id", Name: tc.name, FirstMessage: tc.first,
			}}}
			// Select the row but do not run its asynchronous preview command.
			m.selectSidebarEntry(m.sidebarEntries()[0])
			if m.current().state.File != file {
				t.Fatal("saved session not opened")
			}
			for _, id := range []string{"", "saved-id"} {
				m.current().state.ID = id
				if names := m.sidebarContext().History; len(names) != 1 || names[0] != tc.want {
					t.Fatalf("before preview (ID %q): got %q, want %q", id, names, tc.want)
				}
			}
			m.current().state.Name = "Updated title"
			if got := m.sidebarContext().History[0]; got != "Updated title" {
				t.Fatalf("live title not applied: %q", got)
			}
		})
	}
}

func TestNewSessionListsOneReusableLocalDraft(t *testing.T) {
	m := testModel(t, "")
	m.width, m.height = 120, 36
	if len(m.sidebarOpenTabs()) != 0 {
		t.Fatal("startup created an active session")
	}
	clickNew := func() {
		m.mouse(tea.Mouse{Button: tea.MouseLeft, X: m.sideX() + 3, Y: m.sidebarLayout().NewRow})
	}
	clickNew()
	draft := m.current()
	clickNew()
	if l := m.sidebarLayout(); l.OpenCount != 1 || l.HistoryCount != 0 || len(m.tabs) != 1 || m.current() != draft || !strings.Contains(ansi.Strip(m.View().Content), "A quiet place to work.") || !draft.draftOnly() {
		t.Fatalf("repeated click should keep one local empty conversation: %+v", l)
	}
	m.openRecent(actionFile(t, "saved"))
	if m.current() == draft || len(m.sidebarOpenTabs()) != 2 {
		t.Fatal("opening history replaced the explicitly opened empty session")
	}
	clickNew()
	if m.current() != draft || len(m.tabs) != 2 || draft.state.File != "" || draft.client != nil {
		t.Fatal("New session did not return to the same local draft")
	}
}

func TestSidebarRecentNameAndOpenSessionStatus(t *testing.T) {
	m := testModel(t, "")
	m.width, m.height = 120, 36
	file := actionFile(t, "loading")
	m.sidebarHistory = sidebarHistoryState{cwd: m.recentDirectory(), sessions: []session.Summary{{Path: file, ID: "loading", Name: "Saved title"}}}
	if l := m.sidebarLayout(); l.HistoryCount != 1 || l.OpenCount != 0 {
		t.Fatalf("blank draft appeared in sidebar: %+v", l)
	}
	// Do not run the preview command: both lists must keep the cached name now.
	m.selectSidebarEntry(m.sidebarRecentEntries()[0])
	live := m.current()
	live.unread = 2
	l := m.sidebarLayout()
	if l.OpenCount != 1 || l.HistoryCount != 1 || l.OpenStart <= l.NewRow || l.HistoryStart >= l.NewRow {
		t.Fatalf("unexpected separated layout: %+v", l)
	}
	rows := strings.Split(m.View().Content, "\n")
	side := func(y int) string { return ansi.Cut(ansi.Strip(rows[y]), m.mainWidth(), m.width) }
	recent, open := side(l.HistoryStart), side(l.OpenStart)
	if !strings.Contains(recent, "Saved title") || strings.ContainsAny(recent, "+✓") || !strings.Contains(side(l.OpenStart+1), "Saved title") || !strings.Contains(open, "done +2") {
		t.Fatalf("recent %q, open %q", recent, open)
	}
	for _, y := range []int{l.HistoryStart, l.OpenStart, l.OpenStart + 1} {
		m.mouse(tea.Mouse{Button: tea.MouseLeft, X: m.sideX() + 3, Y: y})
		if m.current() != live || len(m.tabs) != 1 {
			t.Fatal("row click duplicated loaded tab")
		}
	}
}

func TestSubmissionPromotesThreadBeforeRPCAndSurvivesStaleScan(t *testing.T) {
	m := testModel(t, "")
	child := m.current()
	child.state.ID, child.state.File = "child", "/child.jsonl"
	list := []session.Summary{
		{ID: "newer", Path: "/other.jsonl", Modified: 30},
		{ID: "parent", Path: "/parent.jsonl", Modified: 20},
		{ID: "child", Path: child.state.File, ParentSession: "/parent.jsonl", Modified: 10},
	}
	cwd := m.recentDirectory()
	m.sidebarHistory = sidebarHistoryState{cwd: cwd, sessions: list}
	child.setValue("send this")
	if got := m.sidebarEntries(); got[0].summary.ID != "newer" {
		t.Fatal("typing alone changed recency")
	}
	// Do not run the returned start command: ordering must be visible before RPC.
	if cmd := m.submit(child, false); cmd == nil || child.client != nil {
		t.Fatal("expected deferred cold submission")
	}
	check := func() {
		rows := m.sidebarEntries()
		if len(rows) != 3 || rows[0].summary.ID != "parent" || rows[1].tab != 0 || rows[1].depth != 1 || rows[1].summary.Modified <= 30 {
			t.Fatalf("submitted thread did not move together: %+v", rows)
		}
	}
	check()
	m.applyHistoryList(sidebarHistoryMsg{cwd: cwd, sessions: list})
	check()
	if list[2].Modified != 10 {
		t.Fatal("local activity mutated disk scan")
	}
}

func TestNewSubmissionMergesWhenDiskIdentityArrives(t *testing.T) {
	m := testModel(t, "")
	owner := m.current()
	cwd := m.recentDirectory()
	m.sidebarHistory = sidebarHistoryState{cwd: cwd, sessions: []session.Summary{{ID: "older", Path: "/older", Modified: 1}}}
	owner.setValue("  ")
	m.submit(owner, false)
	if len(m.sidebarEntries()) != 1 || owner.lastSubmitted != 0 {
		t.Fatal("empty submit promoted a draft")
	}
	owner.setValue("first prompt")
	m.submit(owner, false)
	if rows := m.sidebarEntries(); len(rows) != 2 || rows[0].tab != 0 {
		t.Fatalf("new submission must appear above saved history immediately: %+v", rows)
	}
	owner.state.ID = "new"
	list := []session.Summary{{ID: "older", Path: "/older", Modified: owner.lastSubmitted + 2}, {ID: "new", Path: "/new", Modified: owner.lastSubmitted + 1}}
	m.applyHistoryList(sidebarHistoryMsg{cwd: cwd, sessions: list})
	if rows := m.sidebarEntries(); len(rows) != 2 || rows[1].tab != 0 || rows[1].summary.Modified != list[1].Modified {
		t.Fatalf("newer disk activity must win without duplicating the tab: %+v", rows)
	}
	owner.state.File = "/new"
	if rows := m.sidebarEntries(); len(rows) != 2 || rows[1].tab != 0 {
		t.Fatalf("RPC file assignment duplicated the tab: %+v", rows)
	}
}

func TestSubmissionOutsideProjectKeepsProjectHistoryFirst(t *testing.T) {
	m := testModel(t, "")
	local := m.current()
	cwd := m.tabDirectory(local)
	m.sidebarHistory = sidebarHistoryState{cwd: cwd, sessions: []session.Summary{{ID: "saved", Path: "/saved", Modified: 1}}}
	foreign := m.addTab("")
	foreign.state.Cwd = t.TempDir()
	foreign.setValue("foreign prompt")
	m.submit(foreign, false)
	m.activate(0)
	rows := m.sidebarEntries()
	if len(rows) != 2 || rows[0].summary.ID != "saved" || rows[1].tab != 1 {
		t.Fatalf("foreign open tab displaced project history: %+v", rows)
	}
}

func TestQueuedSubmissionPromotesImmediatelyAndOnlyOnce(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	tab.client, _ = fakeClient(t)
	tab.state.File, tab.state.Busy = "/busy", true
	m.sidebarHistory = sidebarHistoryState{cwd: m.recentDirectory(), sessions: []session.Summary{{Path: "/other", Modified: 10}, {Path: "/busy", Modified: 1}}}
	tab.setValue("follow up")
	cmd := m.submit(tab, true)
	stamp := tab.lastSubmitted
	if cmd == nil || stamp == 0 || !tab.sending || m.sidebarEntries()[0].tab != 0 {
		t.Fatal("queued prompt did not immediately promote busy session")
	}
	tab.setValue("still a draft")
	m.submit(tab, true)
	if tab.lastSubmitted != stamp || tab.editor.Value() != "still a draft" {
		t.Fatal("rejected in-flight submission changed recency or draft")
	}
}

func TestSidebarHistoryLoadsAllRecentSessions(t *testing.T) {
	m := testModel(t, "")
	dir := filepath.Join(m.cfg.AgentDir, "sessions")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 7; i++ {
		path := filepath.Join(dir, fmt.Sprintf("%d.jsonl", i))
		data, _ := json.Marshal(map[string]string{"type": "session", "id": fmt.Sprint(i), "cwd": m.tabDirectory(m.current())})
		if err := os.WriteFile(path, append(data, '\n'), 0600); err != nil {
			t.Fatal(err)
		}
		stamp := time.Unix(int64(i+1), 0)
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
	}
	cmd := m.requestSidebarHistory(time.Now())
	if cmd == nil {
		t.Fatal("missing initial history load")
	}
	msg := cmd().(sidebarHistoryMsg)
	if msg.err != nil || len(msg.sessions) != 7 || msg.sessions[0].ID != "6" || msg.sessions[4].ID != "2" {
		t.Fatalf("unexpected recent history: %+v", msg)
	}
	m.Update(msg)
	if len(m.sidebarContext().History) != 7 {
		t.Fatal("history not presented")
	}
	if m.requestSidebarHistory(time.Now()) != nil {
		t.Fatal("history refresh not throttled")
	}
	if m.requestSidebarHistory(time.Now().Add(6*time.Second)) == nil {
		t.Fatal("history not refreshed")
	}
}

func TestSidebarHistoryHeadingDoesNotCollapse(t *testing.T) {
	m := testModel(t, "")
	m.width, m.height = 120, 36
	m.sidebarHistory = sidebarHistoryState{cwd: m.tabDirectory(m.current()), sessions: []session.Summary{{Name: "Saved"}}}
	before := m.sidebarLayout()
	click := tea.Mouse{Button: tea.MouseLeft, X: m.mainWidth() + 3, Y: before.HistoryRow}
	m.mouse(click)
	if m.sidebarLayout() != before || m.sidebarLayout().HistoryCount != 1 {
		t.Fatal("heading click changed history layout")
	}
}

func TestSidebarNewRowHitbox(t *testing.T) {
	m := testModel(t, "")
	m.width, m.height = 120, 36
	layout := m.sidebarLayout()
	contentX, contentWidth := m.sidebarContentBounds()
	chatStart, chatEnd := newRowSpan(t, m, "chat")
	before := len(m.tabs)
	for _, outside := range []int{contentX - 1, contentX + contentWidth} {
		m.mouse(tea.Mouse{Button: tea.MouseLeft, X: outside, Y: layout.NewRow})
		if len(m.tabs) != before || m.current().explicitNew {
			t.Fatal("outside New session row opened session")
		}
	}
	m.mouse(tea.Mouse{Button: tea.MouseLeft, X: chatEnd - 1, Y: layout.NewRow})
	if chatStart != contentX || len(m.tabs) != before || !m.current().draftOnly() || m.current().terminal != nil {
		t.Fatal("New session row did not open session")
	}
}

func TestSidebarHistoryHoverFollowsPointer(t *testing.T) {
	m := testModel(t, "")
	m.width, m.height = 120, 20 // Leave room for a full three-entry scroll.
	m.sidebarHistory.cwd = m.tabDirectory(m.current())
	m.current().state.File = "/saved/0.jsonl"
	for i := 0; i < 15; i++ {
		m.sidebarHistory.sessions = append(m.sidebarHistory.sessions, session.Summary{Name: fmt.Sprint(i), Path: fmt.Sprintf("/saved/%d.jsonl", i)})
	}
	if len(m.sidebarContext().HistoryHovered) != 0 {
		t.Fatal("current session highlighted without pointer")
	}
	layout := m.sidebarLayout()
	move := func(x, y int) { m.Update(tea.MouseMotionMsg{X: x, Y: y}) }
	x := m.mainWidth() + 3
	move(x, layout.HistoryStart)
	if h := m.sidebarContext().HistoryHovered; len(h) != 15 || !h[0] {
		t.Fatal("name hover missing")
	}
	move(x, layout.HistoryStart+1)
	if h := m.sidebarContext().HistoryHovered; len(h) != 15 || !h[1] || h[0] {
		t.Fatal("adjacent entry hover missing")
	}
	move(x, layout.HistoryStart)
	m.Update(tea.MouseWheelMsg{Button: tea.MouseWheelDown, X: x, Y: layout.HistoryStart})
	if h := m.sidebarContext().HistoryHovered; len(h) != 15 || !h[3] || h[0] {
		t.Fatal("scroll retained stale hover index")
	}
	move(1, layout.HistoryStart)
	if len(m.sidebarContext().HistoryHovered) != 0 {
		t.Fatal("hover remained outside sidebar")
	}
	move(x, layout.HistoryStart)
	m.Update(sidebarHistoryMsg{generation: m.sidebarHistory.generation, cwd: m.sidebarHistory.cwd, sessions: nil})
	if h := m.sidebarContext().HistoryHovered; len(h) != 0 {
		t.Fatal("removed history row retained hover")
	}
	if m.View().MouseMode != tea.MouseModeAllMotion {
		t.Fatal("hover motion events not enabled")
	}
}

func TestSidebarHistoryScrollingAndRefresh(t *testing.T) {
	m := testModel(t, "")
	m.width, m.height = 120, 37
	m.current().materialized = true
	for i := 0; i < 30; i++ {
		m.addTab("").materialized = true
	}
	m.activate(0)
	cwd := m.tabDirectory(m.current())
	for i := 0; i < 12; i++ {
		m.sidebarHistory.sessions = append(m.sidebarHistory.sessions, session.Summary{Name: fmt.Sprint(i)})
	}
	m.sidebarHistory.cwd = cwd
	before := m.sidebarLayout()
	wheel := tea.MouseWheelMsg{Button: tea.MouseWheelDown, X: m.mainWidth() + 3, Y: before.HistoryStart + before.HistoryCount*render.SidebarHistoryRows - 1}
	m.Update(wheel)
	if m.sidebarHistory.offset != 2 || m.sidebarOpenOffset != 0 || m.sidebarLayout().NewRow != before.NewRow {
		t.Fatal("history wheel moved open tabs or New session")
	}
	for i := 0; i < 20; i++ {
		m.Update(wheel)
	}
	if m.sidebarHistory.offset != 2 {
		t.Fatal("history did not clamp at bottom")
	}
	wheel.Y = before.NewRow
	m.Update(wheel)
	if m.sidebarHistory.offset != 2 {
		t.Fatal("New session wheel scrolled open tabs")
	}
	wheel.Y = before.OpenStart
	m.Update(wheel)
	if m.sidebarOpenOffset != 3 || m.sidebarHistory.offset != 2 {
		t.Fatal("open-tab wheel changed history")
	}
	for wheel.Y = 1; wheel.Y < before.ProjectRow; wheel.Y++ {
		m.Update(wheel)
	}
	if m.sidebarOpenOffset != 3 || m.sidebarHistory.offset != 2 {
		t.Fatal("stats wheel displaced navigation")
	}
	m.Update(sidebarHistoryMsg{generation: m.sidebarHistory.generation, cwd: cwd, sessions: m.sidebarHistory.sessions[:6]})
	if m.sidebarHistory.offset != 0 {
		t.Fatal("refresh did not clamp history offset")
	}
	m.Update(sidebarHistoryMsg{generation: m.sidebarHistory.generation, cwd: "different", sessions: m.sidebarHistory.sessions})
	if m.sidebarHistory.offset != 0 {
		t.Fatal("directory change did not reset history")
	}
}

func TestSidebarRecentsStayCappedOnResize(t *testing.T) {
	m := testModel(t, "")
	m.addTab("")
	m.sidebarHistory.cwd = m.tabDirectory(m.current())
	for i := range 30 {
		m.sidebarHistory.sessions = append(m.sidebarHistory.sessions, session.Summary{Name: fmt.Sprint(i)})
	}
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 20})
	m.sidebarHistory.offset = 0
	short := m.sidebarLayout()
	m.Update(tea.MouseWheelMsg{Button: tea.MouseWheelDown, X: m.sideX() + 3, Y: short.HistoryStart})
	if short.HistoryCount <= 0 || short.HistoryCount > 10 || m.sidebarHistory.offset != 3 {
		t.Fatalf("compact list should still scroll: %+v, offset %d", short, m.sidebarHistory.offset)
	}
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 42})
	tall := m.sidebarLayout()
	if tall.HistoryCount != 10 || tall.Capacity < len(m.tabs) {
		t.Fatalf("spare rows should go to recents without hiding open tabs: %+v", tall)
	}
	last := tall.HistoryStart + (tall.HistoryCount-1)*render.SidebarHistoryRows
	m.Update(tea.MouseMotionMsg{X: m.sideX() + 3, Y: last})
	if hover := m.sidebarContext().HistoryHovered; len(hover) != 30 || !hover[tall.HistoryOffset+tall.HistoryCount-1] {
		t.Fatal("hover missed the last expanded history row")
	}
	m.Update(tea.WindowSizeMsg{Width: 120, Height: 80})
	if l := m.sidebarLayout(); l.HistoryCount != 10 || l.HistoryOffset != tall.HistoryOffset {
		t.Fatalf("taller sidebar should retain the ten-row viewport and scroll position: %+v", l)
	}
	for range 10 {
		m.Update(tea.MouseWheelMsg{Button: tea.MouseWheelDown, X: m.sideX() + 3, Y: last})
	}
	if l := m.sidebarLayout(); l.HistoryOffset+l.HistoryCount != 30 {
		t.Fatalf("last recent should remain reachable: %+v", l)
	}
}

func TestSidebarHistoryClickPreservesWorkAndReusesOpenTab(t *testing.T) {
	m := testModel(t, "")
	m.width, m.height = 120, 20
	path := actionFile(t, "saved")
	m.sidebarHistory = sidebarHistoryState{cwd: m.tabDirectory(m.current()), offset: 1, sessions: []session.Summary{{Name: "offscreen"}, {Path: path, Name: "Saved"}, {}, {}, {}, {}, {}, {}, {}, {}, {}}}
	current := m.current()
	current.editor.SetValue("unsent draft")
	click := tea.Mouse{Button: tea.MouseLeft, X: m.mainWidth() + 3, Y: m.sidebarLayout().HistoryStart}
	m.mouse(click)
	if len(current.dialogs) != 0 || len(m.tabs) != 2 || m.current() == current || current.editor.Value() != "unsent draft" || m.current().state.File != sessionPath(path) {
		t.Fatal("history click did not preserve draft in its original tab")
	}
	other := m.current()
	m.activate(0)
	m.sidebarHistory.offset = 1
	m.mouse(click)
	if m.current() != other || len(m.tabs) != 2 || current.editor.Value() != "unsent draft" {
		t.Fatal("history click did not reuse existing tab")
	}
}
