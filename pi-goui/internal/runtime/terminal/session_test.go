package terminal

import (
	"regexp"
	"strings"
	"testing"

	uv "github.com/charmbracelet/ultraviolet"
	"github.com/charmbracelet/x/ansi"
)

func TestSafeScreen(t *testing.T) {
	e := newScreen(dimensions(24, 3))
	defer e.Close()
	_, _ = e.WriteString("\x1b]0;untrusted title\a\x1b]52;c;c2VjcmV0\a\x1b]8;;https://untrusted.invalid\x1b\\\x1b[31m你好link\x1b[m\x1b]8;;\x1b\\")
	// Even a decorated cell that bypassed VT parsing cannot introduce outer
	// cursor moves, extra rows, OSC hyperlinks or directionality overrides.
	e.SetCell(0, 1, &uv.Cell{Content: "\x1b[2Jx", Width: 1})
	e.SetCell(1, 1, &uv.Cell{Content: "a\u202e", Width: 1})
	view := snapshot(e)
	strip := regexp.MustCompile("\x1b\\[[0-9:;]*m").ReplaceAllString(view, "")
	if strings.ContainsAny(strip, "\x1b\x07\u202e") || strings.Contains(strip, "untrusted") || !strings.Contains(strip, "你好link") {
		t.Fatalf("unsafe/lost content: %q", view)
	}
	if !strings.Contains(view, "\x1b[7m") {
		t.Fatalf("missing cursor: %q", view)
	}
	_, _ = e.WriteString("\x1b[?25l")
	if strings.Contains(snapshot(e), "\x1b[7m") {
		t.Fatal("hidden cursor painted")
	}
	lines := strings.Split(strip, "\n")
	if len(lines) != 3 {
		t.Fatalf("lines %d", len(lines))
	}
	for _, l := range lines {
		if ansi.StringWidth(l) != 24 {
			t.Fatalf("width %q", l)
		}
	}
	if e.ScrollbackLen() != 0 {
		t.Fatal("unexpected scrollback")
	}
}
func TestDimensionBounds(t *testing.T) {
	if z := dimensions(-8, 0); z != (size{1, 1}) {
		t.Fatal(z)
	}
	if z := dimensions(1<<30, 1<<30); z != (size{maxWidth, maxHeight}) {
		t.Fatal(z)
	}
}
