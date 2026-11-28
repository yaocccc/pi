package ui

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/updates"
)

type updateState struct {
	reader *updateReader
	notice string
}

type updateCheckMsg struct {
	report updates.Report
	err    error
}

// Cancel and reap an active check at shutdown, including commands started late.
type updateReader struct {
	mu     sync.Mutex
	ctx    context.Context
	cancel context.CancelFunc
	check  func(context.Context, updates.Config) (updates.Report, error)
}

func newUpdateReader() *updateReader {
	ctx, cancel := context.WithCancel(context.Background())
	return &updateReader{ctx: ctx, cancel: cancel, check: updates.Check}
}

func (r *updateReader) close() {
	r.cancel()
	r.mu.Lock()
	r.mu.Unlock()
}

func (r *updateReader) command(cfg updates.Config) tea.Cmd {
	return func() tea.Msg {
		r.mu.Lock()
		defer r.mu.Unlock()
		if err := r.ctx.Err(); err != nil {
			return updateCheckMsg{err: err}
		}
		report, err := r.check(r.ctx, cfg)
		return updateCheckMsg{report: report, err: err}
	}
}

func (m *Model) updateConfig() updates.Config {
	bin := m.opts.Bin
	if bin == "" {
		bin = os.Getenv("PI_BIN")
	}
	cfg := updates.Config{PiBin: bin, AgentDir: m.cfg.AgentDir}
	for _, arg := range m.opts.PiArgs {
		if arg == "--offline" {
			cfg.Offline = true
		}
	}
	return cfg
}

func (m *Model) receiveUpdateCheck(msg updateCheckMsg) {
	if msg.err != nil || !msg.report.HasUpdates() {
		return
	}
	var items []string
	if msg.report.LatestVersion != "" {
		items = append(items, "Pi "+msg.report.LatestVersion)
	}
	if n := len(msg.report.Packages); n > 0 {
		items = append(items, fmt.Sprintf("%d extension package(s)", n))
	}
	m.updates.notice = "↑ Updates available: " + strings.Join(items, " · ")
	m.current().notify(m.updates.notice + " · Run pi update to update.")
}

func (m *Model) showStartupInfo(t *tab) bool {
	return (t.newSession || t.resume.preview || t.resume.authoritative) && len(t.state.Items) == 0 && t.promptEcho == nil
}
