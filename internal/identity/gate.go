package identity

import (
	"context"
	"strings"
	"sync"
	"time"
	"tuxee/internal/i18n"
)

const loginAttemptWindow = time.Minute

type attempts struct {
	count int
	until time.Time
}
type Gate struct {
	Service string
	mu      sync.Mutex
	peers   map[string]attempts
	slots   chan struct{}
}

func NewGate(service string) *Gate {
	return &Gate{Service: service, peers: make(map[string]attempts), slots: make(chan struct{}, 4)}
}
func (g *Gate) Authenticate(ctx context.Context, peer, name string, password []byte, limit int) (User, error) {
	defer clear(password)
	if len(name) == 0 || len(name) > 256 || len(password) == 0 || len(password) > 4096 || strings.ContainsRune(name, 0) {
		return User{}, i18n.New("backend.identity.invalidCredentials")
	}
	if err := g.admit(peer, time.Now(), limit); err != nil {
		return User{}, err
	}
	select {
	case g.slots <- struct{}{}:
		defer func() { <-g.slots }()
	default:
		return User{}, i18n.New("backend.identity.authenticationIsBusyTryAgainShortly")
	}
	return Authenticate(ctx, g.Service, name, password)
}

func (g *Gate) admit(peer string, now time.Time, limit int) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	for key, a := range g.peers {
		if !now.Before(a.until) {
			delete(g.peers, key)
		}
	}
	a := g.peers[peer]
	if a.count >= limit {
		return i18n.New("backend.identity.loginAttemptLimit", i18n.Vars{"seconds": int((a.until.Sub(now) + time.Second - 1) / time.Second)})
	}
	if len(g.peers) >= 1024 && a.count == 0 {
		return i18n.New("backend.identity.loginAttemptLimit", i18n.Vars{"seconds": int(loginAttemptWindow.Seconds())})
	}
	if a.count == 0 {
		a.until = now.Add(loginAttemptWindow)
	}
	a.count++
	g.peers[peer] = a
	return nil
}
