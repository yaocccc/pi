package web

import (
	"bufio"
	"bytes"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// loginCookie returns the cookie as a browser parses it from Set-Cookie.
func loginCookie(t *testing.T, s *Server) *http.Cookie {
	t.Helper()
	body, _ := json.Marshal(map[string]string{"token": s.Token()})
	r := httptest.NewRequest("POST", "http://example.test/api/login", bytes.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Origin", "http://example.test")
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	cookies := w.Result().Cookies()
	if w.Code != 200 || len(cookies) != 1 || cookies[0].Name != cookieName {
		t.Fatalf("login: %d %s %v", w.Code, w.Body, cookies)
	}
	return cookies[0]
}
func cookieRequest(s *Server, method, path string, c *http.Cookie) int {
	r := httptest.NewRequest(method, "http://example.test"+path, nil)
	r.AddCookie(c)
	r.Header.Set("Origin", "http://example.test")
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	return w.Code
}

func TestLoginCookieIsRevocableSessionNotToken(t *testing.T) {
	for _, token := range []string{"plain-token", "口令123", `a;b"c\d e`} {
		s := testServer(t, func(c *Config) { c.Token = token })
		first, second := loginCookie(t, s), loginCookie(t, s)
		if first.Value == second.Value || len(first.Value) < 32 || first.MaxAge != int(sessionLifetime/time.Second) {
			t.Fatalf("weak session cookie: %+v %+v", first, second)
		}
		for _, c := range []*http.Cookie{first, second} {
			if strings.Contains(c.Value, token) || s.validToken(c.Value) {
				t.Fatalf("cookie carries the login token %q", token)
			}
			if code := cookieRequest(s, "GET", "/api/info", c); code != 200 {
				t.Fatalf("token %q: session cookie rejected: %d", token, code)
			}
		}
		// The token itself stays a Bearer credential and is never a cookie.
		for name, value := range map[string]string{"Cookie": cookieName + "=" + token, "Authorization": "Bearer " + first.Value} {
			r := httptest.NewRequest("GET", "/api/info", nil)
			r.Header.Set(name, value)
			w := httptest.NewRecorder()
			s.Handler().ServeHTTP(w, r)
			if w.Code != 401 {
				t.Fatalf("token %q: %s credential crossed over: %d", token, name, w.Code)
			}
		}
		if w := request(t, s, "GET", "/api/info", nil); w.Code != 200 {
			t.Fatalf("token %q: Bearer rejected: %d", token, w.Code)
		}
		// Logout revokes only its own session, on the server.
		if code := cookieRequest(s, "POST", "/api/logout", first); code != 200 {
			t.Fatalf("logout: %d", code)
		}
		if code := cookieRequest(s, "GET", "/api/info", first); code != 401 {
			t.Fatalf("logged-out session still valid: %d", code)
		}
		if code := cookieRequest(s, "GET", "/api/info", second); code != 200 {
			t.Fatalf("logout revoked another session: %d", code)
		}
		s.sessions.mu.Lock()
		for key := range s.sessions.expiry {
			s.sessions.expiry[key] = time.Now().Add(-time.Second)
		}
		s.sessions.mu.Unlock()
		if code := cookieRequest(s, "GET", "/api/info", second); code != 401 {
			t.Fatalf("expired session still valid: %d", code)
		}
		// The next login drops expired entries and the table stays bounded.
		for range sessionLimit + 3 {
			second = loginCookie(t, s)
		}
		s.sessions.mu.Lock()
		count := len(s.sessions.expiry)
		s.sessions.mu.Unlock()
		if count != sessionLimit || cookieRequest(s, "GET", "/api/info", second) != 200 {
			t.Fatalf("session table holds %d entries or evicted the newest", count)
		}
	}
}

func TestStalledRequestBodyIsBounded(t *testing.T) {
	old := bodyReadTimeout
	bodyReadTimeout = 200 * time.Millisecond
	t.Cleanup(func() { bodyReadTimeout = old })
	s := testServer(t)
	h := httptest.NewServer(s.Handler())
	t.Cleanup(h.Close)
	send := func(headers, body string, length int) (*http.Response, time.Duration) {
		t.Helper()
		conn, err := net.Dial("tcp", h.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		started := time.Now()
		fmt.Fprintf(conn, "POST %sHost: %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\n\r\n%s", headers, h.Listener.Addr(), length, body)
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		res, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("stalled body was not answered: %v", err)
		}
		_ = res.Body.Close()
		return res, time.Since(started)
	}
	// Unauthenticated login and an authenticated API body both stop waiting.
	for _, headers := range []string{
		"/api/login HTTP/1.1\r\n",
		"/api/terminal/restart HTTP/1.1\r\nAuthorization: Bearer " + s.Token() + "\r\n",
	} {
		res, took := send(headers, `{"token":`, 4096)
		if res.StatusCode != 400 || took < bodyReadTimeout {
			t.Fatalf("stalled %q: %d after %s", headers, res.StatusCode, took)
		}
	}
	// A complete body clears the deadline: it must not expire under the
	// handler's later work (stopping a TUI) and cancel the request.
	result := make(chan error, 1)
	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body projectRequest
		err := decodeBody(w, r, &body)
		time.Sleep(2 * bodyReadTimeout)
		if err == nil {
			err = r.Context().Err()
		}
		result <- err
	}))
	t.Cleanup(slow.Close)
	res, err := http.Post(slow.URL, "application/json", strings.NewReader(`{"projectId":"x"}`))
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if err = <-result; err != nil {
		t.Fatalf("body deadline outlived the body: %v", err)
	}
}

