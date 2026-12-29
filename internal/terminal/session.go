package terminal

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/keeper"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
	"tuxee/internal/audio"
	"tuxee/internal/desktop"
	"tuxee/internal/identity"
)

type Event struct {
	Text        *i18n.Message   `json:"text,omitempty"`
	Display     *desktop.State  `json:"display,omitempty"`
	Type        string          `json:"type"`
	Data        []byte          `json:"data,omitempty"`
	Snapshot    json.RawMessage `json:"snapshot,omitempty"`
	HistorySafe bool            `json:"-"` // Native output may scroll but never rewrites older history.
	History     *PackedHistory  `json:"-"`
	HistoryRows int             `json:"-"`
	PackedRows  []byte          `json:"-"`
	Columns     int             `json:"columns,omitempty"`
	Rows        int             `json:"rows,omitempty"`
	Control     bool            `json:"control"`
	Message     string          `json:"message,omitempty"`
	Background  string          `json:"background,omitempty"`
	Foreground  string          `json:"foreground,omitempty"`
	Clipboard   uint64          `json:"clipboard,omitempty"`
}

// Bytes charges live output; serialized snapshots use separate recovery admission.
func (e Event) Bytes() int {
	n := len(e.Data) + len(e.Message) + len(e.Background) + len(e.Foreground) + 64
	if e.Text != nil {
		data, _ := json.Marshal(e.Text)
		n += len(data)
	}
	if e.Display != nil {
		for _, w := range e.Display.Windows {
			n += len(w.Title) + len(w.Icon) + 64
		}
	}
	return n
}

type Info struct {
	StartedAt    *time.Time `json:"startedAt,omitempty"`
	TerminatedAt *time.Time `json:"terminatedAt,omitempty"`
	FoundDeadAt  *time.Time `json:"foundDeadAt,omitempty"`
	ExpiresAt    *time.Time `json:"expiresAt,omitempty"`
	ClosedAt     *time.Time `json:"closedAt,omitempty"`
	ID           string     `json:"id"`
	Name         string     `json:"name"`
	Directory    string     `json:"directory"`
	PID          int        `json:"pid"`
	Exited       bool       `json:"exited"`
	Attached     int        `json:"attached"`
}

type Manager struct {
	registryMu          sync.Mutex
	archiveAccountsPath string
	archiveAccounts     map[string]uint32
	archiveStop         chan struct{}
	archiveStopped      chan struct{}
	HistoryInstance     string
	Audio               audio.Manager
	mu                  sync.Mutex
	closing             sync.WaitGroup
	sessions            map[string]*Session
	closed              bool
	lifecycle           sync.RWMutex
	starting            map[string]bool
	accounts            sync.Map
	snapshotBytes       [2]atomic.Int64
}

type Session struct {
	metadata atomic.Pointer[sessionMetadata]
	Display  *desktop.Display
	mu       sync.Mutex
	// hangupMu serializes guardian hangup across concurrent closers.
	hangupMu         sync.Mutex
	hungUp           bool
	manager          *Manager
	user             identity.User
	info             Info
	cmd              *exec.Cmd
	pty              *os.File
	engine           *Engine
	views            map[string]*Attachment
	controller       string
	input            chan inputFrame
	done             chan struct{}
	exited           chan struct{}
	closed           bool
	redrawTimer      *time.Timer
	background       string
	foreground       string
	archiveMu        sync.Mutex // capture through publication, before the output lock
	archiveDirty     bool
	archiveDead      bool
	archiveSaved     bool // final output published; guarded by account.mu
	used             bool
	keeper           *keeper.Client
	job              *keeper.Job
	offset           uint64
	committed        uint64
	rotationRetry    *time.Timer
	committedName    string
	uncommittedReply bool
	replayed         chan struct{} // immutable after publication; closes at the adoption watermark
	detached         bool
	readDone         chan struct{}
	releaseShell     func()
	releaseAudio     func()
	releaseOnce      sync.Once
	shellDirectory   string
}

