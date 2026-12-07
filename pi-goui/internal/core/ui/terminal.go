package ui

import (
	"errors"
	"sync"
	"sync/atomic"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/render"
	"pi-goui/internal/runtime/terminal"
)

// The PTY is never an Agent session. Its only model messages carry the immutable
// tab ID; terminal bytes enter the view exclusively through emulator snapshots.
type terminalTab struct {
	cancelled     atomic.Bool
	session       *terminal.Session
	screen        string
	ended         bool
	width, height int
}

type terminalStartMsg struct {
	id      int
	session *terminal.Session
	err     error
}
type terminalFrameMsg struct {
	id      int
	session *terminal.Session
	screen  string
	ended   bool
}

// Own shells even when Bubble Tea quits before delivering the start result or
// running a tab's close command. Never hold the pool lock across process I/O.
type terminalPool struct {
	mu         sync.Mutex
	closed     bool
	operations sync.WaitGroup
	live       map[*terminal.Session]bool
}

func (p *terminalPool) start(owner *terminalTab, cwd string, w, h int) (*terminal.Session, error) {
	p.mu.Lock()
	if p.closed || owner.cancelled.Load() {
		p.mu.Unlock()
		return nil, errors.New("terminal closed")
	}
	p.operations.Add(1)
	p.mu.Unlock()
	defer p.operations.Done()
	s, err := terminal.Start(cwd, w, h)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	closed := p.closed || owner.cancelled.Load()
	if !closed {
		if p.live == nil {
			p.live = make(map[*terminal.Session]bool)
		}
		p.live[s] = true
	}
	p.mu.Unlock()
	if closed {
		s.Close()
		return nil, errors.New("terminal closed")
	}
	return s, nil
}
func (p *terminalPool) release(s *terminal.Session) tea.Cmd {
	if s == nil {
		return nil
	}
	return func() tea.Msg {
		p.mu.Lock()
		owned := p.live[s]
		delete(p.live, s)
		if owned {
			p.operations.Add(1)
		}
		p.mu.Unlock()
		if owned {
			defer p.operations.Done()
			s.Close()
		}
		return nil
	}
}
func (p *terminalPool) close() {
	p.mu.Lock()
	p.closed = true
	sessions := p.live
	p.live = nil
	p.mu.Unlock()
	p.operations.Wait()
	for s := range sessions {
		s.Close()
	}
}
func (m *Model) openTerminal() tea.Cmd {
	cwd := m.recentDirectory()
	w, h := m.mainWidth(), m.height
	owner := &terminalTab{width: w, height: h}
	t := m.newTab("", cwd, owner)
	t.state.Name = "Terminal"
	t.status = "Starting terminal…"
	id := t.id
	pool := &m.terminals
	return func() tea.Msg { s, err := pool.start(owner, cwd, w, h); return terminalStartMsg{id, s, err} }
}
func terminalFrame(id int, s *terminal.Session) tea.Cmd {
	return func() tea.Msg { _, ok := <-s.Updates(); return terminalFrameMsg{id, s, s.Snapshot(), !ok} }
}
func (m *Model) terminalStarted(v terminalStartMsg) tea.Cmd {
	t := m.byID(v.id)
	if t == nil || t.terminal == nil {
		return m.terminals.release(v.session)
	}
	if v.err != nil {
		t.status = "Terminal unavailable: " + render.Clean(v.err.Error())
		t.terminal.ended = true
		return nil
	}
	t.status = "Running"
	t.state.Name = v.session.ShellName() + " · " + render.DisplayPath(t.state.Cwd)
	t.terminal.session = v.session
	m.resizeTerminal(t)
	return terminalFrame(t.id, v.session)
}
func (m *Model) terminalUpdated(v terminalFrameMsg) tea.Cmd {
	t := m.byID(v.id)
	if t == nil || t.terminal == nil || t.terminal.session != v.session {
		return nil
	}
	t.terminal.screen = v.screen
	if v.ended {
		t.terminal.ended = true
		t.status = "Shell exited"
		t.terminal.session = nil
		return m.terminals.release(v.session)
	}
	return terminalFrame(t.id, v.session)
}
func (m *Model) resizeTerminal(t *tab) {
	s := t.terminal
	w, h := m.mainWidth(), m.height
	if s.session != nil && (s.width != w || s.height != h) {
		s.width, s.height = w, h
		s.session.Resize(w, h)
	}
}
func (m *Model) terminalKey(t *tab, k tea.KeyPressMsg, chord string) tea.Cmd {
	match := func(action string) bool { return m.cfg.Keys.Match(action, chord) }
	s := t.terminal
	// A live shell owns interrupts and EOF even if a shortcut is remapped.
	if chord != "ctrl+c" && chord != "ctrl+d" || s.ended {
		switch {
		case match("app.session.previous"):
			return m.stepSidebarSession(-1)
		case match("app.session.next"):
			return m.stepSidebarSession(1)
		case match("app.session.new"):
			return m.open("")
		case s.ended && match("app.exit"):
			return m.requestTabClose(t, false, true)
		}
	}
	if s.session != nil {
		s.session.SendKey(k)
	}
	return nil
}

// newRowAction maps a point to the + New session row's action: "chat" on the
// row itself, "more" on the cells around its trailing ⋯, or "". It is
// pure geometry so a click needs no preceding motion; the caller supplies the
// layout, keeping sidebarContext free of recursive layout queries.
func (m *Model) newRowAction(x, y int, layout render.SidebarLayout) string {
	if layout.NewRow < 0 || y != layout.NewRow || y >= m.height || !m.sideContentContainsX(x) {
		return ""
	}
	start, width := m.sidebarContentBounds()
	return render.SidebarNewHit(width, x-start)
}
