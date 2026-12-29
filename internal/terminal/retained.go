package terminal

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"golang.org/x/sys/unix"
	"io"
	"log"
	"strings"
	"sync"
	"time"
	"tuxee/internal/desktop"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
	"tuxee/internal/keeper"
)

const backgroundRecord = 4
const usedRecord = 5
const sampleRecord = 6
const flushRecord = 7

type retainedState struct {
	Native         bool            `json:"native,omitempty"`
	Version        int             `json:"version"`
	Info           Info            `json:"info"`
	Background     string          `json:"background"`
	Foreground     string          `json:"foreground"`
	Used           bool            `json:"used"`
	Engine         json.RawMessage `json:"engine,omitempty"`
	ShellDirectory string          `json:"shellDirectory,omitempty"`
}

// Keep the guardian v1 envelope. For native state write cell triples directly
// after the escaped session metadata instead of re-scanning and copying them.
func (state retainedState) write(w io.Writer, engine *Engine) error {
	state.Engine = nil
	header, err := json.Marshal(state)
	if err != nil {
		return err
	}
	header = append(header[:len(header)-1], `,"engine":`...)
	if engine.native == nil {
		if _, err = w.Write(header); err != nil {
			return err
		}
		if err = engine.writeInterpreter(w, "checkpoint"); err != nil {
			return err
		}
		_, err = io.WriteString(w, "}")
		return err
	}
	tail, err := engine.native.appendSnapshot(w, header, true)
	if err != nil {
		return err
	}
	_, err = w.Write(append(tail, '}'))
	return err
}

// Current envelopes end with engine. Borrow that slice until Engine.Restore
// validates it, avoiding a second scan and copy of every historical cell.
// Only accept the exact canonical header; older field orders use encoding/json.
func decodeRetained(data []byte) (retainedState, error) {
	const marker = `,"engine":`
	var state retainedState
	if i := bytes.Index(data[:min(len(data), 16384)], []byte(marker)); i > 0 && bytes.HasSuffix(data, []byte(`}}`)) && i+len(marker) < len(data)-1 {
		header := append(bytes.Clone(data[:i]), '}')
		if json.Unmarshal(header, &state) == nil && state.Engine == nil {
			canonical, err := json.Marshal(state)
			if err == nil && bytes.Equal(header, canonical) {
				state.Engine = data[i+len(marker) : len(data)-1]
				return state, nil
			}
		}
	}
	state = retainedState{}
	err := json.Unmarshal(data, &state)
	return state, err
}

// The guardian swaps the sealed snapshot and journal cursor in one operation.
func (s *Session) retainLocked() error {
	state := retainedState{Native: s.engine.native != nil, Version: 1, Info: s.info, Background: s.background, Foreground: s.foreground, Used: s.used, ShellDirectory: s.shellDirectory}
	err := s.keeper.CommitWith(s.offset, func(w io.Writer) error { return state.write(w, s.engine) })
	if err == nil {
		s.stopRotationRetryLocked()
		s.committed = s.offset
		s.committedName = s.info.Name
		s.uncommittedReply = false
	}
	return err
}

func (s *Session) stopRotationRetryLocked() {
	if s.rotationRetry != nil {
		s.rotationRetry.Stop()
		s.rotationRetry = nil
	}
}

// A failed rotation is not a failed PTY read. The previous base and journal
// are still authoritative. Retry the latest state even if output stops or
// the guardian backpressures at the ring limit. Never replay accepted input.
func (s *Session) rotateLocked(delay time.Duration) {
	if err := s.retainLocked(); err != nil {
		if delay == time.Second {
			log.Printf("terminal checkpoint %s: %v", s.info.ID, err)
		}
		var retry *time.Timer
		retry = time.AfterFunc(delay, func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.rotationRetry != retry || s.closed || s.detached || s.archiveDead {
				return
			}
			s.rotationRetry = nil
			s.rotateLocked(min(30*time.Second, 2*delay))
		})
		s.rotationRetry = retry
	}
}

