package input

import (
	"testing"

	tea "charm.land/bubbletea/v2"
	"github.com/rivo/uniseg"
)

// verticalTo starts at the end of the last line, puts the caret at the end of
// the first line with no sticky column, then performs the vertical move.
func verticalTo(t *testing.T, text, move string) Editor {
	t.Helper()
	e := editor()
	e.SetValue(text)
	if move == "tui.editor.cursorDown" {
		press(&e, "tui.editor.cursorUp")
	} else {
		press(&e, "tui.editor.cursorDown")
	}
	press(&e, "tui.editor.cursorLineEnd")
	press(&e, move)
	return e
}

func TestVerticalMoveSnapsToGraphemeBoundary(t *testing.T) {
	for _, tc := range []struct {
		name, text, move string
		line, col        int
	}{
		{"combining down", "x\ne\u0301z", "tui.editor.cursorDown", 1, 2},
		{"combining up", "e\u0301z\nx", "tui.editor.cursorUp", 0, 2},
		{"zwj emoji down", "ab\n👨\u200d👩\u200d👧z", "tui.editor.cursorDown", 1, 5},
		// Wide single-rune clusters keep Bubbles' existing column rounding.
		{"cjk down", "abc\n你好z", "tui.editor.cursorDown", 1, 2},
		{"cjk narrow target", "a\n你好z", "tui.editor.cursorDown", 1, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := verticalTo(t, tc.text, tc.move)
			if e.Area.Line() != tc.line || e.Area.Column() != tc.col {
				t.Fatalf("caret = %d:%d, want %d:%d", e.Area.Line(), e.Area.Column(), tc.line, tc.col)
			}
		})
	}
}

func TestEditsAfterVerticalMoveKeepWholeGraphemes(t *testing.T) {
	for _, tc := range []struct {
		name, text, action, typed, want string
	}{
		{"combining backward", "x\ne\u0301z", "tui.editor.deleteCharBackward", "", "x\nz"},
		{"combining forward", "x\ne\u0301z", "tui.editor.deleteCharForward", "", "x\ne\u0301"},
		{"combining insert", "x\ne\u0301z", "", "Q", "x\ne\u0301Qz"},
		{"zwj backward", "ab\n👨\u200d👩\u200d👧z", "tui.editor.deleteCharBackward", "", "ab\nz"},
		{"zwj insert", "ab\n👨\u200d👩\u200d👧z", "", "Q", "ab\n👨\u200d👩\u200d👧Qz"},
		{"cjk backward", "abc\n你好z", "tui.editor.deleteCharBackward", "", "abc\n你z"},
		{"cjk insert", "a\n你好z", "", "Q", "a\n你Q好z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := verticalTo(t, tc.text, "tui.editor.cursorDown")
			e.Update(tc.action, tea.KeyPressMsg{Text: tc.typed})
			if e.Value() != tc.want {
				t.Fatalf("value = %q, want %q", e.Value(), tc.want)
			}
		})
	}
}

// A caret placed inside a cluster outside Update (for example by Scroll or a
// direct textarea call) must still not split the cluster on the next edit.
func TestEditFromInteriorCaretKeepsWholeGrapheme(t *testing.T) {
	for _, tc := range []struct {
		name, action, typed, want string
	}{
		{"backward", "tui.editor.deleteCharBackward", "", "z"},
		{"forward", "tui.editor.deleteCharForward", "", "e\u0301"},
		{"insert", "", "Q", "e\u0301Qz"},
		{"paste", "", "", "e\u0301Pz"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := editor()
			e.SetValue("e\u0301z")
			e.Area.SetCursorColumn(1)
			if tc.name == "paste" {
				e.Update("", tea.PasteMsg{Content: "P"})
			} else {
				e.Update(tc.action, tea.KeyPressMsg{Text: tc.typed})
			}
			if e.Value() != tc.want {
				t.Fatalf("value = %q, want %q", e.Value(), tc.want)
			}
		})
	}
}

// Snapping must not cost the sticky column on later vertical moves.
func TestVerticalStickyColumnSurvivesGraphemeLine(t *testing.T) {
	e := editor()
	e.SetValue("abcdef\ne\u0301\nabcdef")
	press(&e, "tui.editor.cursorUp")
	press(&e, "tui.editor.cursorUp")
	press(&e, "tui.editor.cursorLineEnd")
	press(&e, "tui.editor.cursorDown")
	press(&e, "tui.editor.cursorDown")
	if e.Area.Line() != 2 || e.Area.Column() != 6 {
		t.Fatalf("caret = %d:%d, want 2:6", e.Area.Line(), e.Area.Column())
	}
}

func TestSnapCursorScanWindow(t *testing.T) {
	for _, tc := range []struct {
		name      string
		text      string
		col, want int
	}{
		{"boundary between ascii", "ab\u00e9cd", 2, 2},
		{"after ascii prefix", "abe\u0301\u0301z", 3, 5},
		{"second combining mark", "abe\u0301\u0301z", 4, 5},
		{"regional pair interior", "ab🇺🇸🇫🇷z", 3, 4},
		{"regional pair boundary", "ab🇺🇸🇫🇷z", 4, 4},
		{"regional second pair", "ab🇺🇸🇫🇷z", 5, 6},
		{"no ascii before", "你e\u0301好", 2, 3},
		{"second row", "x\nyy👨\u200d👩\u200d👧", 4, 7},
		{"line end", "e\u0301", 2, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := editor()
			e.SetValue(tc.text)
			e.Area.SetCursorColumn(tc.col)
			e.piSnapCursor()
			if e.Area.Column() != tc.want {
				t.Fatalf("column = %d, want %d", e.Area.Column(), tc.want)
			}
		})
	}
}