type Attachment struct {
	session         *Session
	ID              string
	viewer          string
	Events          chan Event
	Done            chan struct{}
	queued          int
	drained         chan struct{}
	closed          bool
	releaseSnapshot func()
}

type inputFrame struct {
	data     []byte
	consumed chan error
}

func NewManager() *Manager {
	return &Manager{sessions: make(map[string]*Session), starting: make(map[string]bool)}
}
func newID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

func (m *Manager) Create(user identity.User, directory, name string, columns, rows int, command, background, foreground, shell string, prompt bool, language string) (*Session, error) {
	defer m.PruneHistory(user)
	if err := ValidateSize(columns, rows); err != nil {
		return nil, err
	}
	if directory == "" {
		directory = user.Home
	}
	if !filepath.IsAbs(directory) || strings.ContainsRune(directory, 0) {
		return nil, i18n.New("backend.terminal.workingDirectoryMustBeAbsolute")
	}
	if len(name) > maxTerminalNameBytes || len(command) > 16384 {
		return nil, i18n.New("backend.terminal.terminalNameOrCommandIsTooLong")
	}
	m.lifecycle.RLock()
	defer m.lifecycle.RUnlock()
	account := m.account(user.UID)
	account.mu.Lock()
	defer account.mu.Unlock()
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, i18n.New("backend.terminal.serverIsStopping")
	}
	count := 0
	for _, s := range m.sessions {
		if s.user.UID == user.UID {
			count++
		}
	}
	id := newID()
	if count >= 32 || len(m.sessions)+len(m.starting) >= 128 || !m.reserve(id) {
		m.mu.Unlock()
		return nil, i18n.New("backend.terminal.closeUnusedTerminalsBeforeCreatingAnother")
	}
	m.mu.Unlock()
	defer m.unreserve(id)
	var guardian *keeper.Client
	if m.HistoryInstance != "" {
		var err error
		guardian, err = keeper.Start(user, id, m.HistoryInstance)
		if err != nil {
			return nil, err
		}
	}
	retained := false
	defer func() {
		if guardian != nil && !retained {
			guardian.Stop()
			guardian.Close()
		}
	}()
	engine, err := NewEngine(columns, rows)
	if err != nil {
		return nil, err
	}
	if err = engine.SetBackground(background, foreground); err != nil {
		engine.Close()
		return nil, err
	}
	audioEnv, releaseAudio, err := m.Audio.EnvironmentFor(user, m.HistoryInstance)
	if err != nil {
		engine.Close()
		return nil, err
	}
	var display *desktop.Display
	if guardian != nil {
		display, err = desktop.PreparePersistent(user, guardian)
	} else {
		display, err = desktop.Prepare(user)
	}
	if err != nil {
		releaseAudio()
		engine.Close()
		return nil, err
	}
	created := false
	defer func() {
		if !created {
			display.Close()
			releaseAudio()
		}
	}()
	cmd, releaseShell, err := prepareShell(user, shell, command, prompt)
	if err != nil {
		engine.Close()
		return nil, err
	}
	defer func() {
		if !created {
			releaseShell()
		}
	}()
	cmd.Dir = directory
	cmd.Env = append(cmd.Env, "COLORTERM=truecolor")
	cmd.Env = append(cmd.Env, languageEnvironment(language, installedLocales())...)
	cmd.Env = append(cmd.Env, audioEnv...)
	if display != nil {
		cmd.Env = append(cmd.Env, display.Env...)
	}
	master, slave, err := pty.Open()
	if err != nil {
		engine.Close()
		return nil, err
	}
	failed := func(err error) (*Session, error) { slave.Close(); master.Close(); engine.Close(); return nil, err }
	if err = slave.Chown(int(user.UID), int(user.GID)); err != nil {
		return failed(err)
	}
	if err = slave.Chmod(0600); err != nil {
		return failed(err)
	}
	if err = pty.Setsize(master, &pty.Winsize{Cols: uint16(columns), Rows: uint16(rows)}); err != nil {
		return failed(err)
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.SysProcAttr.Setsid = true
	cmd.SysProcAttr.Setctty = true
	cmd.SysProcAttr.Ctty = 0
	s := &Session{Display: display, manager: m, user: user, info: Info{ID: id, Name: name, Directory: directory}, cmd: cmd, pty: master, engine: engine, views: make(map[string]*Attachment), input: make(chan inputFrame, 16), done: make(chan struct{}), exited: make(chan struct{}), keeper: guardian, readDone: make(chan struct{}), releaseShell: releaseShell, releaseAudio: releaseAudio, shellDirectory: cmd.Args[len(cmd.Args)-1]}
	s.background, s.foreground, s.used = background, foreground, command != ""
	if s.info.Name == "" {
		s.info.Name = "Terminal"
	}
	var job *keeper.Job
	if guardian != nil {
		// Commit an empty interpreter before starting a process that can outlive this call.
		if err = s.retainLocked(); err != nil {
			return failed(err)
		}
		if err = m.Audio.Bind(user, guardian); err != nil {
			return failed(err)
		}
		cwd, openErr := keeper.OpenDirectory(user, directory)
		if openErr != nil {
			return failed(openErr)
		}
		defer cwd.Close()
		if err = guardian.PTY(master); err == nil {
			job, err = guardian.Spawn(1, cmd.Args, cmd.Env, cwd, slave, slave, slave, true)
		}
		if err != nil {
			return failed(err)
		}
		cmd.Process, _ = os.FindProcess(job.PID)
	} else if err = cmd.Start(); err != nil {
		return failed(err)
	}
	slave.Close()
	started := time.Now().UTC()
	s.info.StartedAt, s.info.PID, s.job = &started, cmd.Process.Pid, job
	if guardian != nil {
		if err = s.retainLocked(); err != nil {
			return failed(err)
		}
		master.Close()
		s.pty = nil
	}
	m.publish(s)
	created = true
	retained = true
	if display != nil {
		go s.watchDisplay()
	}
	if m.HistoryInstance != "" {
		go s.watchArchive()
	}
	go s.readOutput()
	go s.writeInput()
	s.checkpointLocked()
	if job != nil {
		go s.waitRetainedExit(job)
	} else {
		go func() {
			defer close(s.exited)
			// Keep the PID allocated until group signaling and reaping can be serialized.
			var status unix.Siginfo
			for unix.Waitid(unix.P_PID, cmd.Process.Pid, &status, unix.WEXITED|unix.WNOWAIT, nil) == unix.EINTR {
			}
			s.mu.Lock()
			_ = cmd.Wait()
			s.recordExitLocked()
			s.mu.Unlock()
			s.releaseProcessResources()
		}()
	}
	return s, nil
}

