package terminal

import (
	"context"
	"sync"
	"sync/atomic"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
)

// Archive operations order only one account's records. Never hold the registry
// mutex while waiting for an engine, a credential-dropped worker or a guardian.
type account struct {
	mu             sync.Mutex
	periodic       sync.Mutex // one background archive worker per UID
	fresh, history captureLane
	bytes          [2]atomic.Int64
}

func (m *Manager) account(uid uint32) *account {
	if a, ok := m.accounts.Load(uid); ok {
		return a.(*account)
	}
	a, _ := m.accounts.LoadOrStore(uid, &account{fresh: newLane(), history: newLane()})
	return a.(*account)
}

func (m *Manager) owned(user identity.User) []*Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	var result []*Session
	for _, s := range m.sessions {
		if s.user.UID == user.UID {
			result = append(result, s)
		}
	}
	return result
}

func (m *Manager) lookup(id string) *Session {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sessions[id]
}

// Reserve IDs across concurrent startup/adoption, including a duplicate ID
// encountered in a different account's on-disk records.
func (m *Manager) reserve(id string) bool {
	if m.sessions[id] != nil || m.starting[id] {
		return false
	}
	m.starting[id] = true
	return true
}

func (m *Manager) unreserve(id string) {
	m.mu.Lock()
	delete(m.starting, id)
	m.mu.Unlock()
}

func (m *Manager) publish(s *Session) {
	s.publishLocked()
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.starting, s.info.ID)
	m.sessions[s.info.ID] = s
	m.closing.Add(1)
}

// Immutable read model for inventory, pruning and unchanged settings saves.
// Readers never contend with PTY parsing or full scrollback capture.
type sessionMetadata struct {
	info                   Info
	closed                 bool
	background, foreground string
}

func (s *Session) publishLocked() {
	info := s.info
	info.Attached = len(s.views)
	info.Exited = s.outputEndedLocked()
	s.metadata.Store(&sessionMetadata{info, s.closed, s.background, s.foreground})
}

func (s *Session) metadataSnapshot() *sessionMetadata {
	if v := s.metadata.Load(); v != nil {
		return v
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.publishLocked()
	return s.metadata.Load()
}

func (s *Session) running() bool {
	v := s.metadataSnapshot()
	return !v.closed && !v.info.Exited && v.info.TerminatedAt == nil
}

// Bound concurrent interpreter work per UID, not network or render latency.
// Small new shells have their own capacity even in a full desktop reconnect.
type captureLane struct{ active, pending chan struct{} }

func newLane() captureLane {
	const captures, waiters = 4, 32
	return captureLane{make(chan struct{}, captures), make(chan struct{}, captures+waiters)}
}

func (l captureLane) acquire(ctx context.Context) (func(), error) {
	select {
	case l.pending <- struct{}{}:
	default:
		return nil, i18n.New("backend.terminal.terminalRecoveryQueueIsFull")
	}
	select {
	case l.active <- struct{}{}:
		return func() { <-l.active; <-l.pending }, nil
	case <-ctx.Done():
		<-l.pending
		return nil, ctx.Err()
	}
}

// Charge serialized bytes and pinned history until the last recovery write
// or disconnect. A stalled large transfer cannot consume the small-snapshot reserve.
func (m *Manager) chargeSnapshot(a *account, n int64) (func(), error) {
	lane, perUser, total := 0, int64(128<<20), int64(512<<20)
	if n <= 256<<10 {
		lane, perUser, total = 1, 8<<20, 32<<20
	}
	user, server := &a.bytes[lane], &m.snapshotBytes[lane]
	if user.Add(n) <= perUser {
		if server.Add(n) <= total {
			return sync.OnceFunc(func() { server.Add(-n); user.Add(-n) }), nil
		}
		server.Add(-n)
	}
	user.Add(-n)
	return nil, i18n.New("backend.terminal.terminalRecoveryQueueIsFull")
}

// Drain in-progress creations and adoptions before taking the shutdown inventory.
func (m *Manager) stop() []*Session {
	m.lifecycle.Lock()
	defer m.lifecycle.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.closed {
		return nil
	}
	m.closed = true
	if m.archiveStop != nil {
		close(m.archiveStop)
	}
	values := make([]*Session, 0, len(m.sessions))
	for _, s := range m.sessions {
		values = append(values, s)
	}
	return values
}
