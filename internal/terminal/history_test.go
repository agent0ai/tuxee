package terminal

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
	"tuxee/internal/keeper"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "__keeper" {
		if err := keeper.Worker(); err != nil {
			_ = json.NewEncoder(os.Stderr).Encode(i18n.Describe(err))
			os.Exit(1)
		}
		os.Exit(0)
	}
	if len(os.Args) > 1 && os.Args[1] == "__files" {
		if files.Worker() != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func TestInputHistoryConcurrentAppendAndClose(t *testing.T) {
	t.Setenv("XDG_STATE_HOME", "")
	if os.Geteuid() != 0 {
		t.Skip("credential-dropped worker requires root")
	}
	user := identity.User{Name: "root", Home: t.TempDir(), Shell: "/bin/sh"}
	m := NewManager()
	m.HistoryInstance = "history-test"
	defer m.Close()
	s, err := m.Create(user, user.Home, "history", 80, 24, "", "", "", user.Shell, false, "en")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	var savedDrafts atomic.Int32
	var draftWriters sync.WaitGroup
	for i := range 8 {
		draftWriters.Go(func() {
			if _, err := m.InputDraft(ctx, user, s.Info().ID, &files.TerminalDraft{Text: "draft " + strconv.Itoa(i), Open: true}); err == nil {
				savedDrafts.Add(1)
			}
		})
	}
	draftWriters.Wait()
	if savedDrafts.Load() != 1 {
		t.Fatalf("conflicting saves accepted: %d", savedDrafts.Load())
	}
	a, err := s.Attach(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if err := a.Write(ctx, []byte("\r")); err != nil {
		t.Fatal(err)
	}
	var writers sync.WaitGroup
	for i := range 12 {
		writers.Go(func() {
			if _, err := s.InputHistory(ctx, "entry "+strconv.Itoa(i)); err != nil {
				t.Error(err)
			}
		})
	}
	writers.Wait()
	history, err := s.InputHistory(ctx, "")
	if err != nil || len(history) != 12 {
		t.Fatalf("lost concurrent appends: %v, %v", history, err)
	}
	if _, err := s.InputHistory(ctx, strings.Repeat("x", files.InputHistoryEntryBytes+1)); err == nil {
		t.Fatal("accepted oversized entry")
	}
	for i := range 12 {
		writers.Go(func() { _, _ = s.InputHistory(ctx, "closing "+strconv.Itoa(i)) })
	}
	writers.Go(func() { m.PruneHistory(user) })
	s.Close()
	writers.Wait()
	if _, err := s.InputHistory(ctx, "late write"); err == nil {
		t.Fatal("closed session accepted history")
	}
	if history, err := s.InputHistory(ctx, ""); err != nil || len(history) != 0 {
		t.Fatalf("closed history: %v, %v", history, err)
	}
	path := filepath.Join(user.Home, ".local", "state", "tuxee", "terminals", s.Info().ID)
	data, err := os.ReadFile(filepath.Join(path, "meta.json"))
	if err != nil || !strings.Contains(string(data), `"state":"closed"`) {
		t.Fatalf("closed archive missing: %s %v", data, err)
	}
	saved, err := os.ReadFile(filepath.Join(path, "input-history.json"))
	if err != nil || strings.Contains(string(saved), "late write") {
		t.Fatalf("closed history changed: %s %v", saved, err)
	}
}
