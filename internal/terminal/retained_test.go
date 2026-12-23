package terminal

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"testing"
	"time"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
	"tuxee/internal/keeper"

	"golang.org/x/sys/unix"
)

func TestEnginePersistentCheckpoint(t *testing.T) {
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	_, err = e.Apply([]byte("shell\r\n\x1b[?1049hfullscreen\x1b[31"), 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := e.Checkpoint()
	if err != nil {
		t.Fatal(err)
	}
	r, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	if err = r.Restore(saved); err != nil {
		t.Fatal(err)
	}
	for _, engine := range []*Engine{e, r} {
		if _, err = engine.Apply([]byte("m red\x1b[?1049l\r\nafter"), 0, 0); err != nil {
			t.Fatal(err)
		}
	}
	a, _ := e.Capture()
	b, _ := r.Capture()
	if !bytes.Equal(a, b) {
		t.Fatal("parser/buffer continuation differs after restore")
	}
	var first, second map[string]any
	x, _ := e.call("archive")
	y, _ := r.call("archive")
	json.Unmarshal([]byte(x), &first)
	json.Unmarshal([]byte(y), &second)
	if first["text"] != second["text"] {
		t.Fatalf("archive chronology differs: %q != %q", first["text"], second["text"])
	}
}

func TestEngineCheckpointValidationMessages(t *testing.T) {
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	saved, err := e.Checkpoint()
	if err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		key  string
		edit func(map[string]any)
	}{
		{"engine.unknownStateVersion", func(s map[string]any) { s["version"] = 99 }},
		{"engine.terminalStateMustBePlainJson", func(s map[string]any) { s["archive"] = nil }},
		{"engine.invalidTerminalLine", func(s map[string]any) { s["archive"].(map[string]any)["history"] = []any{nil} }},
		{"engine.invalidTerminalCursorOrMargins", func(s map[string]any) { s["archive"].(map[string]any)["boundary"] = -1 }},
	} {
		t.Run(test.key, func(t *testing.T) {
			var value map[string]any
			if err := json.Unmarshal(saved, &value); err != nil {
				t.Fatal(err)
			}
			test.edit(value)
			data, _ := json.Marshal(value)
			message := i18n.Describe(e.Restore(data))
			if message == nil || message.Key != test.key {
				t.Fatalf("validation message: %+v", message)
			}
		})
	}
}

func TestRetainedGUIRecovery(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential worker")
	}
	for _, tool := range []string{"xterm", "tuxee-Xvnc", "matchbox-window-manager"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip(tool)
		}
	}
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	u, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	m.HistoryInstance = "keeper-gui-test"
	s, err := m.Create(u, u.Home, "GUI", 80, 24, "xterm -title keeper-survival -e bash", "#000000", "#ffffff", "bash", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	window := func(s *Session) uint32 {
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			state := s.Display.State()
			if state != nil && len(state.Windows) > 0 {
				return state.Windows[0].ID
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Fatalf("GUI never ready: %+v", s.Display.State())
		return 0
	}
	id, pid, xid := s.Info().ID, s.Info().PID, window(s)
	view, err := s.Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	first := <-view.Events
	view.Release(first)
	view.Close()
	if first.Type != "snapshot" || first.Display == nil || len(first.Display.Windows) == 0 || first.Display.Windows[0].ID != xid {
		t.Fatal("first viewer did not receive the window opened while detached")
	}
	manifest, err := s.keeper.Load(1, 16384)
	if err != nil {
		t.Fatal(err)
	}
	var damaged map[string]any
	if err = json.Unmarshal(manifest, &damaged); err != nil {
		t.Fatal(err)
	}
	damaged["Cookie"] = "00000000000000000000000000000000"
	bad, _ := json.Marshal(damaged)
	if err = s.keeper.Save(1, bad); err != nil {
		t.Fatal(err)
	}
	m.Detach()
	broken := NewManager()
	broken.HistoryInstance = m.HistoryInstance
	broken.RecoverHistory(u)
	recoverable, err := broken.Get(u, id)
	if err != nil {
		t.Fatal("observer failure lost terminal", err)
	}
	if _, exited, e := recoverable.keeper.Job(2); e != nil || exited {
		t.Fatal("observer failure killed GUI", e)
	}
	if err = recoverable.keeper.Save(1, manifest); err != nil {
		t.Fatal(err)
	}
	broken.Detach()
	n := NewManager()
	n.HistoryInstance = m.HistoryInstance
	defer n.Close()
	n.RecoverHistory(u)
	restored, err := n.Get(u, id)
	if err != nil {
		t.Fatal(err)
	}
	if restored.Info().PID != pid || window(restored) != xid {
		t.Fatal("GUI application was replaced")
	}
	if err = restored.Display.Activate(xid); err != nil {
		t.Fatal(err)
	}
}

func TestRetainedDisconnectDoesNotMarkShellExited(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential worker")
	}
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	m.HistoryInstance = "keeper-disconnect"
	s, err := m.Create(user, user.Home, "Retained", 80, 24, "", "#000000", "#ffffff", "bash", true, "en")
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		m.Detach()
		client, err := keeper.Connect(user, s.Info().ID, m.HistoryInstance)
		if err != nil {
			t.Error(err)
			return
		}
		if err := client.Stop(); err != nil {
			t.Error(err)
		}
		client.Close()
		s.releaseShell()
	}()
	account := m.account(user.UID)
	account.mu.Lock()
	defer func() {
		// Let the output reader finish through detach after inspecting the job watcher.
		s.mu.Lock()
		s.detached = true
		s.mu.Unlock()
		account.mu.Unlock()
	}()
	s.keeper.Close()
	select {
	case <-s.exited:
	case <-time.After(5 * time.Second):
		t.Fatal("job waiter did not wake on disconnect")
	}
	if info := s.Info(); info.Exited || info.TerminatedAt != nil {
		t.Fatalf("disconnect was recorded as process exit: %+v", info)
	}
}

