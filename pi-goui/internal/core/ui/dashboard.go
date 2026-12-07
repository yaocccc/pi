package ui

import (
	"fmt"
	"strings"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/render"
	"pi-goui/internal/core/session"
)

func (m *Model) activityHoverAt(t *tab, x, y, height int) (render.ActivityCell, bool) {
	if !m.showStartupInfo(t) || t.selection.dragging || m.panelResize.dragging || len(t.dialogs) > 0 || m.searching != "" || y < 0 || y >= height || x < 0 || x >= m.mainWidth() {
		return render.ActivityCell{}, false
	}
	return t.doc.DashboardActivityAt(t.offset+y, x)
}

// Composite a non-interactive tooltip over the viewport, leaving document rows
// (including the totals and selection geometry) unchanged.
func (m *Model) overlayActivityTooltip(t *tab, view string, height int) string {
	h := &m.sidebarHistory
	if !h.pointerKnown {
		return view
	}
	cell, ok := m.activityHoverAt(t, h.pointerX, h.pointerY, height)
	if !ok {
		return view
	}
	label := fmt.Sprintf("%d turns", cell.Count)
	if cell.Count == 1 {
		label = "1 turn"
	}
	w := m.mainWidth()
	date := cell.Date.Format(time.DateOnly)
	labels := []string{date, label}
	if height < 4 {
		labels = []string{date + " · " + label}
	}
	bw := 0
	for _, s := range labels {
		bw = max(bw, ansi.StringWidth(s))
	}
	bw = min(w, bw+4)
	bx := h.pointerX + 1
	if bx+bw > w {
		bx = max(0, h.pointerX-bw)
	}
	y := h.pointerY
	body := make([]string, len(labels))
	for i, s := range labels {
		body[i] = m.paint(s, m.cfg.Theme.Text)
	}
	if bw >= 5 && height >= len(body)+2 {
		body = popupFrame(body, popupLayout{width: bw, inner: bw - 4, height: len(body) + 2}, func(s string) string { return m.paint(s, m.cfg.Theme.Border) }, false)
	} else {
		for i := range body {
			body[i] = fitLine(body[i], bw)
		}
	}
	by := max(0, min(height-len(body), y-len(body)/2))
	if bx <= h.pointerX && h.pointerX < bx+bw {
		if y >= len(body) {
			by = y - len(body)
		} else if y+1+len(body) <= height {
			by = y + 1
		}
	}
	rows := strings.Split(view, "\n")
	for i, line := range body {
		bg := rows[by+i]
		rows[by+i] = popupBackdropSlice(bg, 0, bx) + line + popupBackdropSlice(bg, bx+bw, w)
	}
	return strings.Join(rows, "\n")
}

func (m *Model) refreshDashboard() {
	if t := m.current(); t != nil && m.showStartupInfo(t) {
		t.invalidateDocument()
	}
}

func (m *Model) dashboardDocument(t *tab) render.Document {
	key := func(action, preferred, fallback string) string {
		s := m.compactKey(action, preferred)
		switch {
		case s == "—":
			return fallback
		case strings.HasPrefix(s, "^"):
			return strings.ToUpper(s)
		case s == "shift+tab":
			return "Shift+Tab"
		}
		return s
	}
	d := render.Dashboard{Welcome: m.cfg.DashboardWelcome, Layout: m.cfg.Dashboard, Date: time.Now(), Shortcuts: []render.DashboardShortcut{
		{Key: key("app.model.select", "ctrl+l", "/model"), Label: "Select model"},
		{Key: key("app.thinking.cycle", "shift+tab", "Unbound"), Label: "Thinking level"},
		{Key: key("app.session.resume", "ctrl+y", "/resume"), Label: "Resume session"},
		{Key: "/hotkeys", Label: "All shortcuts"},
	}}
	d.Quotas = m.displayQuota()
	cwd := m.tabDirectory(t)
	if cwd == m.gitCwd && m.gitWithLines {
		d.Git, d.GitReady = m.gitInfo, true
	} else if cwd == m.worktreeCwd {
		d.Git = m.worktreeCache
		d.GitCached = d.Git != nil
	}
	if !m.opts.NoSession {
		d.StatsLoading = !m.activity.failed && (m.activity.window == nil || m.activity.window.Stats == nil)
		if m.activity.window != nil {
			d.Activity = m.activity.window
		} else if !m.activity.failed {
			now := m.activity.checked
			if now.IsZero() {
				now = time.Now()
			}
			window := session.NewActivityWindow(now)
			d.Activity, d.ActivityLoading = &window, true
		}
	}
	return d.Document(m.mainWidth(), m.transcriptHeight(t), m.cfg.Theme)
}
