package terminal

import (
	"context"
	"log"
	"time"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
)

// InputDraft shares the archive lock so saves cannot race closure or deletion.
func (m *Manager) InputDraft(ctx context.Context, user identity.User, id string, draft *files.TerminalDraft) (*files.TerminalDraft, error) {
	account := m.account(user.UID)
	account.mu.Lock()
	defer account.mu.Unlock()
	if session := m.lookup(id); session != nil {
		if session.user.UID != user.UID {
			return nil, i18n.New("backend.terminal.terminalNotFound")
		}
		session.archiveMu.Lock()
		defer session.archiveMu.Unlock()
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	response, err := files.Run(ctx, user, files.Request{Operation: "terminal-draft", Instance: m.HistoryInstance, Path: id, Draft: draft})
	return response.Draft, err
}

// RecoverHistory attaches retained guardians before reconciling user folders.
func (m *Manager) RecoverHistory(user identity.User) {
	m.reconcileHistory(user, true)
}

// PruneHistory reconciles archives without contacting unrelated guardians.
func (m *Manager) PruneHistory(user identity.User) {
	m.reconcileHistory(user, false)
}

func (m *Manager) reconcileHistory(user identity.User, adopt bool) {
	if m.HistoryInstance == "" {
		return
	}
	if adopt {
		m.lifecycle.RLock()
		defer m.lifecycle.RUnlock()
	}
	account := m.account(user.UID)
	account.mu.Lock()
	defer account.mu.Unlock()
	if adopt {
		m.adoptLocked(user)
	}
	live := []string{}
	for _, s := range m.owned(user) {
		if s.keeper == nil && s.running() {
			live = append(live, s.info.ID)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := files.Run(ctx, user, files.Request{Operation: "terminal-prune", Instance: m.HistoryInstance, Paths: live, ManagedIDs: m.managedTerminals(user)}); err != nil {
		log.Printf("terminal history cleanup for uid %d: %v", user.UID, err)
	}
}

// With account.mu held, registered guardians already have a private folder
// and own its lifecycle. Only unregistered records need disk reconciliation.
func (m *Manager) managedTerminals(user identity.User) []string {
	var ids []string
	for _, s := range m.owned(user) {
		if s.keeper != nil {
			ids = append(ids, s.info.ID)
		}
	}
	return ids
}

// InputHistory appends one drawer submission; empty text only reads the history.
func (s *Session) InputHistory(ctx context.Context, text string) ([]string, error) {
	if len(text) > files.InputHistoryEntryBytes {
		return nil, i18n.New("backend.terminal.inputIsTooLarge")
	}
	// Serialize append and cleanup without holding the PTY/output lock during disk I/O.
	account := s.manager.account(s.user.UID)
	account.mu.Lock()
	defer account.mu.Unlock()
	s.archiveMu.Lock()
	defer s.archiveMu.Unlock()
	alive := s.running()
	if !alive {
		if text == "" {
			return []string{}, nil
		}
		return nil, i18n.New("terminal.closed")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	response, err := files.Run(ctx, s.user, files.Request{Operation: "terminal-history", Instance: s.manager.HistoryInstance, Path: s.info.ID, Content: text})
	if response.History == nil {
		response.History = []string{}
	}
	return response.History, err
}