func TestTerminalLifecycleSkipsUnrelatedKeeper(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential worker")
	}
	state := t.TempDir()
	t.Setenv("XDG_STATE_HOME", state)
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	m.HistoryInstance = "keeper-lifecycle"
	defer m.Close()
	stuck := newID()
	if _, err = files.Run(t.Context(), user, files.Request{
		Operation: "terminal-record", Instance: m.HistoryInstance, Path: stuck,
		Terminal: &files.TerminalRecord{ID: stuck, State: "dead", Name: "Stuck"},
	}); err != nil {
		t.Fatal(err)
	}
	dir, err := os.Open(filepath.Join(state, "tuxee", "terminals", stuck))
	if err != nil {
		t.Fatal(err)
	}
	defer dir.Close()
	if err = unix.Flock(int(dir.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	listener, err := net.ListenUnix("unixpacket", &net.UnixAddr{
		Net: "unixpacket", Name: fmt.Sprintf("/proc/self/fd/%d/keeper.sock", dir.Fd()),
	})
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	start := time.Now()
	s, err := m.Create(user, user.Home, "Healthy", 80, 24, "", "", "", "bash", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("create took %s", time.Since(start))
	start = time.Now()
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	t.Logf("close took %s", time.Since(start))
	if err = listener.SetDeadline(time.Now().Add(100 * time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if conn, err := listener.AcceptUnix(); err == nil {
		conn.Close()
		t.Fatal("terminal lifecycle attempted to attach to an unrelated keeper")
	} else if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatal(err)
	}
}

func TestRetainedManagerRecovery(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential worker")
	}
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	u, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	m.HistoryInstance = "keeper-test"
	s, err := m.Create(u, u.Home, "Retained", 80, 24, "stty -echo -icanon; printf BEFORE; cat", "#000000", "#ffffff", "bash", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	deadline := time.Now().Add(5 * time.Second)
	for {
		s.mu.Lock()
		offset := s.offset
		s.mu.Unlock()
		if offset > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no initial output")
		}
		time.Sleep(10 * time.Millisecond)
	}
	pid, id := s.Info().PID, s.Info().ID
	s.mu.Lock()
	initial, e := s.engine.call("archive")
	s.mu.Unlock()
	if e != nil || !bytes.Contains([]byte(initial), []byte("BEFORE")) {
		t.Fatalf("shell did not start: %s (%v)", initial, e)
	}
	// Simulate a crash after the rename commit but before the next archive
	// publication by restoring the previous on-disk metadata after detach.
	meta := filepath.Join(os.Getenv("XDG_STATE_HOME"), "tuxee/terminals", id, "meta.json")
	previous, err := os.ReadFile(meta)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Rename("Committed label"); err != nil {
		t.Fatal(err)
	}
	m.Detach()
	if err := os.WriteFile(meta, previous, 0600); err != nil {
		t.Fatal(err)
	}
	check, err := keeper.Connect(u, id, m.HistoryInstance)
	if err != nil {
		t.Fatal("guardian lost on detach", err)
	}
	_, dead, err := check.Job(1)
	check.Close()
	if err != nil || dead {
		t.Fatalf("shell lost on detach: dead=%v err=%v", dead, err)
	}
	// Read the file directly: the archive API would hide a missing shutdown flush.
	disk, err := os.ReadFile(os.Getenv("XDG_STATE_HOME") + "/tuxee/terminals/" + id + "/output.txt")
	if err != nil || !bytes.Contains(disk, []byte("BEFORE")) {
		t.Errorf("detach lost the durable post-mortem: %q (%v)", disk, err)
	}
	n := NewManager()
	n.HistoryInstance = m.HistoryInstance
	defer n.Close()
	n.RecoverHistory(u)
	retained, err := n.Get(u, id)
	if err != nil {
		t.Fatal(err)
	}
	if retained.Info().Name != "Committed label" {
		t.Error("stale archive replaced committed label")
	}
	if retained.Info().PID != pid {
		t.Fatal("shell replaced")
	}
	a, err := retained.Attach(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	first := <-a.Events
	a.Release(first)
	if !bytes.Contains(first.Snapshot, []byte("BEFORE")) {
		// Snapshot cells are numeric; the visual archive provides a text assertion.
		retained.mu.Lock()
		text, err := retained.engine.call("archive")
		retained.mu.Unlock()
		if err != nil || !bytes.Contains([]byte(text), []byte("BEFORE")) {
			t.Fatal("lost initial output", text, err)
		}
	}
	if err = a.Resize(103, 37); err != nil {
		t.Fatal(err)
	}
	if err = a.Write(context.Background(), []byte("AFTER")); err != nil {
		t.Fatal(err)
	}
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for {
		select {
		case event := <-a.Events:
			a.Release(event)
			if bytes.Contains(event.Data, []byte("AFTER")) {
				return
			}
		case <-timer.C:
			t.Fatal("input/output did not recover")
		}
	}
}

func TestRetainedReplayWait(t *testing.T) {
	// No manager or engine: an incomplete replay must not reach admission.
	s := &Session{replayed: make(chan struct{}), done: make(chan struct{})}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := s.Attach(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled replay: %v", err)
	}
	close(s.done)
	if _, err := s.Attach(t.Context()); err == nil {
		t.Fatal("attached to detached replay")
	}
	s.done = make(chan struct{})
	s.readDone = make(chan struct{})
	close(s.readDone)
	ctx, cancel = context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if _, err := s.Attach(ctx); err == nil || ctx.Err() != nil {
		t.Fatalf("waited on failed reader: %v", err)
	}
}

func TestRetainedShortJournal(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential worker")
	}
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	u, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	m.HistoryInstance = "short-journal"
	s, err := m.Create(u, u.Home, "journal", 80, 24, `stty raw -echo; printf 'row%05d\r\n' {1..5000}; printf 'READY\033[3'; IFS= read -r -N1 key; printf '1mKEY:%s' "$key"; cat`, "#000000", "#ffffff", "bash", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	id, pid := s.Info().ID, s.Info().PID
	deadline := time.Now().Add(10 * time.Second)
	for {
		s.mu.Lock()
		n := s.engine.native
		ready := n != nil && n.used > 4900 && n.state == 4
		s.mu.Unlock()
		if ready {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("missing pending CSI")
		}
		time.Sleep(time.Millisecond * 10)
	}
	defer func() {
		if c, err := keeper.Connect(u, id, "short-journal"); err == nil {
			c.Stop()
			c.Close()
		}
	}()
	for pass := 0; pass < 3; pass++ {
		m.Detach()
		if pass == 2 {
			interruptReplay(t, m, u, id)
		}
		instance := m.HistoryInstance
		m = NewManager()
		m.HistoryInstance = instance
		defer m.Close()
		m.RecoverHistory(u)
		s, err = m.Get(u, id)
		if err != nil {
			t.Fatal(err)
		}
		if s.Info().PID != pid || s.keeper.Tail <= s.keeper.Head || (pass < 2 && s.keeper.Head != 0) {
			t.Fatal("lost process or expanded short journal")
		}
		if pass == 2 && (s.keeper.Head == 0 || s.Info().Name != "during replay") {
			t.Fatal("replay prefix or committed rename lost")
		}
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		a, err := s.AttachDisplay(ctx, "", "1")
		cancel()
		if err != nil {
			t.Fatal(err)
		}
		first := <-a.Events
		a.SnapshotWritten()
		a.Release(first)
		if first.HistoryRows < 4900 || !bytes.Contains(first.PackedRows, []byte("row00100")) || !bytes.Contains(first.PackedRows, []byte("READY")) {
			t.Fatal("partial first snapshot")
		}
		s.mu.Lock()
		pending := s.engine.native.state
		s.mu.Unlock()
		if pending != 4 {
			t.Fatal("lost CSI")
		}
		a.Close()
	}
	a, err := s.Attach(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	a.Release(<-a.Events)
	if err = a.Write(t.Context(), []byte("x")); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	for !bytes.Contains(output.Bytes(), []byte("KEY:x")) {
		select {
		case e, ok := <-a.Events:
			if !ok {
				t.Fatal("ended")
			}
			output.Write(e.Data)
			a.Release(e)
		case <-timer.C:
			t.Fatal("lost input after replay")
		}
	}
}

// Drive the real guardian one record at a time instead of racing its reader.
// A rename seals the consumed prefix; detach must retain the unread suffix
// and must not replace the complete on-disk transcript with that prefix.
func interruptReplay(t *testing.T, m *Manager, u identity.User, id string) {
	t.Helper()
	output := filepath.Join(os.Getenv("XDG_STATE_HOME"), "tuxee/terminals", id, "output.txt")
	before, err := os.ReadFile(output)
	if err != nil || !bytes.Contains(before, []byte("READY")) {
		t.Fatal("missing complete transcript", err)
	}
	c, err := keeper.Connect(u, id, m.HistoryInstance)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	base, err := c.Load(0, MaxSnapshotBytes+16384)
	if err != nil {
		t.Fatal(err)
	}
	state, err := decodeRetained(base)
	if err != nil {
		t.Fatal(err)
	}
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	if err = e.Restore(state.Engine); err != nil {
		t.Fatal(err)
	}
	s := &Session{manager: m, user: u, info: state.Info, engine: e, keeper: c, offset: c.Head, committed: c.Head, background: state.Background, foreground: state.Foreground, used: state.Used, shellDirectory: state.ShellDirectory, replayed: make(chan struct{})}
	record, err := c.Read(c.Head)
	if err != nil || record.Offset <= c.Head || record.Offset >= c.Tail {
		t.Fatal("missing replay prefix", err)
	}
	if err = s.applyRetainedLocked(record); err != nil {
		t.Fatal(err)
	}
	if err = s.Rename("during replay"); err != nil {
		t.Fatal(err)
	}
	if err = s.retainDetachLocked(); err != nil {
		t.Fatal(err)
	}
	s.checkpointLocked()
	after, err := os.ReadFile(output)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("partial replay replaced archive", err)
	}
}

func TestRetainedEndedQuery(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential worker")
	}
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	u, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	m.HistoryInstance = "ended-query"
	defer m.Close()
	s, err := m.Create(u, u.Home, "query", 80, 24, `read trigger; printf '\033[6n'; read release; printf 'AFTER_%s\n' REPLY; exit`, "#000000", "#ffffff", "bash", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	id := s.Info().ID
	m.Detach()
	c, err := keeper.Connect(u, id, m.HistoryInstance)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if c != nil {
			c.Stop()
			c.Close()
		}
	}()
	if err = c.Input([]byte("go\n"), 0); err != nil {
		t.Fatal(err)
	}
	// Inspect without committing, so adoption must replay the query and a later output record.
	deadline := time.Now().Add(10 * time.Second)
	var query, final uint64
	var output []byte
	for offset := c.Head; ; {
		if time.Now().After(deadline) {
			t.Fatal("missing PTY end")
		}
		r, err := c.Read(offset)
		if err != nil {
			t.Fatal(err)
		}
		if r.Kind == 0 {
			time.Sleep(10 * time.Millisecond)
			continue
		}
		offset = r.Offset
		if r.Kind == keeper.End {
			break
		}
		output = append(output, r.Data...)
		if query == 0 && bytes.Contains(output, []byte("\x1b[6n")) {
			query = offset
			if err = c.Input([]byte("finish\n"), 0); err != nil {
				t.Fatal(err)
			}
		}
		if bytes.Contains(output, []byte("AFTER_REPLY")) {
			final = offset
		}
	}
	if query == 0 || final <= query {
		t.Fatal("missing separate post-query output")
	}
	if err = c.Input([]byte("\x1b[1;1R"), query); err != unix.EPIPE {
		t.Fatalf("late reply: %v", err)
	}
	c.Close()
	c = nil
	next := NewManager()
	next.HistoryInstance = m.HistoryInstance
	defer next.Close()
	next.RecoverHistory(u)
	for time.Now().Before(deadline) {
		if _, err = next.Get(u, id); err != nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	data, err := next.Archive(t.Context(), u, id)
	if err != nil || !bytes.Contains(data, []byte("AFTER_REPLY")) {
		t.Fatalf("lost final output: %v", err)
	}
}

func TestRetainedInvalidBase(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential worker")
	}
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	u, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	m.HistoryInstance = "invalid-base"
	defer m.Close()
	s, err := m.Create(u, u.Home, "base", 80, 24, `exec sleep 120`, "#000000", "#ffffff", "bash", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	id, pid := s.Info().ID, s.Info().PID
	m.Detach()
	next := NewManager()
	next.HistoryInstance = m.HistoryInstance
	defer func() {
		next.Close()
		if c, err := keeper.Connect(u, id, m.HistoryInstance); err == nil {
			c.Stop()
			c.Close()
		}
	}()
	connect := func() *keeper.Client {
		c, err := keeper.Connect(u, id, m.HistoryInstance)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	c := connect()
	base, err := c.Load(0, MaxSnapshotBytes+16384)
	c.Close()
	if err != nil {
		t.Fatal(err)
	}
	state, err := decodeRetained(base)
	if err != nil {
		t.Fatal(err)
	}
	state.Version++
	future, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	state.Version--
	state.Engine = json.RawMessage(`{"version":1,"display":{}}`)
	malformed, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	// Only the disposable guardian is modified. Retain the complete original in memory.
	head := c.Head
	for _, data := range [][]byte{base[:len(base)/2], malformed, future, base} {
		c = connect()
		if c.Head != head {
			c.Close()
			t.Fatal("unexpected checkpoint advancement")
		}
		err = c.Commit(c.Head, data)
		c.Close()
		if err != nil {
			t.Fatal(err)
		}
		next.RecoverHistory(u)
		got, err := next.Get(u, id)
		if !bytes.Equal(data, base) {
			if err == nil {
				t.Fatal("published damaged checkpoint")
			}
		} else if err != nil || got.Info().PID != pid {
			t.Fatalf("original process not recovered: %v", err)
		}
	}
}

func TestRetainedRotationFailure(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential worker")
	}
	// Restrict only this disposable controller, after its shell and guardian start.
	if os.Getenv("TUXEE_TEST_ROTATION_CHILD") != "1" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestRetainedRotationFailure$", "-test.timeout=90s")
		cmd.Env = append(os.Environ(), "TUXEE_TEST_ROTATION_CHILD=1")
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("rotation child: %v\n%s", err, output)
		}
		return
	}
	t.Setenv("XDG_STATE_HOME", t.TempDir())
	u, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	m.HistoryInstance = "rotation-failure"
	s, err := m.Create(u, u.Home, "rotation", 80, 24, `read trigger; printf '%079d\n' {1..15000}; printf 'QUIET\n'; read more; printf '%079d\n' {1..60000}; printf 'ROTATED\n'; read key; printf 'AFTER:%s\n' "$key"; exec sleep 120`, "#000000", "#ffffff", "bash", false, "en")
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	id, pid := s.Info().ID, s.Info().PID
	var limit unix.Rlimit
	if err = unix.Getrlimit(unix.RLIMIT_FSIZE, &limit); err != nil {
		t.Fatal(err)
	}
	reduced := limit
	reduced.Cur = 64 << 10
	signal.Ignore(unix.SIGXFSZ)
	if err = unix.Setrlimit(unix.RLIMIT_FSIZE, &reduced); err != nil {
		t.Fatal(err)
	}
	restore := func() {
		if err := unix.Setrlimit(unix.RLIMIT_FSIZE, &limit); err != nil {
			t.Fatal(err)
		}
	}
	defer restore()
	if err = s.keeper.Input([]byte("go\n"), 0); err != nil {
		t.Fatal(err)
	}
	wait := func(ready func() bool) {
		deadline := time.Now().Add(20 * time.Second)
		for {
			s.mu.Lock()
			ok := ready()
			s.mu.Unlock()
			if ok {
				return
			}
			select {
			case <-s.readDone:
				t.Fatal("rotation failure stopped reader")
			case <-time.After(10 * time.Millisecond):
			}
			if time.Now().After(deadline) {
				t.Fatal("rotation timeout")
			}
		}
	}
	visible := func(marker string) bool {
		if s.engine.native == nil {
			return false
		}
		for _, row := range s.engine.native.screen {
			if bytes.Contains(appendCells(nil, row.cells), []byte(marker)) {
				return true
			}
		}
		return false
	}
	wait(func() bool { return s.rotationRetry != nil && s.committed == 0 && visible("QUIET") })
	restore()
	// Even without new PTY output, rotation must recover from the failed write.
	wait(func() bool { return s.committed == s.offset && s.rotationRetry == nil })
	// Keep the next failure in place until the guardian stops accepting PTY
	// output. Its 4 MiB ring reserves room for one more 16 KiB record.
	if err = unix.Setrlimit(unix.RLIMIT_FSIZE, &reduced); err != nil {
		t.Fatal(err)
	}
	if err = s.keeper.Input([]byte("more\n"), 0); err != nil {
		t.Fatal(err)
	}
	wait(func() bool { return s.rotationRetry != nil && s.offset-s.committed > (4<<20)-16392 })
	restore()
	wait(func() bool { return s.rotationRetry == nil && visible("ROTATED") })
	m.Detach()
	next := NewManager()
	next.HistoryInstance = m.HistoryInstance
	defer func() {
		if c, err := keeper.Connect(u, id, m.HistoryInstance); err == nil {
			c.Stop()
			c.Close()
		}
	}()
	defer next.Close()
	next.RecoverHistory(u)
	s, err = next.Get(u, id)
	if err != nil || s.Info().PID != pid {
		t.Fatal("lost shell", err)
	}
	if err = s.keeper.Input([]byte("ok\n"), 0); err != nil {
		t.Fatal(err)
	}
	wait(func() bool { return visible("AFTER:ok") })
	a, err := s.AttachDisplay(t.Context(), "", "1")
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	first := <-a.Events
	a.SnapshotWritten()
	a.Release(first)
	if bytes.Count(first.PackedRows, []byte("ROTATED")) != 1 || !bytes.Contains(first.PackedRows, []byte("60000")) {
		t.Fatal("lost or repeated output")
	}
}

func TestInterpreterRetainedEnvelope(t *testing.T) {
	e, err := newInterpreter(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	row := []byte("e\u0301\x1b]8;;https://example.invalid/?a&b\x1b\\linked\x1b]8;;\x1b\\\r\n")
	if _, err = e.Apply(append(bytes.Repeat(row, 130), "\x1b[?1049h\x1b[31"...), 0, 0); err != nil {
		t.Fatal(err)
	}
	state := retainedState{Version: 1, ShellDirectory: `/fixture/"<&`}
	var out bytes.Buffer
	if err = state.write(&out, e); err != nil {
		t.Fatal(err)
	}
	want, err := e.Checkpoint()
	if err != nil {
		t.Fatal(err)
	}
	got, err := decodeRetained(out.Bytes())
	if err != nil || got.ShellDirectory != state.ShellDirectory || !bytes.Equal(got.Engine, want) {
		t.Fatalf("retained checkpoint mismatch: %v", err)
	}
	var legacy retainedState
	if err = json.Unmarshal(out.Bytes(), &legacy); err != nil || !bytes.Equal(legacy.Engine, want) {
		t.Fatalf("legacy checkpoint mismatch: %v", err)
	}
	if err = state.write(failingCheckpoint{}, e); !errors.Is(err, unix.ENOSPC) {
		t.Fatalf("checkpoint failure: %v", err)
	}
}

type failingCheckpoint struct{}

func (failingCheckpoint) Write(p []byte) (int, error) {
	if bytes.Contains(p, []byte(`"wrapped":`)) {
		return 0, unix.ENOSPC
	}
	return len(p), nil
}