// Without multi-rune clusters, owning the sticky column must reproduce Bubbles'
// own vertical motion, including soft wraps and wide characters.
func TestVerticalMoveMatchesBubblesWithoutClusters(t *testing.T) {
	alphabet := []string{"a", "b", " ", "你", "\n", "é"}
	seed := uint32(1)
	next := func(n int) int {
		seed = seed*1664525 + 1013904223
		return int(seed>>8) % n
	}
	for round := 0; round < 200; round++ {
		var text string
		for n := next(40); n > 0; n-- {
			text += alphabet[next(len(alphabet))]
		}
		width := 3 + next(10)
		e := editor()
		e.Area.SetWidth(width)
		e.SetValue(text)
		ref := New().Area
		ref.SetWidth(width)
		ref.SetHeight(4)
		ref.Focus()
		ref.SetValue(text)
		for step := 0; step < 12; step++ {
			switch next(6) {
			case 0:
				press(&e, "tui.editor.cursorLineEnd")
				ref.CursorEnd()
			case 1:
				press(&e, "tui.editor.cursorLineStart")
				ref.CursorStart()
			case 2, 3:
				press(&e, "tui.editor.cursorUp")
				ref.CursorUp()
			default:
				press(&e, "tui.editor.cursorDown")
				ref.CursorDown()
			}
			if e.Area.Line() != ref.Line() || e.Area.Column() != ref.Column() {
				t.Fatalf("text %q width %d step %d: caret %d:%d, Bubbles %d:%d", text, width, step, e.Area.Line(), e.Area.Column(), ref.Line(), ref.Column())
			}
		}
	}
}

func onGraphemeBoundary(e *Editor) bool {
	line := piLineAt(e.Value(), e.Area.Line())
	col, end := e.Area.Column(), 0
	g := uniseg.NewGraphemes(line)
	for end < col && g.Next() {
		end += len([]rune(g.Str()))
	}
	return end == col
}

// Vertical moves through soft wraps and clusters always end on a boundary.
func TestVerticalMoveAlwaysLandsOnGraphemeBoundary(t *testing.T) {
	alphabet := []string{"a", " ", "你", "\n", "e\u0301", "👍🏽", "👨\u200d👩\u200d👧", "🇺🇸"}
	seed := uint32(7)
	next := func(n int) int {
		seed = seed*1664525 + 1013904223
		return int(seed>>8) % n
	}
	for round := 0; round < 200; round++ {
		var text string
		for n := next(30); n > 0; n-- {
			text += alphabet[next(len(alphabet))]
		}
		e := editor()
		e.Area.SetWidth(3 + next(10))
		e.SetValue(text)
		for step := 0; step < 12; step++ {
			switch next(5) {
			case 0:
				press(&e, "tui.editor.cursorLineEnd")
			case 1, 2:
				press(&e, "tui.editor.cursorUp")
			default:
				press(&e, "tui.editor.cursorDown")
			}
			if !onGraphemeBoundary(&e) {
				t.Fatalf("text %q step %d: caret %d:%d splits a cluster", text, step, e.Area.Line(), e.Area.Column())
			}
		}
	}
}

// The sticky column survives several snapped lines in a row and both
// directions, including an emoji modifier sequence at line end.
func TestVerticalStickyColumnAcrossSnappedLines(t *testing.T) {
	e := editor()
	e.SetValue("abcdefgh\n👍🏽\ne\u0301\nabcdefgh")
	press(&e, "tui.editor.cursorUp")
	press(&e, "tui.editor.cursorUp")
	press(&e, "tui.editor.cursorUp")
	press(&e, "tui.editor.cursorLineEnd")
	for _, want := range [][2]int{{1, 2}, {2, 2}, {3, 8}} {
		press(&e, "tui.editor.cursorDown")
		if e.Area.Line() != want[0] || e.Area.Column() != want[1] {
			t.Fatalf("down: caret = %d:%d, want %d:%d", e.Area.Line(), e.Area.Column(), want[0], want[1])
		}
	}
	for _, want := range [][2]int{{2, 2}, {1, 2}, {0, 8}} {
		press(&e, "tui.editor.cursorUp")
		if e.Area.Line() != want[0] || e.Area.Column() != want[1] {
			t.Fatalf("up: caret = %d:%d, want %d:%d", e.Area.Line(), e.Area.Column(), want[0], want[1])
		}
	}
	// Any other key ends the chain, as with Bubbles' own sticky column.
	press(&e, "tui.editor.cursorDown")
	press(&e, "tui.editor.cursorLineEnd")
	press(&e, "tui.editor.cursorDown")
	press(&e, "tui.editor.cursorDown")
	if e.Area.Line() != 3 || e.Area.Column() != 2 {
		t.Fatalf("after chain break: caret = %d:%d, want 3:2", e.Area.Line(), e.Area.Column())
	}
}
