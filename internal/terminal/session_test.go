package terminal

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"tuxee/internal/identity"
)

func TestShellUmask(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential-switching integration requires root")
	}
	previous := syscall.Umask(0077)
	defer syscall.Umask(previous)
	// Use a traversable parent even when the checkout and Go test cache are private.
	parent, err := os.MkdirTemp("", "tuxee-shell-mask-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(parent)
	if err := os.Chmod(parent, 0755); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name        string
		uid         uint32
		interactive bool
		profile     string
		mask        os.FileMode
	}{
		{name: "root-command", mask: 0022},
		{name: "root-interactive", interactive: true, mask: 0022},
		{name: "unprivileged", uid: 65534, mask: 0022},
		{name: "profile-override", uid: 65534, profile: "umask 027\n", mask: 0027},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := filepath.Join(parent, tc.name+" ' space")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chown(dir, int(tc.uid), int(tc.uid)); err != nil {
				t.Fatal(err)
			}
			if tc.profile != "" {
				if err := os.WriteFile(filepath.Join(dir, ".profile"), []byte(tc.profile), 0644); err != nil {
					t.Fatal(err)
				}
				if err := os.Chown(filepath.Join(dir, ".profile"), int(tc.uid), int(tc.uid)); err != nil {
					t.Fatal(err)
				}
			}
			user := identity.User{Name: tc.name, UID: tc.uid, GID: tc.uid, Home: dir, Shell: "/bin/sh"}
			m := NewManager()
			defer m.Close()
			command := `printf data > file; mkdir folder; sh -c 'printf child > child'; printf '%s' "$$" > pid`
			startup := command + "\nexit"
			if tc.interactive {
				startup = ""
			}
			s, err := m.Create(user, dir, "mask", 80, 24, startup, "", "", user.Shell, false, "en")
			if err != nil {
				t.Fatal(err)
			}
			if tc.interactive {
				a, err := s.Attach(context.Background())
				if err != nil {
					t.Fatal(err)
				}
				defer a.Close()
				if err := a.Write(context.Background(), []byte(command+"\nexit\n")); err != nil {
					t.Fatal(err)
				}
			}
			select {
			case <-s.exited:
			case <-time.After(5 * time.Second):
				t.Fatal("shell did not finish")
			}
			for name, want := range map[string]os.FileMode{"file": 0666 &^ tc.mask, "child": 0666 &^ tc.mask, "folder": 0777 &^ tc.mask} {
				info, err := os.Stat(filepath.Join(dir, name))
				if err != nil {
					t.Fatal(err)
				}
				if info.Mode().Perm() != want || info.Sys().(*syscall.Stat_t).Uid != tc.uid {
					t.Errorf("%s: mode=%o uid=%d, want %o uid=%d", name, info.Mode().Perm(), info.Sys().(*syscall.Stat_t).Uid, want, tc.uid)
				}
			}
			pid, err := os.ReadFile(filepath.Join(dir, "pid"))
			if err != nil || string(pid) != strconv.Itoa(s.Info().PID) {
				t.Fatalf("shell PID changed: %q, %v", pid, err)
			}
		})
	}
	private := filepath.Join(parent, "server-private")
	if err := os.WriteFile(private, nil, 0666); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(private); err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("server's private mask changed: %v, %v", info, err)
	}
}

