package ui

import (
	"strings"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/render"
	"pi-goui/internal/core/session"
)

type sidebarTooltip struct {
	x, y, width, height int
	rows                []string
	summary             session.Summary
	plan                *planTooltip
}

// Keep the wrapped goal while the pointer moves into the floating pane. The
// visible sidebar projection, not the cached text, decides which step exists.
type planTooltip struct {
	tab, index, width int
	step              session.PlanStep
	lines             []string
	offset, maxOffset int
}

const recentDeleteLabel = " 删除 "

func (b sidebarTooltip) contains(x, y int) bool {
	return x >= b.x && x < b.x+b.width && y >= b.y && y < b.y+b.height
}
func (b sidebarTooltip) deleteRect() hitRect {
	w := ansi.StringWidth(recentDeleteLabel)
	return hitRect{x: b.x + b.width - 1 - w, y: b.y + 1, width: w}
}
func (m *Model) trackRecentTooltip(x, y int) {
	h := &m.sidebarHistory
	// The plan or viewport can change while the pointer rests on its row.
	// When entering the popup, carry the currently painted step, not the
	// one that happened to be there at the last motion event.
	if h.pointerKnown && m.sideContentContainsX(h.pointerX) && !m.sideContentContainsX(x) {
		if box, ok := m.sidebarHistoryTooltip(m.current()); ok && box.plan != nil && box.contains(x, y) {
			h.tooltip = &box
		}
	}
	h.pointerKnown, h.pointerX, h.pointerY = true, x, y
	if m.sideContentContainsX(x) || (h.tooltip != nil && h.tooltip.contains(x, y)) {
		if box, ok := m.sidebarHistoryTooltip(m.current()); ok {
			h.tooltip = &box
			return
		}
	}
	h.tooltip = nil
}

func (m *Model) canShowSidebarTooltip(t *tab) bool {
	return t != nil && len(t.dialogs) == 0 && !t.selection.dragging && !m.panelResize.dragging && m.searching == "" && m.sidebarWidth() > 0
}

func (m *Model) sidebarHistoryTooltip(t *tab) (sidebarTooltip, bool) {
	if !m.canShowSidebarTooltip(t) || m.newMenuActive() {
		return sidebarTooltip{}, false
	}
	h := m.sidebarHistory
	inside := h.tooltip != nil && h.tooltip.contains(h.pointerX, h.pointerY)
	if inside && h.tooltip.plan == nil {
		return *h.tooltip, true
	}
	if !h.pointerKnown || (!inside && !m.sideContentContainsX(h.pointerX)) {
		return sidebarTooltip{}, false
	}
	ctx := m.sidebarContext()
	layout := render.SidebarGeometry(m.height, ctx)
	if row := h.pointerY - layout.TodoStart; inside || (row >= 0 && row < layout.TodoCount) {
		index := ctx.TodoHovered - 1
		if index < 0 {
			return sidebarTooltip{}, false
		}
		box, ok := m.planDetailTooltip(t, layout.TodoStart+index-layout.TodoOffset, index, ctx.Todo[index])
		return box, ok && (!inside || box.contains(h.pointerX, h.pointerY))
	}
	index := -1
	for i, hovered := range ctx.HistoryHovered {
		if hovered {
			index = i
			break
		}
	}
	if index < 0 {
		return sidebarTooltip{}, false
	}
	name := strings.Join(strings.Fields(render.Clean(ctx.History[index])), " ")
	stamp := "—"
	summary := m.sidebarHistoryAt(index)
	if _, open := ctx.HistoryTabs[index]; open && summary.Path == "" {
		return sidebarTooltip{}, false
	}
	if modified := summary.Modified; modified > 0 {
		stamp = time.UnixMilli(modified).Local().Format("2006-01-02 15:04:05")
	}
	itemY := layout.HistoryStart + (index-layout.HistoryOffset)*render.SidebarHistoryRows
	box, ok := m.sidebarDetailTooltip(itemY, name, stamp)
	box.summary = summary
	return box, ok
}

