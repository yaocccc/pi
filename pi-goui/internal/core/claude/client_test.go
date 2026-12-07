package claude

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const fixture = `{"five_hour":{"utilization":80},"seven_day":{"utilization":5,"utilization_precise":4.9,"resets_at":"%s"},"seven_day_opus":null,"seven_day_sonnet":null,"seven_day_cowork":null,"usage_scopes":null,"limits":[{"kind":"session","percent":19},{"kind":"weekly_all","percent":20},{"kind":"weekly_scoped","percent":10,"percent_precise":9.2,"scope":{"model":{"id":null,"display_name":"Fable"}},"resets_at":"%s"}]}`

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func clientFixture(t *testing.T) *Client {
	t.Helper()
	h := t.TempDir()
	t.Setenv("HOME", h)
	t.Setenv("USERPROFILE", h)
	c := New(t.TempDir())
	t.Cleanup(c.Close)
	return c
}
func auth(t *testing.T, c *Client, r string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(c.agentDir, "auth.json"), []byte(`{"anthropic":`+r+`}`), 0600); err != nil {
		t.Fatal(err)
	}
}
func response(code int, body string) *http.Response {
	return &http.Response{StatusCode: code, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}
func TestFixedOriginAndWeeklyLimits(t *testing.T) {
	c := clientFixture(t)
	auth(t, c, `{"type":"oauth","access":"local-fixture"}`)
	t.Setenv("HTTPS_PROXY", "http://bad.example:1234")
	if c.http.Transport.(*http.Transport).Proxy != nil {
		t.Fatal("proxy enabled")
	}
	reset := time.Now().UTC().Add(time.Hour).Format(time.RFC3339Nano)
	c.http.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != usageURL || r.URL.Host != "api.anthropic.com" || r.Method != "GET" || r.Header.Get("Authorization") != "Bearer local-fixture" || r.Header.Get("anthropic-beta") != "oauth-2025-04-20" || r.Header.Get("Accept") != "application/json" {
			t.Fatal("incorrect target or headers")
		}
		return response(200, fmt.Sprintf(fixture, reset, reset)), nil
	})
	s, e := c.Fetch()
	if e != nil || !s.LoggedIn || *s.Weekly.RemainingPercent != 95.1 || len(s.Models) != 1 || s.Models[0].Name != "Fable" || *s.Models[0].RemainingPercent != 90.8 || s.Models[0].ResetAt.Format(time.RFC3339Nano) != reset {
		t.Fatal(s, e)
	}
	if got := c.LoadCached(); !got.FetchedAt.Equal(s.FetchedAt) {
		t.Fatal("missing fresh account cache")
	}
	calls := 0
	c.http.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.URL.String() != usageURL {
			t.Fatal("redirect received credential")
		}
		resp := response(302, "")
		resp.Header.Set("Location", "https://elsewhere.invalid/")
		return resp, nil
	})
	if got, e := c.Fetch(); !got.LoggedIn || e == nil || calls != 1 {
		t.Fatal("redirect not rejected")
	}
	auth(t, c, `{"type":"oauth","access":"different-login"}`)
	if got := c.LoadCached(); !got.LoggedIn || got.Weekly.RemainingPercent != nil {
		t.Fatal("account cache leak")
	}
}
func TestUnavailableAndExpiredCredentials(t *testing.T) {
	c := clientFixture(t)
	c.http.Transport = roundTrip(func(*http.Request) (*http.Response, error) { t.Fatal("unexpected network"); return nil, nil })
	for _, tc := range []struct {
		record string
		in     bool
	}{{"", false}, {`{"type":"api_key","key":"test"}`, false}, {`{"type":"oauth"}`, false}, {`{"type":"oauth","access":"a","expires":1}`, true}} {
		if tc.record != "" {
			auth(t, c, tc.record)
		}
		s, _ := c.Fetch()
		if s.LoggedIn != tc.in || s.Weekly.RemainingPercent != nil || c.LoadCached().LoggedIn != tc.in {
			t.Fatal(s)
		}
	}
}
func TestWeeklyFallbackAndInvalidValues(t *testing.T) {
	limits := []map[string]any{{"kind": "weekly_all", "percent": 101, "resets_at": "bad"}, {"kind": "weekly_scoped", "percent": nil, "scope": nil}}
	for i := range 6 {
		limits = append(limits, map[string]any{"kind": "weekly_scoped", "scope": map[string]any{"model": map[string]string{"display_name": fmt.Sprint(i)}}, "percent": nil})
	}
	b, _ := json.Marshal(map[string]any{"seven_day": nil, "limits": limits})
	s, e := decode(b, time.Now())
	if e != nil || *s.Weekly.RemainingPercent != 0 || !s.Weekly.ResetAt.IsZero() || len(s.Models) != 4 || s.Models[3].Name != "3" || s.Models[0].RemainingPercent != nil {
		t.Fatal(s, e)
	}
	for _, v := range []string{`null`, `"NaN"`, `1e999`} {
		s, e = decode([]byte(`{"seven_day":{"utilization":`+v+`}}`), time.Now())
		if e != nil || s.Weekly.RemainingPercent != nil {
			t.Fatal(s, e)
		}
	}
}
func TestAuthorizationFailureAndCancellation(t *testing.T) {
	c := clientFixture(t)
	auth(t, c, `{"type":"oauth","access":"fixture"}`)
	c.http.Transport = roundTrip(func(*http.Request) (*http.Response, error) { return response(403, "fixture"), nil })
	if s, e := c.Fetch(); e == nil || !s.LoggedIn || s.Weekly.RemainingPercent != nil || strings.Contains(e.Error(), "fixture") {
		t.Fatal("request failure must preserve placeholder without leaking secrets")
	}
	started := make(chan struct{})
	done := make(chan error, 1)
	c.http.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
		close(started)
		<-r.Context().Done()
		return nil, context.Canceled
	})
	go func() { _, e := c.Fetch(); done <- e }()
	<-started
	c.Close()
	if <-done == nil {
		t.Fatal("close did not cancel request")
	}
}
