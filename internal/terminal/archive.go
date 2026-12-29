package terminal

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"strings"
	"time"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
	"tuxee/internal/keeper"
)

func (s *Session) replayingLocked() bool {
	return s.replayed != nil && !s.archiveDead && s.offset < s.keeper.Tail
}

func (s *Session) archiveRecordLocked() files.TerminalRecord {
	state := "live"
	if s.info.Exited || s.archiveDead || s.closed {
		state = "dead"
	}
	used := s.used
	return files.TerminalRecord{ID: s.info.ID, Name: s.info.Name, Directory: s.info.Directory, State: state, Used: &used, StartedAt: s.info.StartedAt, TerminatedAt: s.info.TerminatedAt}
}

// Foreground callers hold account.mu; archiveMu orders periodic publication.
// Never hold the output lock during filesystem I/O.
func (s *Session) checkpointLocked() {
	if s.manager.HistoryInstance == "" || s.archiveSaved {
		return
	}
	s.archiveMu.Lock()
	defer s.archiveMu.Unlock()
	s.mu.Lock()
	// Never overwrite a durable transcript with an earlier replay prefix.
	if s.replayingLocked() {
		s.mu.Unlock()
		return
	}
	final := s.archiveDead
	record, data, err := s.captureArchiveLocked()
	s.mu.Unlock()
	if s.saveArchive(record, data, err) && final {
		s.archiveSaved = true
	}
}

// Native captures already contain the final UTF-8 bytes. Only the reference
// interpreter supplies its archive as an encoded JSON object.
type archiveCapture struct {
	text       string
	capturedAt *time.Time
}

func (s *Session) captureArchiveLocked() (files.TerminalRecord, archiveCapture, error) {
	record := s.archiveRecordLocked()
	if s.engine.native != nil && s.engine.failed == nil {
		text := s.engine.native.archiveText()
		now := time.Now().UTC().Truncate(time.Millisecond)
		return record, archiveCapture{text, &now}, nil
	}
	data, err := s.engine.call("archive")
	return record, archiveCapture{text: data}, err
}