func (m *Manager) SetBackground(user identity.User, color, foreground string) {
	account := m.account(user.UID)
	account.mu.Lock()
	defer account.mu.Unlock()
	for _, s := range m.owned(user) {
		v := s.metadataSnapshot()
		if v.background == color && v.foreground == foreground {
			continue
		}
		s.mu.Lock()
		if !s.closed && !s.detached && !s.archiveDead && (s.background != color || s.foreground != foreground) {
			if s.keeper != nil {
				data, _ := json.Marshal([2]string{color, foreground})
				if err := s.retainedEventLocked(backgroundRecord, data); err != nil {
					s.broadcastLocked(Event{Type: "error", Message: err.Error(), Text: i18n.Describe(err)})
				}
				s.mu.Unlock()
				continue
			}
			if err := s.engine.SetBackground(color, foreground); err != nil {
				s.broadcastLocked(Event{Type: "error", Message: i18n.New("terminal.backgroundFailed", i18n.Vars{"detail": i18n.Describe(err)}).Error(), Text: &i18n.Message{Key: "terminal.backgroundFailed", Vars: i18n.Vars{"detail": i18n.Describe(err)}}})
			} else {
				s.background = color
				s.foreground = foreground
				s.publishLocked()
				// A separate event preserves any partial application escape sequence.
				s.broadcastLocked(Event{Type: "background", Background: color, Foreground: foreground})
			}
		}
		s.mu.Unlock()
	}
}

