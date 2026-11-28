package codex

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func goodQuotaCache(t *testing.T, c *Client) string {
	t.Helper()
	c.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) { return response(200, goodPayload), nil })
	if _, err := c.Fetch(official); err != nil {
		t.Fatal(err)
	}
	record, _, err := c.credentials(c.now())
	if err != nil {
		t.Fatal(err)
	}
	return c.quotaCachePath(record)
}

func TestQuotaCacheStartupAndIsolation(t *testing.T) {
	c := fixture(t)
	path := goodQuotaCache(t, c)
	if got, want := filepath.Dir(path), filepath.Join(os.Getenv("HOME"), ".pi", "cache", "pi-goui", "quota-v1"); got != want {
		t.Fatalf("cache directory: %q, want %q", got, want)
	}
	data, err := os.ReadFile(path)
	if err != nil || strings.Contains(string(data)+filepath.Base(path), "FAKE-") {
		t.Fatalf("cache missing or contains credential material: %v", err)
	}
	for _, p := range []string{path, filepath.Dir(path)} {
		info, err := os.Stat(p)
		if err != nil || !privateQuotaMode(info.Mode()) {
			t.Fatalf("cache is not private: %v", err)
		}
	}
	warm := New(c.agentDir)
	defer warm.Close()
	warm.now = c.now
	warm.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) {
		t.Error("attempted HTTP during local cache load")
		return nil, errRequest
	})
	s, ok := warm.LoadCached(official)
	if !ok || s.RemainingPercent == nil || *s.RemainingPercent != 80.2 || s.Credits == nil || *s.Credits != 82334 || !s.FetchedAt.Equal(warm.now()) {
		t.Fatalf("cached quota missing: %+v", s)
	}
	if _, ok := warm.LoadCached(Identity{Provider: "openai-codex", BaseURL: "https://chatgpt.com.invalid"}); ok {
		t.Fatal("unofficial origin reused cache")
	}
	other := New(t.TempDir())
	defer other.Close()
	other.now = warm.now
	setQuotaLogin(t, other, "FAKE-TEST-ACCESS", "FAKE-ACCOUNT", 1800000000000)
	if _, ok := other.LoadCached(official); ok {
		t.Fatal("data shared across agent roots")
	}
	setQuotaLogin(t, warm, "FAKE-ROTATED-ACCESS", "FAKE-ACCOUNT", 1800000000000)
	if _, ok := warm.LoadCached(official); !ok {
		t.Fatal("same account did not survive token refresh")
	}
	setQuotaLogin(t, warm, "FAKE-ROTATED-ACCESS", "FAKE-OTHER-ACCOUNT", 1800000000000)
	if _, ok := warm.LoadCached(official); ok {
		t.Fatal("data shared across accounts")
	}
	if err := os.Remove(filepath.Join(warm.agentDir, "auth.json")); err != nil {
		t.Fatal(err)
	}
	if _, ok := warm.LoadCached(official); ok {
		t.Fatal("quota remained available after logout")
	}
}

func setQuotaLogin(t *testing.T, c *Client, token, account string, expiration int64) {
	t.Helper()
	put(t, c.agentDir, "auth.json", map[string]any{"openai-codex": map[string]any{
		"type": "oauth", "access": token, "accountId": account, "expires": expiration,
	}})
}

func TestQuotaCacheTokenFallbackAndInvalidation(t *testing.T) {
	c := fixture(t)
	setQuotaLogin(t, c, "FAKE-NO-ACCOUNT-A", "", 1800000000000)
	path := goodQuotaCache(t, c)
	setQuotaLogin(t, c, "FAKE-NO-ACCOUNT-B", "", 1800000000000)
	if _, ok := c.LoadCached(official); ok {
		t.Fatal("token with no account ID reused another token's quota")
	}
	otherPath := goodQuotaCache(t, c)
	setQuotaLogin(t, c, "FAKE-NO-ACCOUNT-A", "", 1800000000000)
	c.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) { return response(503, ""), nil })
	if _, err := c.Fetch(official); !errors.Is(err, errRequest) {
		t.Fatalf("unexpected temporary error: %v", err)
	}
	if _, ok := c.LoadCached(official); !ok {
		t.Fatal("temporary error discarded the successful snapshot")
	}
	c.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) { return response(401, ""), nil })
	if _, err := c.Fetch(official); !errors.Is(err, errUnauthorized) {
		t.Fatalf("expected authorization error: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("invalid account cache not removed: %v", err)
	}
	setQuotaLogin(t, c, "FAKE-NO-ACCOUNT-B", "", 1800000000000)
	if _, ok := c.LoadCached(official); !ok {
		t.Fatal("invalidated another login's cache")
	}
	setQuotaLogin(t, c, "FAKE-NO-ACCOUNT-B", "", 1)
	if _, ok := c.LoadCached(official); ok {
		t.Fatal("expired credential reused cached quota")
	}
	if _, err := c.Fetch(official); !errors.Is(err, errExpired) {
		t.Fatalf("expected expired login error: %v", err)
	}
	if _, err := os.Stat(otherPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expired login cache not removed: %v", err)
	}
}

func TestQuotaCacheRejectsBadOrDisabledData(t *testing.T) {
	c := fixture(t)
	path := goodQuotaCache(t, c)
	now := c.now()
	pct := 60.0
	valid := Snapshot{LoggedIn: true, RemainingPercent: &pct, FetchedAt: now, ResetAt: now.Add(time.Hour)}
	for name, change := range map[string]func(*Snapshot){
		"stale":              func(s *Snapshot) { s.FetchedAt = now.Add(-quotaCacheTTL) },
		"future":             func(s *Snapshot) { s.FetchedAt = now.Add(time.Second) },
		"reset":              func(s *Snapshot) { s.ResetAt = now },
		"empty":              func(s *Snapshot) { s.RemainingPercent = nil; s.ResetAt = time.Time{} },
		"invalid percentage": func(s *Snapshot) { bad := 101.0; s.RemainingPercent = &bad },
	} {
		t.Run(name, func(t *testing.T) {
			s := valid
			change(&s)
			put(t, filepath.Dir(path), filepath.Base(path), s)
			if _, ok := c.LoadCached(official); ok {
				t.Fatal("invalid snapshot accepted")
			}
		})
	}
	if err := os.WriteFile(path, []byte("broken json"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, ok := c.LoadCached(official); ok {
		t.Fatal("corrupt cache accepted")
	}
	// A valid but empty wire response must not persist its zero-value data.
	c.http.Transport = roundTripFunc(func(*http.Request) (*http.Response, error) { return response(200, `{}`), nil })
	if _, err := c.Fetch(official); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("empty snapshot written: %v", err)
	}
	put(t, filepath.Dir(path), filepath.Base(path), valid)
	put(t, c.agentDir, "settings.json", map[string]any{"usageDisplay": map[string]any{"show": false}})
	if _, ok := c.LoadCached(official); ok {
		t.Fatal("display opt-out ignored")
	}
	put(t, c.agentDir, "settings.json", map[string]any{})
	put(t, c.agentDir, "models.json", map[string]any{"providers": map[string]any{"openai-codex": map[string]any{"baseUrl": "https://custom.invalid"}}})
	if _, ok := c.LoadCached(official); ok {
		t.Fatal("custom provider override ignored")
	}
}
