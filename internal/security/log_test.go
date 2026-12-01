package security

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSecurityLogDailyFilesRetentionAndLimit(t *testing.T) {
	dir := filepath.Join(t.TempDir(), LogDirectory)
	day := time.Date(2026, 12, 1, 23, 59, 0, 0, time.Local)
	line := Event{Time: day, Name: "login.failed", User: "ro\"ot\n\x1b[31m" + strings.Repeat("x", 300), IP: "2001:db8::1", Detail: "password"}.String()
	if strings.Count(line, "\n") != 1 || strings.ContainsAny(line, "\x1b") || len(line) > 600 || !strings.HasPrefix(line, day.Format(time.RFC3339)+` login.failed user="ro\"ot\n\x1b[31m`) {
		t.Fatalf("event must be one bounded, quoted line: %q", line)
	}
	for _, old := range []string{"2026-10-31.log", "2026-11-02.log", "notes.txt"} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, old), []byte("old\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := AppendLog(dir, day, line); err != nil {
		t.Fatal(err)
	}
	if err := AppendLog(dir, day.Add(2*time.Minute), "next day\n"); err != nil {
		t.Fatal(err)
	}
	names, _ := filepath.Glob(filepath.Join(dir, "*"))
	for i := range names {
		names[i] = filepath.Base(names[i])
	}
	if got := strings.Join(names, " "); got != "2026-11-02.log 2026-12-01.log 2026-12-02.log notes.txt" {
		t.Fatal("grouping by local day and 30-day retention:", got)
	}
	info, err := os.Stat(filepath.Join(dir, "2026-12-01.log"))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("log must be private", info, err)
	}
	full := filepath.Join(dir, "2026-12-03.log")
	if err = os.WriteFile(full, []byte(strings.Repeat("a", LogDayBytes-200)+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if err = AppendLog(dir, day.Add(48*time.Hour), strings.Repeat("b", 150)+"\n"); err != nil {
			t.Fatal(err)
		}
	}
	data, _ := os.ReadFile(full)
	if len(data) != LogDayBytes || strings.Count(string(data), "log.truncated") != 1 || strings.Contains(string(data), "bbb") {
		t.Fatal("daily limit must end with one marker", len(data))
	}
	if err = os.Remove(full); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(filepath.Join(dir, "notes.txt"), full); err != nil {
		t.Fatal(err)
	}
	if AppendLog(dir, day.Add(48*time.Hour), "x\n") == nil {
		t.Fatal("followed a symlinked log")
	}
	if err = os.Chmod(dir, 0777); err != nil {
		t.Fatal(err)
	}
	if AppendLog(dir, day, "x\n") == nil {
		t.Fatal("wrote into a directory other accounts can modify")
	}
}

func TestSecurityLogHistory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), LogDirectory)
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, time.Local)
	write := func(at time.Time, name, agent string) {
		t.Helper()
		if err := AppendLog(dir, at, Event{Time: at, Name: name, User: "ro ot", IP: "2001:db8::1", Detail: "second factor", Agent: agent}.String()); err != nil {
			t.Fatal(err)
		}
	}
	write(now.AddDate(0, 0, -9), "login.succeeded", "old")
	write(now.AddDate(0, 0, -6), "login.succeeded", "Mozilla/5.0 \"quoted\"\n=x ip=\"forged\"")
	write(now.AddDate(0, 0, -1), "logout", "ignored")
	write(now.Add(-time.Hour), "login.failed", "curl/8")
	for range 150 {
		write(now, "login.failed", "flood")
	}
	events, err := ReadLog(dir, now, "login.succeeded", "login.failed")
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 101 || events[0].Agent != "flood" || events[100].Name != "login.succeeded" {
		t.Fatalf("newest first, one hundred per event, one week: %d %+v", len(events), events[len(events)-1])
	}
	last := events[100]
	if last.User != "ro ot" || last.IP != "2001:db8::1" || last.Detail != "second factor" || last.Agent != "Mozilla/5.0 \"quoted\"\n=x ip=\"forged\"" || !last.Time.Equal(now.AddDate(0, 0, -6)) {
		t.Fatalf("fields must survive quoting: %+v", last)
	}
	if events, err = ReadLog(filepath.Join(dir, "missing"), now, "login.failed"); err != nil || len(events) != 0 {
		t.Fatal(events, err)
	}
}
