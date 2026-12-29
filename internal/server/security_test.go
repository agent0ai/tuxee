package server

import (
	"context"
	"crypto/sha256"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"tuxee/internal/identity"
	"tuxee/internal/security"
	"tuxee/web"
)

func TestLoginInactivity(t *testing.T) {
	s := New("inactivity-test", nil, nil, nil, "", web.Assets())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	key := sha256.Sum256([]byte("session"))
	initial := time.Now().Add(-30 * time.Second)
	session := &login{ctx: ctx, cancel: cancel, csrf: "csrf", inactivityMinutes: 1, lastActivity: initial}
	s.logins[key] = session
	request := func(method, path, csrf string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "http://tuxee.test"+path, nil)
		r.AddCookie(&http.Cookie{Name: s.cookieName, Value: "session"})
		r.Header.Set("X-Tuxee-CSRF", csrf)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		return w
	}
	if w := request("GET", "/api/connection", ""); w.Code != 200 || !session.lastActivity.Equal(initial) {
		t.Fatal("connection polling must leave the idle timer alone")
	}
	if w := request("POST", "/api/activity", ""); w.Code != 403 || !session.lastActivity.Equal(initial) {
		t.Fatal("activity requires session CSRF")
	}
	if w := request("POST", "/api/activity", "csrf"); w.Code != 200 || !session.lastActivity.After(initial) {
		t.Fatal("browser activity did not extend the idle deadline")
	}
	session.lastActivity = time.Now().Add(-time.Minute)
	if w := request("POST", "/api/activity", "csrf"); w.Code != 401 || ctx.Err() == nil || s.logins[key] != nil {
		t.Fatal("late activity revived a login or left its transports attached")
	}
	pruneCtx, stopPrune := context.WithCancel(context.Background())
	defer stopPrune()
	idle, disconnect := context.WithCancel(pruneCtx)
	defer disconnect()
	s.logins[key] = &login{ctx: idle, cancel: disconnect, inactivityMinutes: 1, lastActivity: session.lastActivity}
	go s.Prune(pruneCtx)
	select {
	case <-idle.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("pruning did not revoke the silent login")
	}
}

func TestNetworkAdmissionAndRevocation(t *testing.T) {
	s := New("network-test", nil, nil, nil, "", web.Assets())
	s.Network = &security.NetworkStore{Directory: t.TempDir()}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	key := sha256.Sum256([]byte("session"))
	s.logins[key] = &login{ctx: ctx, cancel: cancel, clientIP: "192.0.2.1", expires: time.Now().Add(time.Hour)}
	if err := s.Network.Save(security.Network{AllowedNetworks: []string{"10.8.0.0/24"}}); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/", "/api/login", "/api/connection", "/api/terminals/a/ws"} {
		r := httptest.NewRequest("GET", "http://tuxee.test"+path, nil)
		r.RemoteAddr = "192.0.2.1:1000"
		r.Header.Set("X-Forwarded-For", "10.8.0.1")
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatalf("filter bypassed at %s: %d", path, w.Code)
		}
	}
	r := httptest.NewRequest("GET", "http://tuxee.test/health", nil)
	r.RemoteAddr = "192.0.2.1:1000"
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 200 || w.Body.String() != "ok" {
		t.Fatal("health contract changed")
	}
	s.pruneSecurity()
	select {
	case <-ctx.Done():
	default:
		t.Fatal("existing transports not revoked")
	}
	if len(s.logins) != 0 {
		t.Fatal("disallowed session retained")
	}
	if err := os.WriteFile(filepath.Join(s.Network.Directory, "security.json"), []byte("null"), 0600); err != nil {
		t.Fatal(err)
	}
	r = httptest.NewRequest("GET", "http://tuxee.test/", nil)
	r.RemoteAddr = "10.8.0.1:1000"
	w = httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 403 {
		t.Fatal("corrupt policy failed open")
	}
}

