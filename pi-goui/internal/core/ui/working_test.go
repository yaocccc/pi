package ui

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/charmbracelet/x/ansi"
	"pi-goui/internal/core/config"
	"pi-goui/internal/core/render"
	"pi-goui/internal/extensions/hostui"
)

func workingApply(w *workingState, raw string, now time.Time) { w.apply(json.RawMessage(raw), now) }
func workingFinal(stamp, output int) string {
	return fmt.Sprintf(`{"type":"message_end","message":{"role":"assistant","timestamp":%d,"content":[{"type":"text","text":"completed"}],"usage":{"input":10,"cacheRead":20,"cacheWrite":5,"output":%d}}}`, stamp, output)
}
func TestWorkingLifecycleAndMetrics(t *testing.T) {
	now := time.Unix(1700000000, 0)
	w := workingState{}
	theme := config.Theme{Accent: "1 turns23456", Success: "#345678", Muted: "#567890"}
	if w.line(now, theme) != "" {
		t.Fatal("working before a run")
	}
	workingApply(&w, `{"type":"response","command":"prompt","success":true}`, now)
	if w.Present {
		t.Fatal("prompt acknowledgment started work")
	}
	workingApply(&w, `{"type":"agent_start"}`, now)
	workingApply(&w, `{"type":"turn_start","turnIndex":0}`, now)
	workingApply(&w, `{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"abcdefgh"}}`, now)
	line := ansi.Strip(w.line(now.Add(time.Second), theme))
	for _, s := range []string{"1 turns", "1s", "↓2", "2.0 TPS"} {
		if !strings.Contains(line, s) {
			t.Fatalf("missing %q: %s", s, line)
		}
	}
	workingApply(&w, workingFinal(1, 4), now.Add(2*time.Second))
	line = ansi.Strip(w.line(now.Add(2*time.Second), theme))
	if !strings.Contains(line, "1 turns · ↑35 ↓4 · 2.0 TPS · 2s") {
		t.Fatal(line)
	}
	workingApply(&w, `{"type":"agent_end"}`, now.Add(2*time.Second))
	if !w.Active {
		t.Fatal("agent_end falsely completed")
	}
	workingApply(&w, `{"type":"agent_settled"}`, now.Add(3*time.Second))
	line = w.line(now.Add(4*time.Second), theme)
	if !strings.HasPrefix(ansi.Strip(line), "✓") || line != w.line(now.Add(time.Hour), theme) {
		t.Fatal("completion did not freeze")
	}
	if strings.Contains(line, "[48;") {
		t.Fatal("background color")
	}
	workingApply(&w, `{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"late"}}`, now.Add(5*time.Second))
	if line != w.line(now.Add(6*time.Second), theme) {
		t.Fatal("late event changed completed metrics")
	}
	workingApply(&w, `{"type":"agent_start"}`, now.Add(time.Hour))
	if w.Total.Output != 0 || w.Turn != 0 || !w.Active {
		t.Fatal("new run leaked previous metrics")
	}
}
func TestWorkingLatestContextWithWorkers(t *testing.T) {
	now := time.Unix(1, 0)
	w := workingState{NewExtensions: func() workingUsageObserver { return extensionUsage{&hostui.Usage{}} }}
	workingApply(&w, `{"type":"agent_start"}`, now)
	workingApply(&w, workingFinal(1, 4), now)
	workingApply(&w, `{"type":"tool_execution_update","partialResult":{"details":{"kind":"worker-ui","batchId":"a","tasks":[{"index":0,"usage":{"input":100,"cacheRead":900,"output":6,"turns":1,"lastInput":100}}]}}}`, now)
	check := func(want string) {
		t.Helper()
		if line := ansi.Strip(w.line(now, config.Theme{})); !strings.Contains(line, want) {
			t.Fatalf("want %q in %s", want, line)
		}
	}
	check("↑135 ↓10")
	workingApply(&w, `{"type":"message_start","message":{"role":"assistant","timestamp":2,"content":[]}}`, now)
	check("↑135 ↓10")
	workingApply(&w, `{"type":"message_update","message":{"role":"assistant","timestamp":2,"content":[],"usage":{"input":5,"cacheRead":10,"cacheWrite":5,"output":0}}}`, now)
	check("↑120 ↓10")
	workingApply(&w, `{"type":"message_end","message":{"role":"assistant","timestamp":2,"content":[],"usage":{"input":5,"cacheRead":10,"cacheWrite":5,"output":2}}}`, now)
	check("↑120 ↓12")
	workingApply(&w, workingFinal(1, 4), now)
	check("↑120 ↓12")
}

