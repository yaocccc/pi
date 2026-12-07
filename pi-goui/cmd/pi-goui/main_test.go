package main

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"pi-goui/internal/core/session"
)

func TestCheckSummarySanitizesBackendFields(t *testing.T) {
	var s session.State
	s.Model.Provider = "prov\x1b]0;pwned\x07ider"
	s.Model.ID = "model\nFAKE LINE\u202e\x9d"
	s.Thinking = "high\r\x1b[2J"
	for _, tc := range []struct {
		state, want string
	}{
		{`{"isStreaming":true}`, "streaming=true"},
		{`{"isStreaming":false}`, "streaming=false"},
		{`{"isStreaming":"\u001b[2Jyes"}`, "streaming=unknown"},
		{`{}`, "streaming=unknown"},
	} {
		got := checkSummary(&s, json.RawMessage(tc.state))
		if strings.ContainsAny(got, "\x1b\x07\r\n\u202e\x9d") || strings.Contains(got, "pwned") {
			t.Fatalf("unsanitized summary for %s: %q", tc.state, got)
		}
		if !strings.Contains(got, "model=provider/model FAKE LINE") || !strings.Contains(got, "thinking=high") || !strings.Contains(got, tc.want) {
			t.Fatalf("summary for %s = %q, want %q", tc.state, got, tc.want)
		}
	}
}

type failingCloser struct{ err error }

func (c failingCloser) Close() error { return c.err }

func TestCloseIntoJoinsCleanupFailure(t *testing.T) {
	primary, cleanup := errors.New("primary"), errors.New("writer exit unconfirmed")
	err := error(nil)
	closeInto(&err, failingCloser{cleanup})
	if !errors.Is(err, cleanup) {
		t.Fatalf("clean return hid the cleanup failure: %v", err)
	}
	err = primary
	closeInto(&err, failingCloser{cleanup})
	if !errors.Is(err, primary) || !errors.Is(err, cleanup) {
		t.Fatalf("joined error lost a cause: %v", err)
	}
	err = nil
	closeInto(&err, failingCloser{})
	if err != nil {
		t.Fatalf("successful close produced %v", err)
	}
}
