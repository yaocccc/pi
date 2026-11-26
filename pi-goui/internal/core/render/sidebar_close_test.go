package render

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

func TestSidebarSessionHoverKeepsNameAndStatus(t *testing.T) {
	for _, width := range []int{4, 7, 8, 10, 28} {
		session := SessionRow{ID: "1", Name: "long session title", Status: "working +3"}
		plain := sidebarSessionCards([]SessionRow{session}, width, 1, 0)[0]
		session.Hovered = true
		hovered := sidebarSessionCards([]SessionRow{session}, width, 1, 0)[0]
		if ansi.StringWidth(hovered) != width || ansi.Strip(hovered) != ansi.Strip(plain) {
			t.Fatalf("width %d: hover altered row content: %q / %q", width, plain, hovered)
		}
		if strings.Contains(hovered, "\x1b[48;") || !strings.Contains(hovered, "\x1b[1m") {
			t.Fatalf("width %d: hover should emphasize text without a row background", width)
		}
		if width == 28 && (!strings.HasPrefix(ansi.Strip(hovered), "long session title") || !strings.Contains(ansi.Strip(hovered), "+3")) {
			t.Fatal("hover lost working indicator or unread count")
		}
	}
}