func (m *Manager) Get(user identity.User, id string) (*Session, error) {
	s := m.lookup(id)
	if s == nil || s.user.UID != user.UID {
		return nil, i18n.New("backend.terminal.terminalNotFound")
	}
	return s, nil
}
func (m *Manager) List(user identity.User) []Info {
	out := []Info{}
	for _, s := range m.owned(user) {
		out = append(out, s.Info())
	}
	return out
}
func (m *Manager) Close() {
	values := m.stop()
	if values == nil {
		m.closing.Wait()
		return
	}
	for _, s := range values {
		s.close(false)
	}
	m.closing.Wait()
	if m.archiveStopped != nil {
		<-m.archiveStopped
	}
	m.Audio.Close()
}
func (s *Session) Info() Info { return s.metadataSnapshot().info }

// WorkingDirectory reads only the still-owned, unreaped terminal process.
func (s *Session) WorkingDirectory(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.info.Exited {
		return "", i18n.New("terminal.closed")
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	response, err := files.Run(ctx, s.user, files.Request{Operation: "stat", Path: fmt.Sprintf("/proc/%d/cwd", s.info.PID)})
	if err != nil {
		return "", err
	}
	if response.Entry == nil || response.Entry.Link == "" {
		return "", os.ErrPermission
	}
	return response.Entry.Link, nil
}

const maxTerminalNameBytes = 80

func (s *Session) Rename(name string) error {
	if len(name) == 0 || len(name) > maxTerminalNameBytes {
		return i18n.New("backend.terminal.nameLengthRange", i18n.Vars{"min": 1, "max": maxTerminalNameBytes})
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.detached || s.archiveDead {
		return i18n.New("terminal.closed")
	}
	s.info.Name = name
	s.publishLocked()
	s.archiveDirty = true
	if s.keeper != nil {
		return s.retainLocked()
	}
	return nil
}

func (s *Session) Attach(ctx context.Context) (*Attachment, error) {
	return s.AttachViewer(ctx, "")
}

func (s *Session) AttachViewer(ctx context.Context, viewer string) (*Attachment, error) {
	return s.AttachDisplay(ctx, viewer, "")
}

// AttachDisplay negotiates native recovery; unknown formats use JSON.
func (s *Session) AttachDisplay(ctx context.Context, viewer string, rowsMode string) (*Attachment, error) {
	// Do not queue a partial snapshot plus replay as live output. Wait only
	// for bytes already present at HELLO, before taking any recovery permit.
	if s.replayed != nil {
		select {
		case <-s.replayed:
		case <-s.readDone:
			// Failed cleanup may leave the session registered without a reader.
			return nil, i18n.New("backend.terminal.terminalIsClosed")
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-s.done:
			return nil, i18n.New("backend.terminal.terminalIsClosed")
		}
	}
	account := s.manager.account(s.user.UID)
	lane := account.history
	if s.engine.outputBytes.Load() < 16<<10 {
		lane = account.fresh
	}
	release, err := lane.acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.closed || s.detached {
		return nil, i18n.New("backend.terminal.terminalIsClosed")
	}
	// Replace only this viewer; unrelated viewers retain control.
	if viewer != "" {
		for _, old := range s.views {
			if old.viewer == viewer {
				s.detachLocked(old)
			}
		}
	}
	if len(s.views) >= 8 {
		return nil, i18n.New("backend.terminal.tooManyTerminalAttachments")
	}
	a := &Attachment{session: s, ID: newID(), viewer: viewer, Events: make(chan Event, 512), Done: make(chan struct{})}
	event := Event{Type: "snapshot", Display: s.Display.State()}
	if (rowsMode == "1" || rowsMode == "2" || rowsMode == "3") && s.engine.native != nil && s.engine.native.packable() {
		event.HistoryRows = s.engine.native.used
		if rowsMode == "3" && event.HistoryRows >= 256 {
			event.History = &PackedHistory{}
		}
		event.Snapshot, event.PackedRows, err = s.engine.native.pack(event.History)
	} else {
		event.Snapshot, err = s.engine.viewerSnapshot()
	}
	if err != nil {
		return nil, err
	}
	if event.Bytes() > 1<<20 {
		return nil, i18n.New("backend.terminal.terminalDisplayMetadataIsTooLarge")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	size := len(event.Snapshot) + len(event.PackedRows)
	if event.History != nil {
		size += event.History.bytes
	}
	a.releaseSnapshot, err = s.manager.chargeSnapshot(account, int64(size))
	if err != nil {
		return nil, err
	}
	s.views[a.ID] = a
	s.publishLocked()
	if s.controller == "" {
		s.controller = a.ID
	}
	event.Control = s.controller == a.ID
	a.queued = event.Bytes()
	a.Events <- event
	if s.outputEndedLocked() {
		s.sendLocked(a, Event{Type: "exit", Message: i18n.New("terminal.exited").Error(), Text: i18n.Describe(i18n.New("terminal.exited"))})
	}
	return a, nil
}

func (a *Attachment) TakeControl() error {
	s := a.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if a.closed {
		return i18n.New("backend.terminal.attachmentClosed")
	}
	if old := s.views[s.controller]; old != nil && old != a {
		s.sendLocked(old, Event{Type: "control", Message: i18n.New("terminal.controlMoved").Error(), Text: i18n.Describe(i18n.New("terminal.controlMoved"))})
	}
	s.controller = a.ID
	s.sendLocked(a, Event{Type: "control", Control: true})
	return nil
}

// SnapshotWritten drops the byte charge independently of the render ACK.
func (a *Attachment) SnapshotWritten() { a.releaseSnapshot() }
func (a *Attachment) Release(event Event) {
	s := a.session
	s.mu.Lock()
	defer s.mu.Unlock()
	a.queued -= event.Bytes()
	if a.drained != nil {
		if a.queued <= 512<<10 && len(a.Events) <= 256 {
			close(a.drained)
			a.drained = nil
		} else {
			select {
			case a.drained <- struct{}{}:
			default:
			}
		}
	}
	if event.Type == "snapshot" && event.HistoryRows == 0 {
		a.releaseSnapshot()
	}
	if a.queued < 0 {
		a.queued = 0
	}
}
func (a *Attachment) Close() {
	s := a.session
	s.mu.Lock()
	defer s.mu.Unlock()
	a.releaseSnapshot()
	s.detachLocked(a)
}
func (s *Session) detachLocked(a *Attachment) {
	if a.closed {
		return
	}
	a.closed = true
	delete(s.views, a.ID)
	s.publishLocked()
	if s.controller == a.ID {
		s.controller = ""
	}
	close(a.Done)
	close(a.Events)
}
func (a *Attachment) Write(ctx context.Context, data []byte) error {
	s := a.session
	s.mu.Lock()
	if a.closed || s.closed || s.archiveDead || s.info.Exited {
		s.mu.Unlock()
		return i18n.New("backend.terminal.terminalIsNotRunning")
	}
	if s.controller != a.ID {
		s.mu.Unlock()
		return i18n.New("backend.terminal.takeControlBeforeSendingInput")
	}
	consumed := make(chan error, 1)
	err := s.enqueueInputLocked(data, consumed)
	if err == nil && !s.used {
		if s.keeper != nil {
			err = s.retainedEventLocked(usedRecord, nil)
		}
		s.used = true
		s.archiveDirty = true
	}
	s.mu.Unlock()
	if err != nil {
		return err
	}
	select {
	case err := <-consumed:
		return err
	case <-s.done:
		return i18n.New("backend.terminal.terminalClosed")
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(10 * time.Second):
		return i18n.New("backend.terminal.inputAcknowledgementTimedOutDoNotReplayIt")
	}
}
func (s *Session) inputLocked(data []byte) error {
	return s.enqueueInputLocked(data, nil)
}
func (s *Session) enqueueInputLocked(data []byte, consumed chan error) error {
	if len(data) == 0 || len(data) > 65536 {
		return i18n.New("backend.terminal.inputIsTooLarge")
	}
	select {
	case s.input <- inputFrame{append([]byte(nil), data...), consumed}:
		return nil
	default:
		return i18n.New("backend.terminal.terminalInputBufferIsFull")
	}
}
func validSize(cols, rows int) bool { return cols >= 2 && cols <= 500 && rows >= 1 && rows <= 200 }

// ValidateSize lets transports reject malformed geometry before queueing a resize.
func ValidateSize(cols, rows int) error {
	if !validSize(cols, rows) {
		return i18n.New("backend.terminal.invalidTerminalDimensions")
	}
	return nil
}

func (a *Attachment) Resize(cols, rows int) error {
	if err := ValidateSize(cols, rows); err != nil {
		return err
	}
	s := a.session
	s.mu.Lock()
	defer s.mu.Unlock()
	if a.closed || s.closed || s.archiveDead {
		return i18n.New("backend.terminal.attachmentClosed")
	}
	if s.controller != a.ID {
		return i18n.New("backend.terminal.takeControlBeforeResizing")
	}
	if s.keeper != nil {
		data := make([]byte, 4)
		binary.BigEndian.PutUint32(data, uint32(cols)<<16|uint32(rows))
		return s.retainedEventLocked(keeper.Resize, data)
	}
	update, err := s.engine.Apply(nil, cols, rows)
	if err != nil {
		return err
	}
	if err = pty.Setsize(s.pty, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)}); err != nil {
		return err
	}
	s.broadcastLocked(Event{Type: "resize", Columns: cols, Rows: rows})
	s.syncDisplayLocked(update)
	return nil
}

// A native producer can fill the live queue faster than a healthy browser
// can acknowledge one redraw. Give the controller a bounded drain window;
// do not wait under the session lock, on observers or during journal replay.
func (s *Session) outputPauseLocked() func() {
	a := s.views[s.controller]
	if a == nil || a.queued < 768<<10 && len(a.Events) < 384 || a.drained != nil {
		return nil
	}
	a.drained = make(chan struct{}, 1)
	progress := a.drained
	return func() {
		// A busy renderer or high RTT can take several ACK windows to
		// reach low water. Stop waiting on a stall or at the hard deadline.
		idle := time.NewTimer(time.Second)
		defer idle.Stop()
		deadline := time.After(2 * time.Second)
		for {
			select {
			case _, ok := <-progress:
				if !ok {
					return
				}
				idle.Reset(time.Second)
			case <-a.Done:
				return
			case <-s.done:
				return
			case <-idle.C:
				return
			case <-deadline:
				return
			}
		}
	}
}

func (s *Session) sendLocked(a *Attachment, event Event) {
	if a.closed {
		return
	}
	if a.queued+event.Bytes() > 1<<20 {
		s.detachLocked(a)
		return
	}
	select {
	case a.Events <- event:
		a.queued += event.Bytes()
	default:
		s.detachLocked(a)
	}
}
func (s *Session) broadcastLocked(event Event) {
	for _, a := range s.views {
		s.sendLocked(a, event)
	}
}
func (s *Session) syncDisplayLocked(update DisplayUpdate) {
	if update.Synchronized && s.redrawTimer == nil {
		s.redrawTimer = time.AfterFunc(time.Second, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			s.redrawTimer = nil
			if !s.closed && !s.detached && !s.archiveDead {
				if s.keeper != nil {
					_ = s.retainedEventLocked(flushRecord, nil)
					return
				}
				if next, err := s.engine.Flush(); err == nil {
					s.syncDisplayLocked(next)
				}
			}
		})
	} else if !update.Synchronized && s.redrawTimer != nil {
		s.redrawTimer.Stop()
		s.redrawTimer = nil
	}
}
func (s *Session) readOutput() {
	defer close(s.readDone)
	if s.keeper != nil {
		s.readRetained()
		return
	}
	defer func() {
		if s.manager.HistoryInstance != "" {
			s.close(false)
		}
	}()
	buffer := make([]byte, 32<<10)
	for {
		n, err := s.pty.Read(buffer)
		if n > 0 {
			s.mu.Lock()
			if s.closed {
				s.mu.Unlock()
				return
			}
			s.archiveDirty = true
			data := append([]byte(nil), buffer[:n]...)
			update, displayErr := s.engine.Apply(data, 0, 0)
			if displayErr != nil {
				s.broadcastLocked(Event{Type: "error", Message: i18n.New("terminal.displayFailed", i18n.Vars{"detail": i18n.Describe(displayErr)}).Error(), Text: &i18n.Message{Key: "terminal.displayFailed", Vars: i18n.Vars{"detail": i18n.Describe(displayErr)}}})
				s.mu.Unlock()
				s.close(false)
				return
			}
			if len(update.Reply) > 0 {
				if replyErr := s.inputLocked(update.Reply); replyErr != nil {
					s.broadcastLocked(Event{Type: "error", Message: replyErr.Error(), Text: i18n.Describe(replyErr)})
					s.mu.Unlock()
					s.close(false)
					return
				}
			}
			s.broadcastLocked(Event{Type: "data", Data: data, HistorySafe: s.engine.native != nil && !s.engine.native.unsafeHistory})
			s.syncDisplayLocked(update)
			pause := s.outputPauseLocked()
			s.mu.Unlock()
			if pause != nil {
				pause()
			}
		}
		if err != nil {
			s.mu.Lock()
			if !s.closed {
				if update, err := s.engine.Flush(); err == nil {
					s.syncDisplayLocked(update)
				}
				s.endOutputLocked()
				s.broadcastLocked(Event{Type: "exit", Message: i18n.New("terminal.exited").Error(), Text: i18n.Describe(i18n.New("terminal.exited"))})
			}
			s.mu.Unlock()
			return
		}
	}
}
func (s *Session) writeInput() {
	for {
		select {
		case frame := <-s.input:
			var err error
			if s.keeper != nil {
				err = s.keeper.Input(frame.data, 0)
			} else {
				_, err = s.pty.Write(frame.data)
			}
			if frame.consumed != nil {
				frame.consumed <- err
			}
			if err != nil {
				return
			}
		case <-s.done:
			return
		}
	}
}

