package render

import (
	"strings"
	"testing"

	"github.com/charmbracelet/x/ansi"
)

func TestSidebarSessionHoverKeepsNameAndStatus(t *testing.T) {
	for _, width := range []int{4, 7, 8, 10, 28} {
		session := SessionRow{ID: "1", Name: "long session title", Status: "working +3"}
		plain := sidebarSessionCards([]SessionRow{session}, width, 2, workbenchAccent(testTheme()))[1]
		session.Hovered = true
		card := sidebarSessionCards([]SessionRow{session}, width, 2, workbenchAccent(testTheme()))
		if card[1] != cardHighlight(plain, width, false, true) || !strings.Contains(card[0], "\x1b[48;2;57;64;66m") {
			t.Fatalf("hover must only change title background: %q", card)
		}
		if strings.HasSuffix(ansi.Strip(card[0]), "关闭") != (ActiveSessionCloseStart(width) >= 0) {
			t.Fatal("wrong close label visibility")
		}
	}
}