func TestBackgroundUpdatesOwnedSessions(t *testing.T) {
	m := NewManager()
	owner := identity.User{UID: 1000}
	for _, id := range []string{"attached", "detached", "other"} {
		e, err := NewEngine(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		defer e.Close()
		s := &Session{manager: m, user: owner, engine: e, views: make(map[string]*Attachment)}
		if id == "other" {
			s.user.UID++
		}
		m.sessions[id] = s
	}
	a, err := m.sessions["attached"].Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	<-a.Events
	m.SetBackground(owner, "#123456", "")
	if event := <-a.Events; event.Type != "background" || event.Background != "#123456" {
		t.Fatalf("missing ordered background event: %+v", event)
	}
	for id, s := range m.sessions {
		update, err := s.engine.Apply([]byte("\x1b]11;?\x07"), 0, 0)
		want := "1212/3434/5656"
		if id == "other" {
			want = "1818/1f1f/2e2e"
		}
		if err != nil || !strings.Contains(string(update.Reply), want) {
			t.Fatalf("%s: %q, %v", id, update.Reply, err)
		}
	}
	s := m.sessions["attached"]
	if _, err := s.engine.Apply([]byte("\x1b]11;#654321\x07"), 0, 0); err != nil {
		t.Fatal(err)
	}
	m.SetBackground(owner, "#123456", "")
	if len(a.Events) != 0 {
		t.Fatal("unchanged preference must not overwrite application colors")
	}
	m.SetBackground(owner, "", "")
	if event := <-a.Events; event.Type != "background" || event.Background != "" {
		t.Fatalf("missing reset event: %+v", event)
	}

	m.SetBackground(owner, "#f8f9fc", "#1c2638")
	if event := <-a.Events; event.Type != "background" || event.Foreground != "#1c2638" || event.Background != "#f8f9fc" {
		t.Fatalf("missing theme event: %+v", event)
	}
	for id, s := range m.sessions {
		update, err := s.engine.Apply([]byte("\x1b]10;?\x07"), 0, 0)
		want := "1c1c/2626/3838"
		if id == "other" {
			want = "e6e6/eded/f3f3"
		}
		if err != nil || !strings.Contains(string(update.Reply), want) {
			t.Fatalf("%s foreground: %q %v", id, update.Reply, err)
		}
	}
}

func TestDetachedPTYAndController(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential-switching integration requires root")
	}
	u, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	defer m.Close()
	s, err := m.Create(u, t.TempDir(), "test", 80, 24, "printf 'STARTED'; while :; do printf '.'; sleep 0.05; done", "", "", "/bin/sh", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	a, err := s.Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if first := <-a.Events; first.Type != "snapshot" || !first.Control {
		t.Fatalf("initial attach %#v", first)
	}
	b, err := s.Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if first := <-b.Events; first.Control {
		t.Fatal("second view stole control")
	}
	if err = b.Write(context.Background(), []byte("x")); err == nil {
		t.Fatal("observer input accepted")
	}
	if err = b.TakeControl(); err != nil {
		t.Fatal(err)
	}
	if err = a.Write(context.Background(), []byte("x")); err == nil {
		t.Fatal("old controller retained input")
	}
	pid := s.Info().PID
	a.Close()
	b.Close()
	time.Sleep(100 * time.Millisecond)
	c, err := s.Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	first := <-c.Events
	if first.Type != "snapshot" || !strings.Contains(snapshotText(t, first.Snapshot, "normal"), "STARTED") {
		t.Fatal("lost retained display")
	}
	if s.Info().PID != pid {
		t.Fatal("reconnect replaced process")
	}
	time.Sleep(600 * time.Millisecond)
	if _, err = m.Get(u, s.info.ID); err != nil {
		t.Fatal("attached terminal expired")
	}
	c.Close()
	time.Sleep(600 * time.Millisecond)
	if info := s.Info(); info.Exited || info.Attached != 0 || info.PID != pid {
		t.Fatalf("detachment changed the running process: %#v", info)
	}
	if _, err = m.Get(u, s.info.ID); err != nil {
		t.Fatal("detached terminal disappeared")
	}
	s.Close()
	if _, err = m.Get(u, s.info.ID); err == nil {
		t.Fatal("explicitly closed terminal remains listed")
	}
}

func TestReconnectReplacesOnlyItsOwnViewer(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential-switching integration requires root")
	}
	u, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	defer m.Close()
	s, err := m.Create(u, t.TempDir(), "test", 80, 24, "", "", "", "/bin/sh", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	a, err := s.AttachViewer(context.Background(), "first")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		<-a.Done
		if m.snapshotBytes[1].Load() == 0 {
			t.Error("premature snapshot release")
		}
		a.Close()
	}()
	if event := <-a.Events; !event.Control {
		t.Fatal("first viewer lacks control")
	}
	canceled, cancelNow := context.WithCancel(context.Background())
	cancelNow()
	if _, err := s.AttachViewer(canceled, "first"); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled recovery: %v", err)
	}
	if err := a.Write(context.Background(), []byte("x")); err != nil {
		t.Fatalf("canceled recovery detached the active viewer: %v", err)
	}
	b, err := s.AttachViewer(context.Background(), "second")
	if err != nil {
		t.Fatal(err)
	}
	bSnapshot := <-b.Events
	if bSnapshot.Control {
		t.Fatal("second viewer stole control")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	replacement, err := s.AttachViewer(ctx, "first")
	if err != nil {
		t.Fatal(err)
	}
	go func() { <-replacement.Done; replacement.Close() }()
	if event := <-replacement.Events; !event.Control {
		t.Fatal("replacement did not recover control")
	}
	if err := a.Write(context.Background(), []byte("x")); err == nil {
		t.Fatal("stale attachment accepted input")
	}
	b.Release(bSnapshot)
	if err := b.TakeControl(); err != nil {
		t.Fatal(err)
	}
	again, err := s.AttachViewer(ctx, "first")
	if err != nil {
		t.Fatal(err)
	}
	if event := <-again.Events; event.Control {
		t.Fatal("replacement stole another viewer's control")
	}
	again.Close()
	b.Close()
}

