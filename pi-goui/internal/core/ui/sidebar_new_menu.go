package ui

import (
	"strings"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/render"
)

// newMenuState is the submenu opened by clicking the + New session row's ⋯.
// It belongs to the tab, project and window size it was opened in; any change
// closes it rather than moving it under a different context.
type newMenuState struct {
	open          bool
	tab, project  int
	width, height int
}

const newMenuLabel = "+ >_"

// newMenuBox is the framed submenu in main-relative coordinates.
type newMenuBox struct{ x, y, width, height int }

func (b newMenuBox) contains(x, y int) bool {
	return x >= b.x && x < b.x+b.width && y >= b.y && y < b.y+b.height
}

// itemContains covers the single item row inside the frame.
func (b newMenuBox) itemContains(x, y int) bool {
	return y == b.y+1 && x > b.x && x < b.x+b.width-1
}

func (m *Model) newMenuAllowed(t *tab) bool {
	return m.canShowSidebarTooltip(t) && m.footerPopupKind(t) == "" && !m.inspectorFullscreen()
}

// newMenuActive checks the menu's context without consulting sidebar geometry,
// so sidebarContext can call it.
func (m *Model) newMenuActive() bool {
	s, t := m.newMenu, m.current()
	return s.open && t != nil && t.id == s.tab && m.selectedProject == s.project &&
		m.width == s.width && m.height == s.height && m.newMenuAllowed(t)
}

// placeNewMenu right-aligns the menu under the ⋯ (above it without room
// below), wholly inside the sidebar and clear of its divider.
func (m *Model) placeNewMenu(layout render.SidebarLayout) (newMenuBox, bool) {
	if layout.NewRow < 0 || layout.NewRow >= m.height {
		return newMenuBox{}, false
	}
	start, width := m.sidebarContentBounds()
	box := newMenuBox{width: ansi.StringWidth(newMenuLabel) + 4, height: 3}
	box.x = max(start, start+width+1-box.width) // Right edge on the padding after ⋯.
	if box.x+box.width > start+width+1 {
		return newMenuBox{}, false
	}
	box.y = layout.NewRow + 1
	if box.y+box.height > m.height {
		box.y = layout.NewRow - box.height
	}
	if box.y < 0 {
		return newMenuBox{}, false
	}
	return box, true
}

func (m *Model) newMenuGeometry() (newMenuBox, bool) {
	if !m.newMenuActive() {
		return newMenuBox{}, false
	}
	return m.placeNewMenu(m.sidebarLayout())
}

// openNewMenu does nothing when the menu cannot be shown in full.
func (m *Model) openNewMenu(t *tab) {
	if !m.newMenuAllowed(t) {
		return
	}
	m.newMenu = newMenuState{open: true, tab: t.id, project: m.selectedProject, width: m.width, height: m.height}
	if _, ok := m.newMenuGeometry(); !ok {
		m.newMenu = newMenuState{}
	}
}

// syncNewMenu drops a menu whose context changed, so it never reappears
// after a dialog closes or the user returns to the tab.
func (m *Model) syncNewMenu() {
	if m.newMenu.open && !m.newMenuActive() {
		m.newMenu = newMenuState{}
	}
}

// clickNewMenu consumes every click while the menu is open: only its item acts.
func (m *Model) clickNewMenu(x, y int) (tea.Cmd, bool) {
	box, ok := m.newMenuGeometry()
	if !ok {
		return nil, false
	}
	if box.itemContains(x, y) {
		m.newMenu = newMenuState{}
		return m.openTerminal(), true
	}
	if !box.contains(x, y) {
		m.newMenu = newMenuState{}
	}
	return nil, true
}

// newMenuKey lets the open menu handle Esc and Enter; other keys close it and
// continue to their usual target.
func (m *Model) newMenuKey(chord string) (tea.Cmd, bool) {
	if _, ok := m.newMenuGeometry(); !ok {
		return nil, false
	}
	m.newMenu = newMenuState{}
	switch {
	case m.cfg.Keys.Match("tui.select.cancel", chord):
		return nil, true
	case m.cfg.Keys.Match("tui.select.confirm", chord):
		return m.openTerminal(), true
	}
	return nil, false
}

func (m *Model) overlayNewMenu(view string) string {
	box, ok := m.newMenuGeometry()
	if !ok {
		return view
	}
	color := m.cfg.Theme.Text
	if h := m.sidebarHistory; h.pointerKnown && box.itemContains(h.pointerX, h.pointerY) {
		color = m.cfg.Theme.Accent
	}
	p := popupLayout{x: box.x, y: box.y, width: box.width, height: box.height, inner: box.width - 4}
	rows := strings.Split(view, "\n")
	x := box.x + m.mainScreenX()
	for i, line := range m.projectFrame([]string{m.paint(newMenuLabel, color)}, p) {
		if y := box.y + i; y < len(rows) {
			rows[y] = popupBackdropSlice(rows[y], 0, x) + line + popupBackdropSlice(rows[y], x+box.width, m.width)
		}
	}
	return strings.Join(rows, "\n")
}