func (s *Session) Close() error { return s.close(true) }

// Process wait can win the race with the last journal records. Only the
// drained PTY is ready for post-mortem reads, even when the PID is gone.
func (s *Session) outputEndedLocked() bool {
	return s.archiveDead || s.info.Exited && (s.manager == nil || s.manager.HistoryInstance == "" || s.closed)
}

func (s *Session) endOutputLocked() {
	s.archiveDead = true
	s.recordTerminationLocked()
}

func (s *Session) recordExitLocked() {
	s.info.Exited = true
	s.recordTerminationLocked()
}

func (s *Session) recordTerminationLocked() {
	if s.info.TerminatedAt == nil {
		terminated := time.Now().UTC()
		s.info.TerminatedAt = &terminated
	}
	s.publishLocked()
}

func (s *Session) releaseProcessResources() {
	s.releaseOnce.Do(func() {
		s.Display.Close()
		s.releaseAudio()
		s.releaseShell()
	})
}

func (s *Session) close(explicit bool) error {
	account := s.manager.account(s.user.UID)
	account.mu.Lock()
	s.mu.Lock()
	wasClosed := s.closed
	if s.detached {
		s.mu.Unlock()
		account.mu.Unlock()
		return nil
	}
	if !wasClosed && s.keeper != nil {
		s.mu.Unlock()
		s.checkpointLocked()
		// A hangup can wait for a grace period; other terminals must not wait with it.
		account.mu.Unlock()
		s.hangupMu.Lock()
		var err error
		if !s.hungUp {
			err = s.keeper.Hangup()
			s.hungUp = err == nil
		}
		s.hangupMu.Unlock()
		account.mu.Lock()
		s.mu.Lock()
		if err != nil {
			s.mu.Unlock()
			account.mu.Unlock()
			return fmt.Errorf("terminal cleanup: %w", err)
		}
		// A detach or concurrent closer may have finished while unlocked; an
		// explicit closer still records its closure below.
		if s.detached {
			s.mu.Unlock()
			account.mu.Unlock()
			return nil
		}
		wasClosed = s.closed
	}
	s.closed = true
	s.recordTerminationLocked()
	record := s.archiveRecordLocked()
	s.mu.Unlock()
	if !wasClosed {
		s.checkpointLocked()
	}
	if explicit && s.manager.HistoryInstance != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, err := files.Run(ctx, s.user, files.Request{Operation: "terminal-close", Instance: s.manager.HistoryInstance, Path: s.info.ID, Terminal: &record})
		cancel()
		if err != nil {
			log.Printf("terminal archive close %s: %v", s.info.ID, err)
		}
	}
	s.manager.mu.Lock()
	if s.manager.sessions[s.info.ID] == s {
		delete(s.manager.sessions, s.info.ID)
	}
	s.manager.mu.Unlock()
	account.mu.Unlock()
	if !wasClosed {
		s.destroy()
	}
	return nil
}
func (s *Session) destroy() {
	defer s.manager.closing.Done()
	defer s.manager.PruneHistory(s.user)
	s.mu.Lock()
	s.stopRotationRetryLocked()
	if s.redrawTimer != nil {
		s.redrawTimer.Stop()
	}
	for _, a := range s.views {
		s.sendLocked(a, Event{Type: "closed", Message: i18n.New("terminal.closed").Error(), Text: i18n.Describe(i18n.New("terminal.closed"))})
		s.detachLocked(a)
	}
	close(s.done)
	if s.keeper == nil && !s.info.Exited {
		_ = syscall.Kill(-s.cmd.Process.Pid, syscall.SIGHUP)
	}
	if s.pty != nil {
		_ = s.pty.Close()
	}
	s.engine.Close()
	s.mu.Unlock()
	s.Display.Close()
	if s.keeper != nil {
		s.keeper.Close()
		<-s.exited
		s.releaseProcessResources()
		return
	}
	select {
	case <-s.exited:
	case <-time.After(time.Second):
		s.mu.Lock()
		if !s.info.Exited {
			_ = syscall.Kill(-s.cmd.Process.Pid, syscall.SIGKILL)
			_ = s.cmd.Process.Kill()
		}
		s.mu.Unlock()
		<-s.exited
	}
}

func (s *Session) String() string { return fmt.Sprintf("terminal %s", s.info.ID) }

func (s *Session) watchDisplay() {
	for {
		select {
		case <-s.done:
			return
		case <-s.exited:
			return
		case version := <-s.Display.ClipboardUpdates:
			s.mu.Lock()
			if controller := s.views[s.controller]; !s.closed && controller != nil {
				s.sendLocked(controller, Event{Type: "clipboard", Clipboard: version})
			}
			s.mu.Unlock()
		case <-s.Display.Changes:
			s.mu.Lock()
			if !s.closed && len(s.views) != 0 {
				s.broadcastLocked(Event{Type: "display", Display: s.Display.State()})
			}
			s.mu.Unlock()
		}
	}
}
