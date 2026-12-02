package server

import (
	"bufio"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"tuxee/internal/files"
	"tuxee/internal/identity"
	"tuxee/internal/security"
)

func TestStalledLoginBodyHoldsNoSlot(t *testing.T) {
	previous := loginBodyTimeout
	loginBodyTimeout = 300 * time.Millisecond
	defer func() { loginBodyTimeout = previous }()
	s := New("stall-test", identity.NewGate("login"), nil, nil, "", fstest.MapFS{})
	defer s.Close()
	server := httptest.NewServer(s)
	defer server.Close()
	conn, err := net.Dial("tcp", server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err = conn.Write([]byte("POST /api/login HTTP/1.1\r\nHost: tuxee.test\r\nX-Tuxee-Client: web\r\nContent-Type: application/json\r\nContent-Length: 64\r\n\r\n{")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	if held := len(s.fileSlots); held != 0 {
		t.Fatalf("stalled anonymous body holds %d shared slots", held)
	}
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	response, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatal("stalled login must be answered at its deadline:", err)
	}
	if response.StatusCode != http.StatusBadRequest {
		t.Fatal(response.Status)
	}
}

func TestSecurityEventsReachLogsAndCounters(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("account logs and notices use the credential-dropped worker, which requires root")
	}
	home := t.TempDir()
	if err := os.Chmod(home, 0755); err != nil {
		t.Fatal(err)
	}
	user := identity.User{Name: "tuxee-audit-test", Home: home, Shell: "/bin/sh", UID: uint32(os.Geteuid()), GID: uint32(os.Getegid())}
	t.Setenv("XDG_STATE_HOME", "")
	s := New("audit-test", nil, nil, nil, "", fstest.MapFS{})
	defer s.Close()
	s.SecurityLogs = filepath.Join(t.TempDir(), security.LogDirectory)
	r := httptest.NewRequest("POST", "http://tuxee.test/api/login", nil)
	r.RemoteAddr = "192.0.2.7:4000"
	s.audit(r, "login.failed", nil, "no such\nuser\x1b[2J", "password", countFailedLogins)
	if len(s.audits) != 1 {
		t.Fatal("unknown names are resolved by the account queue, not inline")
	}
	<-s.audits
	read := func(directory string) string {
		t.Helper()
		data, err := os.ReadFile(filepath.Join(directory, time.Now().Format("2006-01-02")+".log"))
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	if log := read(s.SecurityLogs); strings.Count(log, "\n") != 1 || strings.Contains(log, "\x1b") || !strings.Contains(log, ` login.failed user="no such\nuser\x1b[2J" ip="192.0.2.7" detail="password"`) {
		t.Fatalf("instance log line: %q", log)
	}
	logs := filepath.Join(home, ".local", "state", "tuxee", security.LogDirectory)
	failed := func(counter string) {
		t.Helper()
		s.deliverAudit(context.Background(), auditEntry{security.Event{Time: time.Now(), Name: "login.failed", User: user.Name, IP: "192.0.2.7"}, &user, counter})
	}
	// An unauthenticated event must not create files for an account that never used Tuxee.
	anonymous := user
	s.deliverAuditAs(context.Background(), auditEntry{event: security.Event{Time: time.Now(), Name: "login.failed", User: user.Name}, counter: countFailedLogins}, &anonymous, "")
	if _, err := os.Stat(filepath.Join(home, ".local")); !os.IsNotExist(err) {
		t.Fatal("anonymous event created account files", err)
	}
	failed(countFailedLogins)
	failed(countFailedLogins)
	failed(countFailedSecondFactor)
	if log := read(logs); strings.Count(log, "\n") != 3 {
		t.Fatalf("account log: %q", log)
	}
	inbox := func(replacement string) []files.Notification {
		t.Helper()
		result, err := files.Run(context.Background(), user, files.Request{Operation: "notification-list", Replacement: replacement})
		if err != nil {
			t.Fatal(err)
		}
		if result.Inbox == nil {
			return nil
		}
		return result.Inbox.Items
	}
	if all := inbox(""); len(all) != 2 {
		t.Fatal("each counter keeps one notice", all)
	}
	logins := inbox(countFailedLogins)
	if len(logins) != 1 || logins[0].Type != "warning" || logins[0].Message == nil || logins[0].Message.Key != "notifications.failedLogins" || logins[0].Message.Vars["count"] != float64(2) {
		t.Fatalf("cumulative counter: %+v", logins)
	}
	if last, _ := logins[0].Message.Vars["last"].(map[string]any); last == nil || last["time"] == "" {
		t.Fatal("counter must carry its last attempt time", logins[0].Message.Vars)
	}
	// Dismissal deletes the notice, so counting starts over.
	if _, err := files.Run(context.Background(), user, files.Request{Operation: "notification-dismiss", Path: logins[0].ID}); err != nil {
		t.Fatal(err)
	}
	failed(countFailedLogins)
	if logins = inbox(countFailedLogins); len(logins) != 1 || logins[0].Message.Vars["count"] != float64(1) {
		t.Fatalf("counter after dismissal: %+v", logins)
	}
	// Turning failed-login notices off keeps logging but posts nothing.
	if err := os.MkdirAll(filepath.Join(home, ".config", "tuxee"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".config", "tuxee", "settings.json"), []byte(`{"failedLoginNotifications":false}`), 0600); err != nil {
		t.Fatal(err)
	}
	failed(countFailedLogins)
	failed(countFailedSecondFactor)
	if logins = inbox(countFailedLogins); len(logins) != 1 || logins[0].Message.Vars["count"] != float64(1) {
		t.Fatalf("notices while turned off: %+v", logins)
	}
	if codes := inbox(countFailedSecondFactor); len(codes) != 1 || codes[0].Message.Vars["count"] != float64(1) {
		t.Fatalf("2FA notices while turned off: %+v", codes)
	}
	if log := read(logs); strings.Count(log, "\n") != 6 {
		t.Fatalf("events are still logged while notices are off: %q", log)
	}
}
