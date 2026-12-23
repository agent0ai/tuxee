package terminal

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"time"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
	"tuxee/internal/keeper"
)

func (s *Session) archiveRecordLocked() files.TerminalRecord {
	state := "live"
	if s.info.Exited || s.archiveDead || s.closed {
		state = "dead"
	}
	used := s.used
	return files.TerminalRecord{ID: s.info.ID, Name: s.info.Name, Directory: s.info.Directory, State: state, Used: &used, StartedAt: s.info.StartedAt, TerminatedAt: s.info.TerminatedAt}
}

// The account lock orders checkpoints, input history and explicit closure.
// Never hold the output lock during filesystem I/O.
func (s *Session) checkpointLocked() {
	if s.manager.HistoryInstance == "" {
		return
	}
	s.mu.Lock()
	record, data, err := s.captureArchiveLocked()
	s.mu.Unlock()
	s.saveArchive(record, data, err)
}

func (s *Session) captureArchiveLocked() (files.TerminalRecord, string, error) {
	s.archiveVersion.Add(1)
	record := s.archiveRecordLocked()
	data, err := s.engine.call("archive")
	return record, data, err
}

func (s *Session) saveArchive(record files.TerminalRecord, data string, err error) {
	if len(data) > files.MaxTerminalArchiveBytes {
		err = fmt.Errorf("terminal archive exceeds %d bytes", files.MaxTerminalArchiveBytes)
	}
	if err != nil {
		data = ""
		log.Printf("terminal archive capture %s: %v", s.info.ID, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err = files.Run(ctx, s.user, files.Request{Operation: "terminal-record", Instance: s.manager.HistoryInstance, Path: s.info.ID, Terminal: &record, Archive: json.RawMessage(data)})
	if err != nil {
		log.Printf("terminal archive save %s: %v", s.info.ID, err)
	}
}

// A periodic checkpoint must not queue account operations behind a busy
// interpreter. A newer capture (including final close/detach) wins publication.
func (s *Session) checkpoint() {
	if s.manager.HistoryInstance == "" {
		return
	}
	s.mu.Lock()
	if s.closed || s.detached {
		s.mu.Unlock()
		return
	}
	record, data, err := s.captureArchiveLocked()
	version := s.archiveVersion.Load()
	s.mu.Unlock()
	account := s.manager.account(s.user.UID)
	account.mu.Lock()
	defer account.mu.Unlock()
	if s.archiveVersion.Load() == version {
		s.saveArchive(record, data, err)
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
			if !s.closed && !s.archiveDead {
				if s.keeper != nil {
					if s.archiveDirty {
						_ = s.retainedEventLocked(sampleRecord, nil)
					}
				} else {
					_, _ = s.engine.call("sampleArchive")
				}
			}
			dirty := s.archiveDirty
			ticks++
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
	response, err := files.Run(ctx, user, files.Request{Operation: "terminal-list", Instance: m.HistoryInstance})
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
