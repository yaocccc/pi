package ui

import (
	"strings"
	"testing"

	"pi-goui/internal/core/session"
)

func TestFirstSendRejectsUnavailableDraftSettings(t *testing.T) {
	for _, tc := range []struct {
		model, level string
		requests     int
	}{{"retired", "high", 1}, {"two", "retired", 3}} {
		m := testModel(t, "")
		owner := m.current()
		owner.draftSettings = draftSettings{model: session.ModelInfo{Provider: "fake", ID: tc.model}, thinking: tc.level}
		owner.setValue("original message")
		m.deferResumeSubmission(owner, false)
		owner.setValue("later draft")
		client, wire := fakeClient(t)
		owner.client = client
		owner.cycle.phase = cycleActive
		owner.resume.authoritative = true
		pending := owner.resume.submit
		cmd := m.sendResumeSubmission(owner, pending)
		if cmd == nil || m.flushResumeSubmission(owner) != nil {
			t.Fatal("duplicate preparation allowed")
		}
		if m.requestCall(owner, "set_thinking_level", map[string]any{"level": "low"}) != nil || m.cycleBackward(owner) != nil {
			t.Fatal("selection raced the pending prompt")
		}
		result := cmd().(draftSettingsReady)
		if result.err == nil {
			t.Fatal("invalid draft settings accepted")
		}
		m.addTab("") // Result belongs to the original tab even after focus changes.
		m.draftSettingsReady(result)
		if owner.resume.submit != nil || owner.promptEcho != nil || owner.editor.Value() != "original message\n\nlater draft" || !strings.Contains(owner.status, "Message not sent") || !owner.draftSettings.empty() {
			t.Fatal("failed submission not restored", owner.status, owner.editor.Value())
		}
		if m.draftSettingsReady(result) != nil || m.current().editor.Value() != "" {
			t.Fatal("duplicate result affected another draft")
		}
		rec := wireRecords(t, wire, tc.requests)
		if len(rec) != tc.requests {
			t.Fatal("unexpected commands", rec)
		}
		for _, r := range rec {
			if r["type"] == "prompt" {
				t.Fatal("prompt dispatched with invalid settings")
			}
		}
	}
}
