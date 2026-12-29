package server

import (
	"context"
	"log"
	"net/http"
	"time"

	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
	"tuxee/internal/security"
)

// Counted events keep one cumulative inbox notice each, replaced on every
// further failure and started over once the account dismisses it.
const (
	countFailedLogins       = "tuxee.security.failedLogins"
	countFailedSecondFactor = "tuxee.security.failedSecondFactor"
)

var counterMessages = map[string]string{
	countFailedLogins:       "notifications.failedLogins",
	countFailedSecondFactor: "notifications.failedSecondFactor",
}

type auditEntry struct {
	event   security.Event
	account *identity.User
	counter string
}

// audit writes the instance log inline and queues the account's own log and
// counter. The queue keeps anonymous requests from waiting on, or measuring,
// work done for an existing account; a full queue drops only that account copy.
func (s *Server) audit(r *http.Request, name string, account *identity.User, username, detail, counter string) {
	if account != nil {
		username = account.Name
	}
	event := s.auditInstance(r, name, username, detail)
	if event.User == "" {
		return
	}
	select {
	case s.audits <- auditEntry{event, account, counter}:
	default:
	}
}

func (s *Server) auditInstance(r *http.Request, name, username, detail string) security.Event {
	event := security.Event{Time: time.Now(), Name: name, User: username, IP: s.clientIP(r), Detail: detail, Agent: r.UserAgent()}
	if s.SecurityLogs != "" {
		s.auditMu.Lock()
		err := security.AppendLog(s.SecurityLogs, event.Time, event.String())
		s.auditMu.Unlock()
		if err != nil {
			log.Printf("security log: %v", err)
		}
	}
	return event
}

func (s *Server) deliverAudits(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case entry := <-s.audits:
			s.deliverAudit(ctx, entry)
		}
	}
}

func (s *Server) deliverAudit(ctx context.Context, entry auditEntry) {
	if entry.account != nil {
		s.deliverAuditAs(ctx, entry, entry.account, "ensure")
		return
	}
	// The name came from an unauthenticated request: reach only existing
	// accounts that already use Tuxee.
	if account, err := identity.LookupAccount(entry.event.User); err == nil {
		s.deliverAuditAs(ctx, entry, &account, "")
	}
}

func (s *Server) deliverAuditAs(ctx context.Context, entry auditEntry, user *identity.User, mode string) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	request := files.Request{Operation: "security-log", Content: entry.event.String(), Mode: mode}
	result, err := files.Run(ctx, *user, request)
	if err != nil {
		log.Printf("security log for %s: %v", user.Name, err)
		return
	}
	if result.Path == "" || entry.counter == "" {
		return
	}
	// The account may turn failed-login notices off; its log and Security warning still record them.
	if settings, err := LoadSettings(ctx, *user); err == nil && settings.FailedLoginNotifications != nil && !*settings.FailedLoginNotifications {
		return
	}
	count := 1
	if current, err := files.Run(ctx, *user, files.Request{Operation: "notification-list", Version: s.Version, Replacement: entry.counter}); err == nil && current.Inbox != nil {
		for _, notice := range current.Inbox.Items {
			if notice.Message != nil {
				if previous, ok := notice.Message.Vars["count"].(float64); ok && previous >= 1 && previous < 1e15 {
					count = int(previous) + 1
				}
				break
			}
		}
	}
	notice := files.Notification{Type: "warning", Replacement: entry.counter, Message: &i18n.Message{Key: counterMessages[entry.counter], Vars: i18n.Vars{
		"count": count, "last": map[string]any{"time": entry.event.Time.UTC().Format(time.RFC3339)},
	}}}
	if _, err := files.Run(ctx, *user, files.Request{Operation: "notification-post", Notice: &notice}); err != nil {
		log.Printf("security notification for %s: %v", user.Name, err)
	}
}
