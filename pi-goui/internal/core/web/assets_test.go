package web

import (
	"crypto/sha256"
	"encoding/hex"
	"net/url"
	"regexp"
	"testing"
)

func TestFrontendCachePolicy(t *testing.T) {
	s := testServer(t)
	page := request(t, s, "GET", "/", nil)
	if page.Code != 200 || page.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("entry page must not be cached")
	}
	checkAsset := func(link string) string {
		t.Helper()
		u, err := url.Parse(link)
		if err != nil {
			t.Fatal(err)
		}
		res := request(t, s, "GET", link, nil)
		sum := sha256.Sum256(res.Body.Bytes())
		if res.Code != 200 || u.Query().Get("v") != hex.EncodeToString(sum[:16]) || res.Header().Get("Cache-Control") != "private, max-age=31536000, immutable" {
			t.Fatalf("invalid version or cache policy for %s: %d %v", link, res.Code, res.Header())
		}
		return res.Body.String()
	}
	links := regexp.MustCompile(`(?:href|src)="(/[^"]+)"`).FindAllStringSubmatch(page.Body.String(), -1)
	if len(links) != 6 {
		t.Fatalf("expected all 6 scripts/styles, got %d", len(links))
	}
	fonts := 0
	for _, link := range links {
		data := checkAsset(link[1])
		for _, font := range regexp.MustCompile(`url\("(/fonts/[^"]+)"\)`).FindAllStringSubmatch(data, -1) {
			checkAsset(font[1])
			fonts++
		}
	}
	if fonts != 5 {
		t.Fatalf("expected all 5 terminal fonts, got %d", fonts)
	}
	for _, tc := range []struct {
		path string
		code int
	}{{"/api/auth", 200}, {"/api/info", 200}, {"/app.js", 200}, {"/app.js?v=stale", 404}, {"/missing?v=anything", 404}} {
		w := request(t, s, "GET", tc.path, nil)
		if w.Code != tc.code || w.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: got %d %q", tc.path, w.Code, w.Header().Get("Cache-Control"))
		}
	}
}