func TestWorkingSnapshotsDuplicatesAndTurns(t *testing.T) {
	now := time.Unix(1, 0)
	var w workingState
	workingApply(&w, `{"type":"agent_start"}`, now)
	snapshot := `{"type":"message_update","message":{"role":"assistant","timestamp":1,"content":[{"type":"text","text":"abcdefgh"}],"usage":{"input":2,"cacheRead":20,"cacheWrite":5,"output":0}}}`
	workingApply(&w, snapshot, now)
	workingApply(&w, snapshot, now)
	if (w.view().Output-w.Total.Output) != 2 || w.Turn != 1 || w.Live.Input != 27 {
		t.Fatalf("snapshots accumulate: %+v", w)
	}
	workingApply(&w, workingFinal(1, 4), now)
	workingApply(&w, workingFinal(1, 4), now)
	if w.Total.Input != 35 || w.Total.Output != 4 || w.Turn != 1 {
		t.Fatal("duplicate final counted")
	}
	workingApply(&w, `{"type":"message_update","message":{"role":"assistant","timestamp":1,"content":[{"type":"text","text":"completed"}]}}`, now)
	if w.Current {
		t.Fatal("late final snapshot reopened message")
	}
	workingApply(&w, `{"type":"message_start","message":{"role":"assistant","timestamp":2,"content":[]}}`, now)
	workingApply(&w, `{"type":"message_update","assistantMessageEvent":{"type":"thinking_delta","contentIndex":0,"delta":"12345678"}}`, now)
	workingApply(&w, workingFinal(1, 4), now)
	if !w.Current || (w.view().Output-w.Total.Output) != 2 || w.Turn != 2 {
		t.Fatal("late duplicate cleared next turn")
	}
	workingApply(&w, workingFinal(2, 6), now)
	if w.Total.Output != 10 || w.Total.Input != 35 {
		t.Fatalf("final totals %+v", w.Total)
	}
	var other workingState
	if other.line(now, config.Theme{}) != "" {
		t.Fatal("session state leaked")
	}
}
func TestWorkingNativeFinalAndUnicodeToolEstimate(t *testing.T) {
	now := time.Unix(1, 0)
	var w workingState
	workingApply(&w, `{"type":"agent_start"}`, now)
	workingApply(&w, `{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"😀😀"}}`, now)
	if (w.view().Output - w.Total.Output) != 1 {
		t.Fatal("estimate must count JS UTF16 characters")
	}
	workingApply(&w, `{"type":"message_update","assistantMessageEvent":{"type":"toolcall_end","contentIndex":1,"toolCall":{"name":"read","arguments":{"path":"a"}}}}`, now)
	expected := float64((4 + 4 + len(`{"path":"a"}`) + 3) / 4)
	if (w.view().Output - w.Total.Output) != expected {
		t.Fatalf("tool estimate %v, want %v", (w.view().Output - w.Total.Output), expected)
	}
	final := `{"role":"assistant","timestamp":1,"content":[{"type":"text","text":"done"}],"usage":{"input":1,"output":0}}`
	workingApply(&w, `{"type":"message_update","assistantMessageEvent":{"type":"done","message":`+final+`}}`, now)
	workingApply(&w, `{"type":"message_end","message":`+final+`}`, now)
	if w.Total.Output != 0 || w.Total.Input != 1 || w.Current {
		t.Fatal("authoritative zero or duplicate done/end mishandled")
	}
}
func TestWorkingAnimationAndBoundedDedup(t *testing.T) {
	now := time.Unix(1, 0)
	var w workingState
	workingApply(&w, `{"type":"agent_start"}`, now)
	theme := config.Theme{Text: "#cdd6f4", Muted: "#6c7086", Success: "#a6e3a1"}
	base := w.line(now, theme)
	bright := render.AnimateWorkingLine(base, theme, 0)
	dim := render.AnimateWorkingLine(base, theme, 3)
	if bright == dim || ansi.Strip(bright) != "1 turns · 0s" || ansi.Strip(dim) != ansi.Strip(bright) {
		t.Fatal("working highlight must flow in place without a spinner")
	}
	if ansi.StringWidth(bright) != ansi.StringWidth(dim) || strings.Contains(bright+dim, "[48;") {
		t.Fatal("highlight changed geometry or background")
	}
	for i := 0; i < 4096+5; i++ {
		workingApply(&w, workingFinal(i, 1), now)
	}
	if len(w.Finished) != 4096 || len(w.Order) != 4096 || w.Total.Output != 4096+5 {
		t.Fatal("dedup memory or totals not bounded correctly")
	}
}
func TestWorkingExplicitTurnsAndCorrection(t *testing.T) {
	now := time.Unix(1, 0)
	var w workingState
	workingApply(&w, `{"type":"agent_start"}`, now)
	workingApply(&w, `{"type":"turn_start","turnIndex":0}`, now)
	workingApply(&w, `{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"abcd"}}`, now)
	workingApply(&w, `{"type":"turn_start","turnIndex":0}`, now)
	if w.Turn != 1 || (w.view().Output-w.Total.Output) != 1 {
		t.Fatal("duplicate turn reset live data")
	}
	workingApply(&w, workingFinal(1, 4), now)
	workingApply(&w, workingFinal(1, 6), now)
	if w.Total.Output != 6 {
		t.Fatal("usage correction added instead of replaced")
	}
	workingApply(&w, `{"type":"turn_start","turnIndex":1}`, now)
	workingApply(&w, `{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"abcd"}}`, now)
	if w.Turn != 2 || (w.view().Output-w.Total.Output) != 1 {
		t.Fatal("explicit next turn")
	}
	workingApply(&w, `{"type":"agent_start"}`, now.Add(time.Second))
	if w.Total.Output != 6 {
		t.Fatal("duplicate start reset active run")
	}
}