func TestManagerCloseWaitsForClosingTerminal(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires root")
	}
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	defer m.Close()
	dir := t.TempDir()
	s, err := m.Create(user, dir, "closing", 80, 24, "trap '' HUP; printf ready > ready; exec sleep 60", "", "", "/bin/sh", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(dir + "/ready"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("terminal did not become ready")
		}
		time.Sleep(10 * time.Millisecond)
	}
	go s.Close()
	for {
		if _, err := m.Get(user, s.info.ID); err != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("terminal did not start closing")
		}
		time.Sleep(time.Millisecond)
	}
	m.Close()
	select {
	case <-s.exited:
	default:
		t.Fatal("manager returned while the closing shell was still running or unreaped")
	}
	if err := syscall.Kill(s.info.PID, 0); err != syscall.ESRCH {
		t.Fatalf("terminal process remains after manager cleanup: %v", err)
	}
}

func TestReattachEndedProcessReportsExit(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("requires root")
	}
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	defer m.Close()
	s, err := m.Create(user, t.TempDir(), "ended", 80, 24, "printf 'DONE'; exit", "", "", "/bin/sh", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-s.exited:
	case <-time.After(3 * time.Second):
		t.Fatal("command did not exit")
	}
	a, err := s.Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if event := <-a.Events; event.Type != "snapshot" {
		t.Fatal("missing retained display")
	}
	if event := <-a.Events; event.Type != "exit" {
		t.Fatal("ended session did not report exit")
	}
	other := exec.Command("sleep", "30")
	other.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := other.Start(); err != nil {
		t.Fatal(err)
	}
	otherExited := make(chan struct{})
	go func() { other.Wait(); close(otherExited) }()
	defer func() { other.Process.Kill(); <-otherExited }()
	// Simulate reuse of a retained, already-reaped shell's numeric PID.
	s.cmd.Process.Pid = other.Process.Pid
	s.Close()
	select {
	case <-otherExited:
		t.Fatal("closing an ended terminal signaled a reused PID")
	case <-time.After(30 * time.Millisecond):
	}
}

