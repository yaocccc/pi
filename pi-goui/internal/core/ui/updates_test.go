package ui

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"pi-goui/internal/core/updates"
)

func TestStartupUpdateNoticeBelowWelcome(t *testing.T) {
	m := testModel(t, "")
	tab := m.current()
	tab.dead = true
	tab.setValue("keep draft")
	m.Update(updateCheckMsg{report: updates.Report{LatestVersion: "1.2.4", Packages: []updates.Package{{}}}})
	m.document(tab)
	if strings.Contains(tab.doc.FullText(), "Updates available") || !strings.Contains(m.updates.notice, "Pi 1.2.4") {
		t.Fatal("update notice should stay outside the dashboard")
	}
	if len(tab.dialogs) != 0 || tab.editor.Value() != "keep draft" {
		t.Fatal("background check interrupted interaction")
	}
}

func TestStartupCheckFailuresStaySilent(t *testing.T) {
	for _, result := range []updateCheckMsg{
		{err: errors.New("SECRET registry credentials")},
		{report: updates.Report{Offline: true}},
		{report: updates.Report{Unsupported: "unsupported"}},
		{report: updates.Report{CurrentVersion: "1.2.3"}},
	} {
		m := testModel(t, "")
		m.Update(result)
		if m.updates.notice != "" || len(m.current().dialogs) != 0 {
			t.Fatal("unexpected notification")
		}
	}
}

func TestUpdateConfigUsesSelectedPiAndOfflineFlag(t *testing.T) {
	m := testModel(t, "")
	t.Setenv("PI_BIN", "/selected/pi")
	m.opts.Bin = ""
	m.opts.PiArgs = []string{"--offline"}
	cfg := m.updateConfig()
	if cfg.PiBin != "/selected/pi" || cfg.AgentDir != m.cfg.AgentDir || !cfg.Offline {
		t.Fatalf("wrong check target: %+v", cfg)
	}
	m.opts.Bin = "/explicit/pi"
	if m.updateConfig().PiBin != "/explicit/pi" {
		t.Fatal("PI_BIN overrode explicit executable")
	}
}

func TestUpdateReaderCloseCancelsAndPreventsLateStarts(t *testing.T) {
	r := newUpdateReader()
	defer r.close()
	started, done := make(chan struct{}), make(chan struct{})
	r.check = func(ctx context.Context, _ updates.Config) (updates.Report, error) {
		close(started)
		<-ctx.Done()
		return updates.Report{}, ctx.Err()
	}
	go func() { _ = r.command(updates.Config{})(); close(done) }()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("check not started")
	}
	r.close()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("check not reaped")
	}
	late := r.command(updates.Config{})().(updateCheckMsg)
	if !errors.Is(late.err, context.Canceled) {
		t.Fatal("late command started after shutdown")
	}
}

func TestInitSchedulesBackgroundCheck(t *testing.T) {
	m := testModel(t, "")
	m.updates.reader.check = func(context.Context, updates.Config) (updates.Report, error) {
		return updates.Report{LatestVersion: "1.2.4"}, nil
	}
	batch := m.Init()().(tea.BatchMsg)
	result, ok := batch[len(batch)-1]().(updateCheckMsg)
	if !ok || result.report.LatestVersion != "1.2.4" {
		t.Fatal("startup check missing")
	}
}
