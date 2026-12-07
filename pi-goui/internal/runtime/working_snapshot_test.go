package runtime

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestWorkingLocalRunAndBoundedLedger(t *testing.T) {
	start := time.Unix(1700000000, 0)
	var state WorkingState
	apply := func(raw string, offset time.Duration) { state.Apply(json.RawMessage(raw), start.Add(offset)) }
	apply(`{"type":"agent_start"}`, 0)
	apply(`{"type":"turn_start","turnIndex":0}`, 0)
	apply(`{"type":"message_end","message":{"role":"assistant","id":"a","timestamp":1,"content":[{"type":"text","text":"one"}],"usage":{"input":100,"output":200}}}`, time.Second)
	apply(`{"type":"turn_start","turnIndex":1}`, 2*time.Second)
	apply(`{"type":"message_update","message":{"role":"assistant","id":"b","timestamp":2,"content":[{"type":"thinking","thinking":"in progress"}],"usage":{"input":51000,"output":165}}}`, 3*time.Second)
	if v := state.View(); !v.Active || v.Turn != 2 || v.Input != 51000 || v.Output != 365 || !v.Started.Equal(start) {
		t.Fatalf("run: %+v", v)
	}
	apply(`{"type":"message_end","message":{"role":"assistant","id":"a","timestamp":1,"content":[{"type":"text","text":"one"}],"usage":{"input":100,"output":200}}}`, 4*time.Second)
	if state.View().Output != 365 || !state.Current {
		t.Fatal("duplicate final counted against current turn")
	}
	apply(`{"type":"agent_end"}`, 5*time.Second)
	if !state.View().Active {
		t.Fatal("agent_end settled the run")
	}
	apply(`{"type":"agent_settled"}`, 27*time.Second)
	if v := state.View(); v.Active || !v.Ended.Equal(start.Add(27*time.Second)) {
		t.Fatalf("settled: %+v", v)
	}
	state.Dismiss()
	if state.View().Present {
		t.Fatal("dismiss retained local presentation")
	}
	apply(`{"type":"agent_start"}`, time.Minute)
	if v := state.View(); !v.Active || !v.Present || v.Input != 0 || v.Output != 0 {
		t.Fatalf("new run retained totals: %+v", v)
	}
	for i := 0; i < workingDedupLimit+5; i++ {
		apply(fmt.Sprintf(`{"type":"message_end","message":{"role":"assistant","id":"%d","content":[{"type":"text","text":"body"}],"usage":{"input":2,"output":1}}}`, i), time.Minute)
	}
	if len(state.Finished) != workingDedupLimit || len(state.Order) != workingDedupLimit || state.View().Output != workingDedupLimit+5 {
		t.Fatal("completion ledger no longer bounded/cumulative")
	}
}

// The snapshot counts at most workingPartLimit blocks and must not pay for the
// rest of a legal frame: allocations follow the limit, not the block count.
func TestWorkingSnapshotMaterializesBoundedParts(t *testing.T) {
	const blocks = 50 * workingPartLimit
	raw := `{"role":"assistant","content":[` + strings.TrimSuffix(strings.Repeat(`{"type":"text","text":"abcd"},`, blocks), ",") + `]}`
	m, ok := workingDecode(json.RawMessage(raw))
	if !ok {
		t.Fatal("fixture rejected")
	}
	size := len(m.Content)
	var state WorkingState
	allocs := testing.AllocsPerRun(1, func() {
		state = WorkingState{}
		state.snapshot(m)
	})
	if len(state.Parts) != workingPartLimit || state.estimate() != workingPartLimit {
		t.Fatalf("parts=%d estimate=%v", len(state.Parts), state.estimate())
	}
	if allocs > 10*workingPartLimit {
		t.Fatalf("snapshot allocated for all %d blocks: %v allocations", blocks, allocs)
	}
	if len(m.Content) != size {
		t.Fatal("snapshot truncated the original message")
	}
	for _, content := range []string{`null`, `[]`} {
		state.Parts = map[int]workingPart{7: {kind: "text", text: 4}}
		state.snapshot(workingMessage{Role: "assistant", Content: json.RawMessage(content)})
		if len(state.Parts) != 0 {
			t.Fatalf("content %s kept stale parts", content)
		}
	}
	for _, content := range []string{`"text"`, `[{"type":"text","text":"ab"},{"type":7}]`} {
		state.Parts = map[int]workingPart{7: {kind: "text", text: 4}}
		state.snapshot(workingMessage{Role: "assistant", Content: json.RawMessage(content)})
		if len(state.Parts) != 1 || state.Parts[7].text != 4 {
			t.Fatalf("unreadable content %s replaced parts: %v", content, state.Parts)
		}
	}
}