func (s *Session) applyRetainedLocked(record keeper.Record) error {
	var update DisplayUpdate
	var err error
	switch record.Kind {
	case keeper.Output:
		update, err = s.engine.Apply(record.Data, 0, 0)
		if err == nil && len(update.Reply) > 0 {
			s.uncommittedReply = true
			err = s.keeper.Input(update.Reply, record.Offset)
			// The guardian checks PTY EOF before reply deduplication. If
			// the consumer is gone, still drain its output through End.
			if err == unix.EPIPE {
				err = nil
			}
		}
		if err == nil {
			s.broadcastLocked(Event{Type: "data", Data: record.Data, HistorySafe: s.engine.native != nil && !s.engine.native.unsafeHistory})
		}
	case keeper.Resize:
		if len(record.Data) != 4 {
			return fmt.Errorf("invalid retained resize")
		}
		size := binary.BigEndian.Uint32(record.Data)
		cols, rows := int(size>>16), int(size&65535)
		if !validSize(cols, rows) {
			return fmt.Errorf("invalid retained dimensions")
		}
		update, err = s.engine.Apply(nil, cols, rows)
		if err == nil {
			s.broadcastLocked(Event{Type: "resize", Columns: cols, Rows: rows})
		}
	case backgroundRecord:
		var colors [2]string
		if err = json.Unmarshal(record.Data, &colors); err == nil {
			err = s.engine.SetBackground(colors[0], colors[1])
		}
		if err == nil {
			s.background, s.foreground = colors[0], colors[1]
			s.publishLocked()
			s.broadcastLocked(Event{Type: "background", Background: colors[0], Foreground: colors[1]})
		}
	case usedRecord:
		s.used = true
	case sampleRecord:
		_, err = s.engine.call("sampleArchive")
	case flushRecord:
		update, err = s.engine.Flush()
	case keeper.End:
		update, err = s.engine.Flush()
		s.endOutputLocked()
		s.broadcastLocked(Event{Type: "exit", Message: i18n.New("terminal.exited").Error(), Text: i18n.Describe(i18n.New("terminal.exited"))})
	default:
		return fmt.Errorf("unknown retained terminal record %d", record.Kind)
	}
	if err != nil {
		return err
	}
	if s.replayed != nil && s.offset < s.keeper.Tail && record.Offset >= s.keeper.Tail {
		close(s.replayed)
	}
	s.offset = record.Offset
	s.archiveDirty = true
	s.syncDisplayLocked(update)
	if s.offset-s.committed >= 1<<20 && s.rotationRetry == nil && !s.archiveDead {
		s.rotateLocked(time.Second)
	}
	if record.Kind == keeper.End {
		return io.EOF
	}
	return nil
}

func (s *Session) retainedEventLocked(kind uint32, data []byte) error {
	if s.archiveDead {
		return io.EOF
	}
	target, err := s.keeper.Event(kind, data)
	if err != nil {
		return err
	}
	for s.offset < target {
		record, err := s.keeper.Read(s.offset)
		if err != nil {
			return err
		}
		if record.Kind == 0 {
			return fmt.Errorf("missing retained event")
		}
		if err = s.applyRetainedLocked(record); err != nil {
			return err
		}
	}
	return nil
}

func (s *Session) readRetained() {
	for {
		wake := s.keeper.Changed()
		s.mu.Lock()
		if s.closed || s.detached {
			s.mu.Unlock()
			return
		}
		// A synchronous event may already have consumed End.
		if s.archiveDead {
			s.mu.Unlock()
			s.close(false)
			return
		}
		record, err := s.keeper.Read(s.offset)
		if err == nil && record.Kind != 0 {
			err = s.applyRetainedLocked(record)
		}
		if err != nil && err != io.EOF {
			log.Printf("retained terminal %s: %v", s.info.ID, err)
			s.broadcastLocked(Event{Type: "error", Message: err.Error(), Text: i18n.Describe(err)})
		}
		var pause func()
		if err == nil && record.Kind == keeper.Output {
			pause = s.outputPauseLocked()
		}
		s.mu.Unlock()
		if pause != nil {
			pause()
		}
		if err != nil {
			s.close(false)
			return
		}
		if record.Kind == 0 {
			select {
			case <-wake:
			case <-s.done:
				return
			}
		}
	}
}

// Discovery uses the existing metadata directories before archive reconciliation.
func (m *Manager) adoptLocked(user identity.User) {
	if m.closed || m.HistoryInstance == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	response, err := files.Run(ctx, user, files.Request{Operation: "terminal-keepers", Instance: m.HistoryInstance, ManagedIDs: m.managedTerminals(user)})
	if err != nil {
		log.Printf("terminal keeper discovery uid %d: %v", user.UID, err)
		return
	}
	for _, record := range response.Terminals {
		m.mu.Lock()
		reserved := record.State != "closed" && m.reserve(record.ID)
		m.mu.Unlock()
		if !reserved {
			continue
		}
		client, err := keeper.Connect(user, record.ID, m.HistoryInstance)
		if err != nil {
			m.unreserve(record.ID)
			log.Printf("terminal keeper attach %s: %v", record.ID, err)
			continue
		}
		if err = m.adoptSessionLocked(user, record, client); err != nil {
			m.unreserve(record.ID)
			client.Close()
			log.Printf("terminal keeper recovery %s: %v", record.ID, err)
		}
	}
}