func (s *Session) saveArchive(record files.TerminalRecord, data archiveCapture, err error) bool {
	if len(data.text) > files.MaxTerminalArchiveBytes {
		err = fmt.Errorf("terminal archive exceeds %d bytes", files.MaxTerminalArchiveBytes)
	}
	if err != nil {
		data = archiveCapture{}
		log.Printf("terminal archive capture %s: %v", s.info.ID, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	request := files.Request{Operation: "terminal-record", Instance: s.manager.HistoryInstance, Path: s.info.ID, Terminal: &record}
	if data.capturedAt != nil {
		request.ArchiveTime = data.capturedAt
		request.Size = int64(len(data.text))
		var worker *files.Process
		worker, err = files.Start(ctx, s.user, request, strings.NewReader(data.text))
		if err == nil {
			err = worker.Wait()
		}
	} else {
		request.Archive = json.RawMessage(data.text)
		_, err = files.Run(ctx, s.user, request)
	}
	if err != nil {
		log.Printf("terminal archive save %s: %v", s.info.ID, err)
	}
	return err == nil && (data.capturedAt != nil || data.text != "")
}

// Do not take account.mu here: a slow periodic worker must not block creation.
// Order publication with this session's foreground checkpoints; always recheck
// the lifecycle after admission so a queued save cannot recreate a deleted ID.
func (s *Session) checkpoint() {
	if s.manager.HistoryInstance == "" {
		return
	}
	account := s.manager.account(s.user.UID)
	account.periodic.Lock()
	defer account.periodic.Unlock()
	s.archiveMu.Lock()
	defer s.archiveMu.Unlock()
	s.mu.Lock()
	if s.closed || s.detached || s.archiveDead || s.replayingLocked() {
		s.mu.Unlock()
		return
	}
	record, data, err := s.captureArchiveLocked()
	s.mu.Unlock()
	if !s.saveArchive(record, data, err) {
		// The timer cleared dirty before capture. A transient storage error
		// must not strand the last output of an otherwise quiet shell.
		s.mu.Lock()
		if !s.closed && !s.detached && !s.archiveDead {
			s.archiveDirty = true
		}
		s.mu.Unlock()
	}
}

func (s *Session) watchArchive() {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	ticks := 0
	for {
		select {
		case <-s.done:
			return
		case <-ticker.C:
			s.mu.Lock()
			ticks++
			if s.closed || s.detached || s.archiveDead || s.replayingLocked() {
				s.mu.Unlock()
				continue
			}
			// Sample both alternate and normal fullscreen visits. Don't append a
			// no-op to the journal or synchronously drain a replay backlog.
			if s.engine.native == nil || s.engine.native.fullscreen() {
				if s.keeper == nil {
					_, _ = s.engine.call("sampleArchive")
				} else if s.archiveDirty {
					_ = s.retainedEventLocked(sampleRecord, nil)
				}
			}
			dirty := s.archiveDirty
			if ticks%5 == 0 {
				s.archiveDirty = false
			}
			s.mu.Unlock()
			if ticks%5 == 0 && dirty {
				s.checkpoint()
			}
		}
	}
}

func (m *Manager) ArchiveInventory(ctx context.Context, user identity.User) ([]Info, error) {
	if m.HistoryInstance == "" {
		return m.List(user), nil
	}
	account := m.account(user.UID)
	account.mu.Lock()
	defer account.mu.Unlock()
	response, err := files.Run(ctx, user, files.Request{Operation: "terminal-list", Instance: m.HistoryInstance, ManagedIDs: m.managedTerminals(user)})
	if err != nil {
		return nil, err
	}
	result := []Info{}
	seen := map[string]bool{}
	for _, s := range m.owned(user) {
		info := s.Info()
		result = append(result, info)
		seen[info.ID] = true
	}
	for _, record := range response.Terminals {
		if !seen[record.ID] {
			result = append(result, archivedInfo(record))
		}
	}
	return result, nil
}

func archivedInfo(record files.TerminalRecord) Info {
	return Info{ID: record.ID, Name: record.Name, Directory: record.Directory, Exited: record.State != "live", ClosedAt: record.ClosedAt, StartedAt: record.StartedAt, TerminatedAt: record.TerminatedAt, FoundDeadAt: record.FoundDeadAt, ExpiresAt: record.ExpiresAt}
}

func (m *Manager) Archive(ctx context.Context, user identity.User, id string) (json.RawMessage, error) {
	account := m.account(user.UID)
	account.mu.Lock()
	defer account.mu.Unlock()
	if s := m.lookup(id); s != nil && s.user.UID == user.UID {
		s.checkpointLocked()
	}
	response, err := files.Run(ctx, user, files.Request{Operation: "terminal-archive", Instance: m.HistoryInstance, Path: id})
	return response.Archive, err
}

func (m *Manager) CloseArchive(ctx context.Context, user identity.User, id string) error {
	account := m.account(user.UID)
	account.mu.Lock()
	// Discovery can have adopted this ID since the caller's lookup.
	if s := m.lookup(id); s != nil && s.user.UID == user.UID {
		account.mu.Unlock()
		return s.Close()
	}
	defer account.mu.Unlock()
	if owner, err := keeper.Connect(user, id, m.HistoryInstance); err == nil {
		defer owner.Close()
		if err = owner.Hangup(); err != nil {
			return err
		}
	}
	_, err := files.Run(ctx, user, files.Request{Operation: "terminal-close", Instance: m.HistoryInstance, Path: id})
	return err
}

func (m *Manager) DeleteArchive(ctx context.Context, user identity.User, id string) error {
	account := m.account(user.UID)
	account.mu.Lock()
	defer account.mu.Unlock()
	if s := m.lookup(id); s != nil && s.user.UID == user.UID {
		return i18n.New("backend.terminal.archiveMustBeClosed")
	}
	_, err := files.Run(ctx, user, files.Request{Operation: "terminal-delete", Instance: m.HistoryInstance, Path: id})
	return err
}