func TestAuthenticationAndOrigin(t *testing.T) {
	s := testServer(t)
	for _, path := range []string{"/api/info", "/api/projects", "/api/terminal?cols=80&rows=24"} {
		r := httptest.NewRequest("GET", path, nil)
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != 401 {
			t.Fatalf("%s: %d", path, w.Code)
		}
	}
	login := func(token, origin string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "http://example.test/api/login", strings.NewReader(`{"token":"`+token+`"}`))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		return w
	}
	if w := login("wrong", ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	for _, origin := range []string{"http://evil.test", "null", "https://example.test", "http://example.test/path", "http://user@example.test"} {
		if w := login(s.Token(), origin); w.Code != 403 {
			t.Fatalf("origin %s: %d", origin, w.Code)
		}
	}
	w := login(s.Token(), "http://example.test")
	if w.Code != 200 {
		t.Fatal(w.Body)
	}
	cookies := w.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode || cookies[0].Secure || cookies[0].Value == s.Token() {
		t.Fatal(cookies)
	}
	for _, test := range []struct {
		method, path, origin string
		upgrade              bool
		want                 int
	}{
		{"GET", "/api/auth", "", false, 200},
		{"POST", "/api/logout", "", false, 403},
		{"POST", "/api/logout", "http://example.test", false, 200},
		{"GET", "/api/terminal?cols=80&rows=24", "", true, 403},
		{"GET", "/api/info", "http://evil.test", false, 403},
	} {
		r := httptest.NewRequest(test.method, "http://example.test"+test.path, nil)
		r.AddCookie(cookies[0])
		r.Header.Set("Origin", test.origin)
		if test.upgrade {
			r.Header.Set("Upgrade", "websocket")
		}
		out := httptest.NewRecorder()
		s.Handler().ServeHTTP(out, r)
		if out.Code != test.want {
			t.Fatalf("%s %s: %d %s", test.method, test.path, out.Code, out.Body)
		}
	}
	r := httptest.NewRequest("GET", "/api/info", nil)
	r.Header.Set("Authorization", "Bearer "+s.Token())
	r.Header.Set("Sec-Fetch-Site", "cross-site")
	out := httptest.NewRecorder()
	s.Handler().ServeHTTP(out, r)
	if out.Code != 403 {
		t.Fatal(out.Code)
	}
	// API auth never accepts URL credentials; the frontend exchanges pk for a
	// cookie using POST /api/login. Info/auth bodies must not leak the token.
	r = httptest.NewRequest("GET", "/api/info?token="+s.Token(), nil)
	out = httptest.NewRecorder()
	s.Handler().ServeHTTP(out, r)
	if out.Code != 401 {
		t.Fatal(out.Code)
	}
	if w = request(t, s, "GET", "/api/info", nil); bytes.Contains(w.Body.Bytes(), []byte(s.Token())) {
		t.Fatal("token leaked")
	}
}
func TestLoginLinkNavigation(t *testing.T) {
	s := testServer(t)
	for _, c := range []struct {
		path, mode, destination string
		want                    int
	}{
		{"/?pk=link-token", "navigate", "document", 200},
		{"/?pk=link-token", "navigate", "iframe", 403},
		{"/?pk=link-token", "cors", "empty", 403},
		{"/api/info?pk=link-token", "navigate", "document", 403},
	} {
		r := httptest.NewRequest("GET", c.path, nil)
		r.Header.Set("Sec-Fetch-Site", "cross-site")
		r.Header.Set("Sec-Fetch-Mode", c.mode)
		r.Header.Set("Sec-Fetch-Dest", c.destination)
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != c.want {
			t.Fatalf("%s %s %s: %d", c.path, c.mode, c.destination, w.Code)
		}
	}
	r := httptest.NewRequest("GET", "/api/info?pk="+s.Token(), nil)
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if w.Code != http.StatusUnauthorized {
		t.Fatal("pk must not bypass API cookie authentication")
	}
}

func TestSecurityHeadersTLSAndBodyLimits(t *testing.T) {
	s := testServer(t)
	r := httptest.NewRequest("POST", "https://example.test/api/login", strings.NewReader(`{"token":"`+s.Token()+`"}`))
	r.TLS = &tls.ConnectionState{}
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if w.Code != 200 || !w.Result().Cookies()[0].Secure {
		t.Fatal(w.Code, w.Body)
	}
	for _, header := range []string{"Content-Security-Policy", "X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Strict-Transport-Security"} {
		if w.Header().Get(header) == "" {
			t.Fatal("missing " + header)
		}
	}
	if !strings.Contains(w.Header().Get("Content-Security-Policy"), "script-src 'self';") {
		t.Fatal("scripts policy weakened")
	}
	for _, body := range []string{`{"token":"x"} {}`, `{"extra":true}`, strings.Repeat("x", 8192)} {
		r = httptest.NewRequest("POST", "/api/login", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w = httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != 400 {
			t.Fatal(w.Code)
		}
	}
	r = httptest.NewRequest("POST", "/api/login", strings.NewReader(`{"token":"`+s.Token()+`"}`))
	w = httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatal("non JSON login accepted")
	}
}