func (m *Manager) adoptSessionLocked(user identity.User, record files.TerminalRecord, client *keeper.Client) error {
	job, _, jobErr := client.Job(1)
	if jobErr == unix.ENOENT {
		if display, err := desktop.Restore(user, client); err == nil {
			display.Close()
		}
		client.Stop()
		return fmt.Errorf("terminal creation did not reach process start")
	}
	if jobErr != nil {
		return jobErr
	}
	data, err := client.Load(0, MaxSnapshotBytes+16384)
	if err != nil {
		return fmt.Errorf("checkpoint: %w", err)
	}
	state, err := decodeRetained(data)
	if err != nil {
		return err
	}
	if state.Version != 1 || state.Info.ID != record.ID {
		return fmt.Errorf("unsupported retained session checkpoint")
	}
	engine, err := NewEngine(80, 24)
	if err != nil {
		return err
	}
	if err = engine.restore(state.Engine, !state.Native); err != nil {
		engine.Close()
		return err
	}
	display, err := desktop.Restore(user, client)
	if err != nil {
		engine.Close()
		return fmt.Errorf("display: %w", err)
	}
	_, releaseAudio, err := m.Audio.EnvironmentFor(user, m.HistoryInstance)
	if err != nil {
		display.Detach()
		engine.Close()
		return fmt.Errorf("audio: %w", err)
	}
	s := &Session{manager: m, user: user, info: state.Info, engine: engine, keeper: client, job: job, offset: client.Head, committed: client.Head, background: state.Background, foreground: state.Foreground, used: state.Used, views: map[string]*Attachment{}, input: make(chan inputFrame, 16), done: make(chan struct{}), exited: make(chan struct{}), readDone: make(chan struct{}), releaseShell: func() {}, releaseAudio: func() {}}
	if client.Head < client.Tail {
		s.replayed = make(chan struct{})
	}
	if s.info.PID == job.PID {
		s.committedName = s.info.Name
	}
	s.info.PID = job.PID
	s.Display = display
	s.releaseAudio = releaseAudio
	shellDirectory := state.ShellDirectory
	s.shellDirectory = shellDirectory
	s.releaseShell = func() {
		if strings.HasPrefix(shellDirectory, "/tmp/tuxee-shell-") && !strings.Contains(shellDirectory[5:], "/") {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if _, err := files.Run(ctx, user, files.Request{Operation: "delete", Path: shellDirectory}); err != nil {
				log.Printf("terminal prompt cleanup %s: %v", record.ID, err)
			}
		}
	}
	// Rename commits synchronously; the periodic archive may predate it.
	if s.info.Name == "" || len(s.info.Name) > maxTerminalNameBytes {
		s.info.Name = record.Name
	}
	s.archiveDirty = s.info.Name != record.Name
	s.info.Attached = 0
	m.publish(s)
	go s.readOutput()
	go s.writeInput()
	go s.watchArchive()
	if display != nil {
		go s.watchDisplay()
	}
	go s.waitRetainedExit(job)
	return nil
}

func (s *Session) waitRetainedExit(job *keeper.Job) {
	defer close(s.exited)
	confirmed, _ := job.Wait()
	if !confirmed {
		return
	}
	s.mu.Lock()
	detached := s.detached
	if !detached {
		s.recordExitLocked()
	}
	s.mu.Unlock()
	if !detached {
		s.releaseProcessResources()
	}
}

// Detach is used for a server restart. Explicit session Close remains destructive.
func (m *Manager) Detach() {
	values := m.stop()
	if values == nil {
		return
	}
	// Archive publication is serialized per account. Bound concurrent
	// checkpoint memory and worker processes, without queuing unrelated UIDs
	// behind a single account's entire archive flush.
	groups := make(map[uint32][]*Session)
	for _, s := range values {
		groups[s.user.UID] = append(groups[s.user.UID], s)
	}
	var workers sync.WaitGroup
	slots := make(chan struct{}, 4)
	for _, sessions := range groups {
		slots <- struct{}{}
		workers.Go(func() {
			defer func() { <-slots }()
			for _, s := range sessions {
				m.detachSession(s)
			}
		})
	}
	workers.Wait()
	m.closing.Wait()
	if m.archiveStopped != nil {
		<-m.archiveStopped
	}
	m.Audio.Detach()
}

// A sealed v1 base plus its ordered journal is already an atomic recovery
// point, including for previous binaries. Keep a short native delta instead
// of expanding scrollback into another multi-megabyte sealed cell array.
// Leave at least 3.5 MiB of the 4 MiB ring for output while disconnected
// (apart from data not yet consumed). Renames are not journal records.
// Older readers stop replay on a reply to an already-ended PTY.
func (s *Session) retainDetachLocked() error {
	n := s.engine.native
	if n != nil && n.used*n.cols >= 32<<10 && s.offset-s.committed <= 512<<10 &&
		!s.uncommittedReply && s.info.Name == s.committedName && !s.info.Exited && !s.archiveDead {
		return nil
	}
	return s.retainLocked()
}

func (m *Manager) detachSession(s *Session) {
	if s.keeper == nil {
		s.close(false)
		return
	}
	account := m.account(s.user.UID)
	account.mu.Lock()
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		account.mu.Unlock()
		return
	}
	if err := s.retainDetachLocked(); err != nil {
		log.Printf("terminal detach checkpoint %s: %v", s.info.ID, err)
	}
	s.detached = true
	s.stopRotationRetryLocked()
	if s.redrawTimer != nil {
		s.redrawTimer.Stop()
	}
	for _, a := range s.views {
		s.detachLocked(a)
	}
	close(s.done)
	s.mu.Unlock()
	// Container shutdown also loses the guardian's in-memory checkpoint.
	s.checkpointLocked()
	account.mu.Unlock()
	s.Display.Detach()
	s.keeper.Close()
	<-s.readDone
	<-s.exited
	s.engine.Close()
	m.closing.Done()
}