func TestSnapshotAdmission(t *testing.T) {
	m := NewManager()
	a, b := m.account(1), m.account(2)
	ctx := context.Background()
	for range cap(a.history.active) {
		release, err := a.history.acquire(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer release()
	}
	deadline, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	if _, err := a.history.acquire(deadline); err != context.DeadlineExceeded {
		t.Fatal(err)
	}
	if len(a.history.pending) != cap(a.history.active) {
		t.Fatal("cancelled waiter leaked")
	}
	for range 32 {
		a.history.pending <- struct{}{}
	}
	if _, err := a.history.acquire(ctx); err == nil {
		t.Fatal("unbounded queue")
	}
	for _, lane := range []captureLane{a.fresh, b.history, b.fresh} {
		ctx, cancel := context.WithTimeout(ctx, time.Second)
		release, err := lane.acquire(ctx)
		cancel()
		if err != nil {
			t.Fatal(err)
		}
		release()
	}
	for range 2 {
		release, err := m.chargeSnapshot(a, MaxSnapshotBytes)
		if err != nil {
			t.Fatal(err)
		}
		defer release()
	}
	if _, err := m.chargeSnapshot(a, MaxSnapshotBytes); err == nil {
		t.Fatal("unbounded payloads")
	}
	for _, other := range []*account{a, b} {
		release, err := m.chargeSnapshot(other, 32768)
		if err != nil {
			t.Fatal(err)
		}
		release()
		release()
	}
	release, err := m.chargeSnapshot(b, MaxSnapshotBytes)
	if err != nil {
		t.Fatal(err)
	}
	release()
}

func TestInventoryIndependentOfCapture(t *testing.T) {
	m := NewManager()
	u := identity.User{UID: 1001}
	s := &Session{manager: m, user: u, info: Info{ID: "busy", Name: "busy"}}
	s.publishLocked()
	m.sessions["busy"] = s
	s.mu.Lock()
	defer s.mu.Unlock()
	other := m.account(1002)
	other.mu.Lock()
	defer other.mu.Unlock()
	done := make(chan bool, 1)
	go func() {
		values, err := m.ArchiveInventory(context.Background(), u)
		m.SetBackground(u, "", "")
		done <- err == nil && len(values) == 1 && values[0].Name == "busy" && m.RunningCount() == 1
	}()
	select {
	case ok := <-done:
		if !ok {
			t.Fatal("inventory mismatch")
		}
	case <-time.After(time.Second):
		t.Fatal("metadata blocked on output lock")
	}
}

func TestSnapshotPermitFollowsAttachment(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("real PTY requires root")
	}
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	defer m.Close()
	s, err := m.Create(user, t.TempDir(), "snapshot", 80, 24, "exec sleep 60", "", "", "/bin/sh", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	a, err := s.Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := s.Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	c, err := s.Attach(ctx)
	if err != nil {
		t.Fatal(err)
	}
	a.SnapshotWritten()
	b.SnapshotWritten()
	c.SnapshotWritten()
	if m.snapshotBytes[1].Load() != 0 {
		t.Fatal("render ACK blocked memory release")
	}
	a.Release(<-a.Events)
	defer c.Close()
	b.Close()
	c.Close()
	a.Close()
	if m.snapshotBytes[1].Load() != 0 {
		t.Fatal("closed attachment leaked recovery admission")
	}
	slow, err := s.Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer slow.Close()
	s.mu.Lock()
	for range 17 {
		s.sendLocked(slow, Event{Type: "data", Data: make([]byte, 65536)})
	}
	s.mu.Unlock()
	if s.Info().Attached != 0 || s.Info().Exited {
		t.Fatal("overflow must detach only the slow view")
	}
	if m.snapshotBytes[1].Load() == 0 {
		t.Fatal("overflow released a snapshot still owned by the transport")
	}
	slow.Close()
	if m.snapshotBytes[1].Load() != 0 {
		t.Fatal("closed transport leaked snapshot admission")
	}
}

func TestWorkingDirectoryClosed(t *testing.T) {
	for _, session := range []*Session{{closed: true}, {info: Info{Exited: true}}} {
		if _, err := session.WorkingDirectory(context.Background()); err == nil {
			t.Fatal("closed session exposed a working directory")
		}
	}
}

// Exercise the real metadata -> creation -> initial snapshot path while an
// existing PTY holds its output lock for a full scrollback recovery.
func TestCreateDuringFullRecovery(t *testing.T) {
	if os.Getenv("TUXEE_TERMINAL_BENCHMARK") == "" || os.Geteuid() != 0 {
		t.Skip("opt-in PTY benchmark")
	}
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	defer m.Close()
	dir := t.TempDir()
	create := func() *Session {
		s, err := m.Create(user, dir, "load", 80, 24, "exec sleep 90", "", "", "/bin/sh", false, "en")
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	old := create()
	measure := func(label string) {
		start := time.Now()
		if _, err := m.ArchiveInventory(t.Context(), user); err != nil {
			t.Fatal(err)
		}
		inventory := time.Since(start)
		fresh := create()
		a, err := fresh.Attach(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		a.Release(<-a.Events)
		a.Close()
		t.Logf("%s: inventory %s, through first snapshot %s", label, inventory, time.Since(start))
	}
	measure("idle")
	block := []byte(strings.Repeat(strings.Repeat("x", 79)+"\r\n", 100))
	old.mu.Lock()
	for range 50 {
		_, err = old.engine.Apply(block, 0, 0)
		if err != nil {
			break
		}
	}
	old.mu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		old.mu.Lock()
		_, err = old.engine.Apply([]byte("x"), 0, 0)
		old.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
		done := make(chan *Attachment, 1)
		go func() {
			a, err := old.Attach(t.Context())
			if err != nil {
				t.Error(err)
			}
			done <- a
		}()
		deadline := time.Now().Add(3 * time.Second)
		for old.mu.TryLock() {
			old.mu.Unlock()
			if time.Now().After(deadline) {
				t.Fatal("capture never started")
			}
			time.Sleep(time.Millisecond)
		}
		measure("during 5000-line capture")
		a := <-done
		if a == nil {
			t.Fatal("missing recovery")
		}
		event := <-a.Events
		if len(event.Snapshot) < 4<<20 {
			t.Fatal("expected multi-megabyte snapshot")
		}
		a.Release(event)
		a.Close()
	}
}