// Resolve the hovered step without wrapping text or rendering a popup for hit tests.
func (m *Model) planHoverIndex(t *tab, ctx render.SidebarContext, layout render.SidebarLayout, x, y int) int {
	if layout.TodoCount == 0 || !m.canShowSidebarTooltip(t) || m.newMenuActive() || m.footerPopupKind(t) != "" {
		return -1
	}
	h := m.sidebarHistory
	index := layout.TodoOffset + y - layout.TodoStart
	inside := h.tooltip != nil && h.tooltip.plan != nil && h.tooltip.contains(x, y)
	if inside {
		p := h.tooltip.plan
		index = p.index
		if p.tab != t.id || index < layout.TodoOffset || index >= layout.TodoOffset+layout.TodoCount || p.step != ctx.Todo[index] {
			return -1
		}
	} else if !m.sideContentContainsX(x) || y < layout.TodoStart || y >= layout.TodoStart+layout.TodoCount {
		return -1
	}
	return index
}

func (m *Model) sidebarDetailTooltip(itemY int, title, detail string) (sidebarTooltip, bool) {
	width := min(40, m.sidebarWidth()-2)
	if width < 12 {
		return sidebarTooltip{}, false
	}
	inner := width - 4
	titleRows := strings.Split(ansi.Hardwrap(title, inner, false), "\n")
	detailRows := strings.Split(ansi.Hardwrap(detail, inner, false), "\n")
	maxTitleRows := m.height - 2 - len(detailRows) - 3 // Frame and blank separator.
	if maxTitleRows < 1 {
		return sidebarTooltip{}, false
	}
	if len(titleRows) > maxTitleRows {
		titleRows = titleRows[:maxTitleRows]
		titleRows[maxTitleRows-1] = ansi.Truncate(titleRows[maxTitleRows-1], inner-1, "") + "…"
	}
	return m.sidebarDetailFrame(itemY, width, titleRows, detailRows), true
}

func (m *Model) planDetailTooltip(t *tab, itemY, index int, step session.PlanStep) (sidebarTooltip, bool) {
	width := min(40, m.sidebarWidth()-2)
	capacity := m.height - 6 // Top/bottom margins, frame, spacer and one status line.
	if width < 12 || capacity < 1 {
		return sidebarTooltip{}, false
	}
	p := planTooltip{tab: t.id, index: index, width: width, step: step}
	if cached := m.sidebarHistory.tooltip; cached != nil && cached.plan != nil {
		old := cached.plan
		if old.tab == p.tab && old.index == index && old.step == step && old.width == width {
			p = *old
		}
	}
	if p.lines == nil {
		p.lines = strings.Split(ansi.Hardwrap(render.Clean(step.Goal), width-4, true), "\n")
	}
	p.maxOffset = max(0, len(p.lines)-capacity)
	p.offset = min(p.offset, p.maxOffset)
	status := strings.Join(strings.Fields(render.Clean(step.Status)), " ")
	if p.maxOffset > 0 {
		status = "↕ " + status
	}
	box := m.sidebarDetailFrame(itemY, width, p.lines[p.offset:min(len(p.lines), p.offset+capacity)], []string{status})
	box.plan = &p
	return box, true
}

func (m *Model) sidebarDetailFrame(itemY, width int, titleRows, detailRows []string) sidebarTooltip {
	rows := render.SidebarDetailFrame(titleRows, detailRows, width, m.cfg.Theme)
	x := max(0, m.sideX()-width+3)
	if m.cfg.SidebarPosition == "left" {
		x = -3
	}
	return sidebarTooltip{x: x, y: min(max(1, itemY-1), m.height-1-len(rows)), width: width, height: len(rows), rows: rows}
}

func (m *Model) overlaySidebarHistoryTooltip(t *tab, view string) string {
	box, ok := m.sidebarHistoryTooltip(t)
	if !ok {
		return view
	}
	r := box.deleteRect()
	h := m.sidebarHistory
	showDelete := box.summary.Path != "" && box.contains(h.pointerX, h.pointerY) && nearInspectorButton(r, h.pointerX, h.pointerY)
	box.x += m.mainScreenX()
	rows := strings.Split(view, "\n")
	for i, line := range box.rows {
		if box.y+i == r.y && showDelete {
			start := r.x + m.mainScreenX() - box.x
			line = popupBackdropSlice(line, 0, start) + m.paint(recentDeleteLabel, m.inspectorButtonColor(r)) + popupBackdropSlice(line, start+r.width, box.width)
		}
		y := box.y + i
		if y >= len(rows) {
			break
		}
		rows[y] = popupBackdropSlice(rows[y], 0, box.x) + line + popupBackdropSlice(rows[y], box.x+box.width, m.width)
	}
	return strings.Join(rows, "\n")
}
