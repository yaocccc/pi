package render

import (
	"testing"

	"pi-goui/internal/core/session"
)

func TestContextLabel(t *testing.T) {
	percent, tokens := 12.34, 132000
	for _, tc := range []struct {
		name  string
		state session.State
		want  string
	}{
		{"known", session.State{Model: session.ModelInfo{ContextWindow: 1000000}, Stats: session.Stats{ContextPercent: &percent, ContextTokens: &tokens}}, "12.3% 132K/1M"},
		{"derived percent", session.State{Model: session.ModelInfo{ContextWindow: 1000000}, Stats: session.Stats{ContextTokens: &tokens}}, "13.2% 132K/1M"},
		// Unknown parts are left out, never shown as placeholders or zero.
		{"percent only", session.State{Stats: session.Stats{ContextPercent: &percent}}, "12.3%"},
		{"percent and window", session.State{Model: session.ModelInfo{ContextWindow: 1000000}, Stats: session.Stats{ContextPercent: &percent}}, "12.3%"},
		{"window only", session.State{Model: session.ModelInfo{ContextWindow: 1000000}}, ""},
		{"tokens without window", session.State{Stats: session.Stats{ContextTokens: &tokens}}, ""},
		{"unknown", session.State{}, ""},
	} {
		if got := ContextLabel(tc.state); got != tc.want {
			t.Fatalf("%s: %q, want %q", tc.name, got, tc.want)
		}
	}
}
