package ui

import (
	"strings"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/render"
)

// The plan-usage row itself never changes on hover; its detail opens once the
// pointer has rested there.
const usageHoverDelay = 200 * time.Millisecond

type usageHoverState struct {
	seq       uint64
	on, shown bool
}
type usageHoverMsg struct{ seq uint64 }

// usageRowAt reports whether main-relative (x, y) is on the sidebar's
// plan-usage row.
func (m *Model) usageRowAt(x, y int) bool {
	if !m.canShowSidebarTooltip(m.current()) || !m.sideContentContainsX(x) {
		return false
	}
	return y == m.sidebarLayout().UsageRow // -1 without signed-in plans
}

// trackUsageHover restarts the delay whenever the pointer enters or leaves the
// row, so a stale timer can never open the detail.
func (m *Model) trackUsageHover(x, y int) tea.Cmd {
	h := &m.usageHover
	on := m.usageRowAt(x, y)
	if on == h.on {
		return nil
	}
	h.seq++
	h.on, h.shown = on, false
	if !on {
		return nil
	}
	seq := h.seq
	return tea.Tick(usageHoverDelay, func(time.Time) tea.Msg { return usageHoverMsg{seq} })
}

func (m *Model) receiveUsageHover(v usageHoverMsg) {
	if h := &m.usageHover; v.seq == h.seq && h.on {
		h.shown = true
	}
}

// usagePopup is the framed detail and its screen position: it opens upward
// from the row and covers the sidebar's columns except its divider.
func (m *Model) usagePopup() (rows []string, x, y int, ok bool) {
	h := m.sidebarHistory
	if !m.usageHover.shown || !h.pointerKnown || !m.usageRowAt(h.pointerX, h.pointerY) {
		return nil, 0, 0, false
	}
	rows = render.PlanUsageFrame(m.displayQuota(), m.sidebarWidth()-1, m.cfg.Theme)
	y = h.pointerY - len(rows)
	if y < 0 {
		return nil, 0, 0, false
	}
	if m.cfg.SidebarPosition != "left" { // The divider is the sidebar's first column.
		x = m.width - m.sidebarWidth() + 1
	}
	return rows, x, y, true
}

func (m *Model) overlayUsagePopup(view string) string {
	box, x, y, ok := m.usagePopup()
	if !ok {
		return view
	}
	width := ansi.StringWidth(box[0])
	rows := strings.Split(view, "\n")
	for i, line := range box {
		if y+i < len(rows) {
			rows[y+i] = popupBackdropSlice(rows[y+i], 0, x) + line + popupBackdropSlice(rows[y+i], x+width, m.width)
		}
	}
	return strings.Join(rows, "\n")
}
