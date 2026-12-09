package ui

import (
	"fmt"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/extensions/hostui"
)

func TestWorkingWorkerUsage(t *testing.T) {
	now := time.Unix(1700000000, 0)
	w := workingState{NewExtensions: func() workingUsageObserver { return extensionUsage{&hostui.Usage{}} }}
	workingApply(&w, `{"type":"agent_start"}`, now)
	workingApply(&w, workingFinal(1, 4), now)
	details := func(turns, last int) string {
		return fmt.Sprintf(`{"kind":"worker-ui","batchId":"batch-a","tasks":[{"index":0,"usage":{"input":%d,"cacheRead":20,"cacheWrite":5,"output":10,"turns":%d,"lastInput":%d}},{"index":1,"usage":{"input":30,"output":6}}]}`, 1000*turns, turns, last)
	}
	line := func() string { return ansi.Strip(w.line(now.Add(time.Second), config.Theme{})) }
	// Turn 2 shrinks below turn 1 (compaction); a late turn-1 snapshot is stale.
	for _, d := range []string{details(1, 500), details(2, 120), details(1, 500)} {
		workingApply(&w, `{"type":"tool_execution_update","toolCallId":"start","partialResult":{"details":`+d+`}}`, now)
	}
	workingApply(&w, `{"type":"tool_execution_end","toolCallId":"continue","result":{"details":`+details(2, 120)+`}}`, now)
	workingApply(&w, `{"type":"message_end","message":{"role":"toolResult","toolCallId":"continue","details":`+details(2, 120)+`}}`, now)
	// Main last turn 35 + worker A last turn 120; legacy task 1 has no lastInput.
	if got := line(); !strings.Contains(got, "1 turns · ↑155 ↓20 · 20.0 TPS") {
		t.Fatal(got)
	}
	// Separate concurrent batches add their own last turn even with equal indices.
	workingApply(&w, `{"type":"tool_execution_end","result":{"details":`+strings.ReplaceAll(details(3, 70), "batch-a", "batch-b")+`}}`, now)
	if got := line(); !strings.Contains(got, "↑225 ↓36") {
		t.Fatal(got)
	}
	// A completed turn without reliable usage clears the value, not falls back.
	workingApply(&w, `{"type":"tool_execution_update","partialResult":{"details":`+strings.ReplaceAll(details(4, 0), `,"lastInput":0`, "")+`}}`, now)
	if got := line(); !strings.Contains(got, "↑105 ↓36") {
		t.Fatal(got)
	}
	workingApply(&w, `{"type":"agent_settled"}`, now.Add(time.Second))
	frozen := w.line(now.Add(time.Second), config.Theme{})
	workingApply(&w, `{"type":"tool_execution_update","partialResult":{"details":`+details(9, 900)+`}}`, now)
	if w.line(now.Add(time.Hour), config.Theme{}) != frozen {
		t.Fatal("late worker update changed settled metrics")
	}
	workingApply(&w, `{"type":"agent_start"}`, now.Add(time.Hour))
	if !reflect.DeepEqual(w.Extensions, extensionUsage{&hostui.Usage{}}) || strings.Contains(w.line(now.Add(time.Hour), config.Theme{}), "↑") {
		t.Fatal("worker usage leaked into next run")
	}
}