func TestSecondFactorChallengeHasNoSession(t *testing.T) {
	s := New("mfa-test", nil, nil, nil, "", web.Assets())
	r := httptest.NewRequest("POST", "http://tuxee.test/api/login", nil)
	r.RemoteAddr = "192.0.2.1:1000"
	token := s.beginSecondFactor(r, identity.User{Name: "alice"}, "cs", security.DefaultProtection())
	if len(token) != 64 || len(s.logins) != 0 {
		t.Fatal("first factor granted access")
	}
	pending := s.pendingLogins[sha256.Sum256([]byte(token))]
	if d := time.Until(pending.expires); d > 2*time.Minute || d < 119*time.Second {
		t.Fatal(d)
	}
	if pending.language != "cs" {
		t.Fatal("lost login language")
	}
	other := httptest.NewRequest("POST", "http://tuxee.test/api/login", nil)
	other.RemoteAddr = "192.0.2.2:1000"
	if s.completeSecondFactor(httptest.NewRecorder(), other, token, "123456", security.DefaultProtection()) == nil || len(s.logins) != 0 {
		t.Fatal("challenge moved to another client")
	}
}

func TestFactorLocksKeepAccountsIndependent(t *testing.T) {
	s := New("factor-lock-test", nil, nil, nil, "", web.Assets())
	unlock := s.lockFactor(1)
	defer unlock()
	done := make(chan struct{})
	go func() { release := s.lockFactor(2); release(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("one account blocked another account's authentication")
	}
}

func TestSecondFactorChallengesBoundedPerAccount(t *testing.T) {
	s := New("mfa-limit-test", nil, nil, nil, "", web.Assets())
	r := httptest.NewRequest("POST", "http://tuxee.test/api/login", nil)
	first := s.beginSecondFactor(r, identity.User{UID: 1000}, "en", security.DefaultProtection())
	for range 129 {
		s.beginSecondFactor(r, identity.User{UID: 1000}, "en", security.DefaultProtection())
	}
	if len(s.pendingLogins) != 4 || s.pendingLogins[sha256.Sum256([]byte(first))] != nil {
		t.Fatal("abandoned challenges were not replaced")
	}
	s.beginSecondFactor(r, identity.User{UID: 1001}, "en", security.DefaultProtection())
	if len(s.pendingLogins) != 5 {
		t.Fatal("one account exhausted another account's challenges")
	}
}

func TestSecurityGrantOpenAndCloseWindows(t *testing.T) {
	now := time.Now()
	session := &login{}
	if session.openSecurity(now) != 0 {
		t.Fatal("opening without an unlock authorized Security")
	}
	session.securityAuthorizedUntil = now.Add(securityOpenWindow)
	session.closeSecurity(now)
	if want := now.Add(securityClosedWindow); !session.securityAuthorizedUntil.Equal(want) {
		t.Fatalf("closing left %v, want %v", session.securityAuthorizedUntil, want)
	}
	later := now.Add(securityClosedWindow - time.Second)
	if session.openSecurity(later) != securityOpenWindow || !session.securityAuthorizedUntil.Equal(later.Add(securityOpenWindow)) {
		t.Fatal("reopening within the closed window did not restore the open window")
	}
	session.closeSecurity(later)
	session.closeSecurity(later.Add(-time.Minute))
	if !session.securityAuthorizedUntil.Equal(later.Add(securityClosedWindow - time.Minute)) {
		t.Fatal("closing never extends the grant beyond its earliest close window")
	}
	if session.openSecurity(later.Add(securityClosedWindow)) != 0 {
		t.Fatal("reopening after the closed window skipped the password")
	}
	session.securityAuthorizedUntil = now.Add(time.Minute)
	session.closeSecurity(now)
	if !session.securityAuthorizedUntil.Equal(now.Add(time.Minute)) {
		t.Fatal("closing extended a grant that was about to expire")
	}
}

func TestCustomLoginChallengeLimits(t *testing.T) {
	s := New("factor-policy", nil, nil, nil, "", web.Assets())
	r := httptest.NewRequest("POST", "http://tuxee.test/api/login", nil)
	policy := security.DefaultProtection()
	policy.ChallengeMinutes = 6
	policy.ChallengeAttempts = 1
	token := s.beginSecondFactor(r, identity.User{Name: "alice"}, "en", policy)
	pending := s.pendingLogins[sha256.Sum256([]byte(token))]
	if d := time.Until(pending.expires); d < 359*time.Second || d > 360*time.Second {
		t.Fatal(d)
	}
	pending.attempts = 1
	if s.completeSecondFactor(httptest.NewRecorder(), r, token, "bad", policy) == nil || pending.attempts != 1 {
		t.Fatal("exhausted challenge used")
	}
}
