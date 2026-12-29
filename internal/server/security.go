package server

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/skip2/go-qrcode"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
	"tuxee/internal/processes"
	"tuxee/internal/security"
	"tuxee/internal/update"
)

const (
	// securityAuthorizationWindow bounds a pending Security unlock challenge.
	securityAuthorizationWindow = 5 * time.Minute
	// An open Security modal keeps its grant for securityOpenWindow from unlock or
	// reopening; closing it leaves securityClosedWindow to reopen without a password.
	securityOpenWindow   = 15 * time.Minute
	securityClosedWindow = 5 * time.Minute
)

// openSecurity extends a still-valid grant for a newly opened modal and returns
// the remaining time; an expired grant stays expired.
func (session *login) openSecurity(now time.Time) time.Duration {
	if !now.Before(session.securityAuthorizedUntil) {
		return 0
	}
	session.securityAuthorizedUntil = now.Add(securityOpenWindow)
	return securityOpenWindow
}

// closeSecurity shortens the grant to the reopening window without extending it.
func (session *login) closeSecurity(now time.Time) {
	if limit := now.Add(securityClosedWindow); session.securityAuthorizedUntil.After(limit) {
		session.securityAuthorizedUntil = limit
	}
}

type pendingLogin struct {
	mu       sync.Mutex
	user     identity.User
	language string
	peer     string
	expires  time.Time
	used     bool
	attempts int
}

func (s *Server) lockFactor(uid uint32) func() {
	value, _ := s.factorChanges.LoadOrStore(uid, &sync.Mutex{})
	lock := value.(*sync.Mutex)
	lock.Lock()
	return lock.Unlock
}

func (s *Server) networkAdmission(w http.ResponseWriter, r *http.Request) bool {
	policy, err := s.Network.Load()
	if err == nil {
		var address netip.Addr
		address, err = policy.ClientIP(r)
		if err == nil && policy.Allows(address) {
			return true
		}
	}
	w.Header().Set("Cache-Control", "no-store")
	failure(w, http.StatusForbidden, i18n.New("security.networkDenied"))
	return false
}

func (s *Server) clientIP(r *http.Request) string {
	policy, err := s.Network.Load()
	if err != nil {
		return ""
	}
	address, err := policy.ClientIP(r)
	if err != nil {
		return ""
	}
	return address.String()
}

func (s *Server) pruneSecurity() {
	policy, err := s.Network.Load()
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, session := range s.logins {
		address, parseErr := netip.ParseAddr(session.clientIP)
		if err != nil || s.Network != nil && (parseErr != nil || !policy.Allows(address)) {
			session.cancel()
			delete(s.logins, key)
		}
	}
	for key, pending := range s.pendingLogins {
		if time.Now().After(pending.expires) {
			delete(s.pendingLogins, key)
		}
	}
}

func (s *Server) beginSecondFactor(r *http.Request, user identity.User, language string, policy security.LoginProtection) string {
	const maxPendingPerUser = 4
	peer := s.clientIP(r)
	s.mu.Lock()
	now := time.Now()
	var oldestKey [32]byte
	var oldest time.Time
	count := 0
	for key, pending := range s.pendingLogins {
		if !now.Before(pending.expires) {
			delete(s.pendingLogins, key)
		} else if pending.user.UID == user.UID {
			count++
			if oldest.IsZero() || pending.expires.Before(oldest) {
				oldestKey, oldest = key, pending.expires
			}
		}
	}
	// Abandoned sign-ins from one account must leave room for other accounts.
	if count >= maxPendingPerUser {
		delete(s.pendingLogins, oldestKey)
	}
	if len(s.pendingLogins) >= 128 || s.closed.Load() {
		s.mu.Unlock()
		s.audit(r, "login.busy", nil, user.Name, "challenge capacity", "")
		return randomToken()
	}
	token := randomToken()
	s.pendingLogins[sha256.Sum256([]byte(token))] = &pendingLogin{user: user, language: language, peer: peer, expires: now.Add(time.Duration(policy.ChallengeMinutes) * time.Minute)}
	s.mu.Unlock()
	return token
}

func (s *Server) completeSecondFactor(w http.ResponseWriter, r *http.Request, challenge, code string, policy security.LoginProtection) error {
	denied := i18n.New("app.signInFailed")
	key := sha256.Sum256([]byte(challenge))
	s.mu.Lock()
	pending := s.pendingLogins[key]
	s.mu.Unlock()
	if pending == nil {
		return denied
	}
	pending.mu.Lock()
	defer pending.mu.Unlock()
	unlock := s.lockFactor(pending.user.UID)
	defer unlock()
	s.mu.Lock()
	current := s.pendingLogins[key] == pending
	s.mu.Unlock()
	reason := ""
	switch {
	case !current || pending.used:
		reason = "challenge replaced or used"
	case !time.Now().Before(pending.expires):
		reason = "challenge expired"
	case pending.peer != s.clientIP(r):
		reason = "challenge IP mismatch"
	case pending.attempts >= policy.ChallengeAttempts:
		reason = "challenge attempts exhausted"
	}
	if reason != "" {
		s.audit(r, "login.rejected", nil, pending.user.Name, reason, "")
		return denied
	}
	pending.attempts++
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	if _, err := files.Run(ctx, pending.user, files.Request{Operation: "security-verify", Content: strings.TrimSpace(code), Mode: "required", Protection: &policy}); err != nil {
		switch i18n.Describe(err).Key {
		case "backend.identity.loginAttemptLimit":
			s.audit(r, "login.limited", &pending.user, "", "second factor cooldown", "")
			if policy.ShowTimeouts && !policy.DummyChallenges {
				return err
			}
		case "security.invalidCode":
			s.audit(r, "login.failed", &pending.user, "", "second factor", countFailedSecondFactor)
		default:
			s.audit(r, "login.error", &pending.user, "", "factor verification unavailable", "")
		}
		return denied
	}
	pending.used = true
	s.mu.Lock()
	delete(s.pendingLogins, key)
	s.mu.Unlock()
	s.issueLogin(w, r, ctx, pending.user, pending.language)
	return nil
}

func (s *Server) securityAdmin(ctx context.Context, user identity.User) error {
	select {
	case s.processKills <- struct{}{}:
		defer func() { <-s.processKills }()
	default:
		return i18n.New("backend.server.processSignallingIsBusy")
	}
	_, err := processes.Run(ctx, user, processes.Request{Operation: "check-parent-signal"})
	return err
}

func (s *Server) securityOperation(w http.ResponseWriter, r *http.Request, session *login) {
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	if !s.fileSlot(w) {
		return
	}
	defer func() { <-s.fileSlots }()
	unlock := s.lockFactor(session.user.UID)
	defer unlock()
	if ctx.Err() != nil || session.ctx.Err() != nil {
		failure(w, 401, i18n.New("backend.server.signInToContinue"))
		return
	}
	if r.URL.Path == "/api/security/unlock" && r.Method == "POST" {
		s.unlockSecurity(w, r, ctx, session)
		return
	}
	if r.URL.Path == "/api/security/open" && r.Method == "POST" {
		remaining := session.openSecurity(time.Now())
		jsonResponse(w, 200, map[string]any{"authorized": remaining > 0, "remaining": int(remaining / time.Second)})
		return
	}
	if r.URL.Path == "/api/security/close" && r.Method == "POST" {
		session.closeSecurity(time.Now())
		jsonResponse(w, 200, map[string]bool{"closed": true})
		return
	}
	if !time.Now().Before(session.securityAuthorizedUntil) {
		failure(w, 403, i18n.New("security.challengeExpired"))
		return
	}
	if r.URL.Path == "/api/security" && r.Method == "GET" {
		result, err := files.Run(ctx, session.user, files.Request{Operation: "security-status"})
		if err != nil {
			failure(w, 422, err)
			return
		}
		admin := s.securityAdmin(ctx, session.user) == nil
		response := map[string]any{"user": result.Security, "canAdmin": admin, "clientIP": s.clientIP(r)}
		s.mu.Lock()
		response["inactivityMinutes"] = max(0, session.inactivityMinutes)
		s.mu.Unlock()
		s.addSecurityLogins(ctx, session, response, "")
		if admin && s.SecurityLogs != "" && security.AppendLog(s.SecurityLogs, time.Now(), "") == nil {
			response["globalLogs"] = s.SecurityLogs
		}
		if admin {
			policy, err := s.Network.Load()
			if err != nil {
				failure(w, 422, err)
				return
			}
			protection, err := s.Network.LoadProtection()
			if err != nil {
				failure(w, 422, err)
				return
			}
			response["protection"] = protection
			response["protectionDefaults"] = security.DefaultProtection()
			response["protectionMaxima"] = security.ProtectionMaxima()
			response["network"] = policy
			if s.Network != nil {
				response["networkRecoveryCommand"] = update.Command(s.updatePath) + " security network --clear --state '" + strings.ReplaceAll(s.Network.Directory, "'", "'\\''") + "'"
			}
		}
		jsonResponse(w, 200, response)
		return
	}
	if r.URL.Path == "/api/security/inactivity" && r.Method == "PUT" {
		var input struct {
			Minutes *int `json:"minutes"`
		}
		if err := decode(w, r, &input, 1024); err != nil {
			failure(w, 400, err)
			return
		}
		if input.Minutes == nil || *input.Minutes < 0 {
			failure(w, 400, i18n.New("validation.invalid"))
			return
		}
		value := loginInactivity{Minutes: *input.Minutes}
		data, _ := json.Marshal(value)
		if _, err := files.Run(ctx, session.user, files.Request{Operation: "login-inactivity-save", Settings: data}); err != nil {
			failure(w, 422, err)
			return
		}
		s.setLoginInactivity(session.user.UID, value.Minutes, session)
		jsonResponse(w, 200, value)
		return
	}
	if r.URL.Path == "/api/security/logins" && r.Method == "GET" {
		response := map[string]any{}
		s.addSecurityLogins(ctx, session, response, r.URL.Query().Get("history"))
		jsonResponse(w, 200, response)
		return
	}
	if r.URL.Path == "/api/security/logins" && r.Method == "DELETE" {
		var input struct {
			ID string `json:"id"`
		}
		if err := decode(w, r, &input, 1024); err != nil {
			failure(w, 400, err)
			return
		}
		// Only the account's other logins; an unknown or already ended login is not an error.
		var revoked *login
		s.mu.Lock()
		for key, other := range s.logins {
			if other.user.UID == session.user.UID && other != session && input.ID != "" && other.id == input.ID {
				revoked = other
				other.cancel()
				delete(s.logins, key)
			}
		}
		s.mu.Unlock()
		if revoked != nil {
			s.audit(r, "login.revoked", &session.user, "", "ip="+revoked.clientIP, "")
		}
		jsonResponse(w, 200, map[string]bool{"revoked": revoked != nil})
		return
	}
	if r.URL.Path == "/api/security/protection" && r.Method == "PUT" {
		if err := s.securityAdmin(ctx, session.user); err != nil {
			failure(w, 403, i18n.Wrap("security.adminDenied", err, i18n.Vars{"detail": i18n.Describe(err)}))
			return
		}
		if s.Network == nil {
			failure(w, 503, i18n.New("common.unavailable"))
			return
		}
		policy := security.LoginProtection{DummyChallenges: true}
		if err := decode(w, r, &policy, 2048); err != nil {
			failure(w, 400, err)
			return
		}
		if err := s.Network.SaveProtection(policy); err != nil {
			failure(w, 422, err)
			return
		}
		s.audit(r, "security.protectionChanged", &session.user, "", "", "")
		jsonResponse(w, 200, policy)
		return
	}
	if r.URL.Path == "/api/security/network" && (r.Method == "PUT" || r.Method == "POST") {
		if err := s.securityAdmin(ctx, session.user); err != nil {
			failure(w, 403, i18n.Wrap("security.adminDenied", err, i18n.Vars{"detail": i18n.Describe(err)}))
			return
		}
		var input struct {
			security.Network
			IP                string `json:"ip,omitempty"`
			ConfirmDisconnect bool   `json:"confirmDisconnect,omitempty"`
		}
		if err := decode(w, r, &input, 32768); err != nil {
			failure(w, 400, err)
			return
		}
		policy := input.Network
		for _, ranges := range [][]string{policy.AllowedNetworks, policy.TrustedProxies} {
			if _, err := security.ParseNetworks(ranges); err != nil {
				failure(w, 422, err)
				return
			}
		}
		if r.Method == "POST" {
			address, err := netip.ParseAddr(strings.TrimSpace(input.IP))
			if err != nil || address.Zone() != "" {
				failure(w, 422, i18n.New("security.invalidNetworks"))
				return
			}
			jsonResponse(w, 200, map[string]bool{"allowed": policy.Allows(address)})
			return
		}
		if s.Network == nil {
			failure(w, 503, i18n.New("common.unavailable"))
			return
		}
		address, err := policy.ClientIP(r)
		loginAddress, loginErr := netip.ParseAddr(session.clientIP)
		if !input.ConfirmDisconnect && (err != nil || !policy.Allows(address) || loginErr != nil || !policy.Allows(loginAddress)) {
			jsonResponse(w, 200, map[string]bool{"saved": false})
			return
		}
		if err := s.Network.Save(policy); err != nil {
			failure(w, 422, err)
			return
		}
		s.audit(r, "security.networkChanged", &session.user, "", "", "")
		jsonResponse(w, 200, map[string]bool{"saved": true})
		s.pruneSecurity()
		return
	}
	if r.Method != "POST" {
		failure(w, 404, i18n.New("backend.server.endpointNotFound"))
		return
	}
	var input struct {
		Code string `json:"code"`
	}
	if err := decode(w, r, &input, 8192); err != nil {
		failure(w, 400, err)
		return
	}
	switch r.URL.Path {
	case "/api/security/setup":
		result, err := files.Run(ctx, session.user, files.Request{Operation: "security-status"})
		if err != nil {
			failure(w, 422, err)
			return
		}
		if result.Security.Enabled {
			failure(w, 409, i18n.New("security.enabled"))
			return
		}
		session.enrollment = security.NewSecret()
		session.enrollmentExpires = time.Now().Add(5 * time.Minute)
		uri := security.URI(session.enrollment, session.user.Name+"@"+r.Host)
		png, err := qrcode.Encode(uri, qrcode.Medium, 256)
		if err != nil {
			failure(w, 500, err)
			return
		}
		jsonResponse(w, 200, map[string]string{"secret": session.enrollment, "qr": "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)})
	case "/api/security/enable":
		if session.enrollment == "" || time.Now().After(session.enrollmentExpires) {
			failure(w, 409, i18n.New("security.challengeExpired"))
			return
		}
		result, err := files.Run(ctx, session.user, files.Request{Operation: "security-enable", Content: session.enrollment, Version: strings.TrimSpace(input.Code)})
		if err != nil {
			failure(w, 422, err)
			return
		}
		session.enrollment = ""
		s.revokeOtherLogins(session)
		s.audit(r, "security.twoFactorEnabled", &session.user, "", "", "")
		jsonResponse(w, 200, result.Security)
	case "/api/security/disable":
		result, err := files.Run(ctx, session.user, files.Request{Operation: "security-clear"})
		if err != nil {
			failure(w, 422, err)
			return
		}
		session.enrollment = ""
		s.revokeOtherLogins(session)
		s.audit(r, "security.twoFactorDisabled", &session.user, "", "", "")
		jsonResponse(w, 200, result.Security)
	default:
		failure(w, 404, i18n.New("backend.server.endpointNotFound"))
	}
}

type loginInactivity struct {
	Minutes int `json:"minutes"`
}

func (s *Server) setLoginInactivity(uid uint32, minutes int, actor *login) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for key, session := range s.logins {
		if session.user.UID != uid {
			continue
		}
		if session.expired(now) {
			session.cancel()
			delete(s.logins, key)
			continue
		}
		if session.inactivityMinutes <= 0 || session == actor {
			session.lastActivity = now
		}
		session.inactivityMinutes = minutes
	}
}

// addSecurityLogins adds the account's active logins on this instance (from
// memory) and its recent sign-ins and failures (from its own log) to response.
// A matching history version from an earlier response returns only the version.
func (s *Server) addSecurityLogins(ctx context.Context, session *login, response map[string]any, version string) {
	if len(version) > 64 {
		version = ""
	}
	type activeLogin struct {
		ID      string    `json:"id"`
		Created time.Time `json:"created"`
		Expires time.Time `json:"expires,omitzero"`
		IP      string    `json:"ip"`
		Agent   string    `json:"agent"`
		Current bool      `json:"current"`
	}
	active := []activeLogin{}
	s.mu.Lock()
	now := time.Now()
	for _, other := range s.logins {
		if other.user.UID == session.user.UID && !other.expired(now) {
			active = append(active, activeLogin{other.id, other.created, other.expires, other.clientIP, other.agent, other == session})
		}
	}
	s.mu.Unlock()
	slices.SortFunc(active, func(a, b activeLogin) int { return b.Created.Compare(a.Created) })
	response["logins"] = active
	if logs, err := files.Run(ctx, session.user, files.Request{Operation: "security-history", Version: version}); err == nil && logs.SecurityHistory != nil {
		response["logs"] = logs.Path
		history := logs.SecurityHistory
		response["historyVersion"] = history.Version
		if history.Unchanged {
			return
		}
		if history.Events == nil {
			history.Events = []security.Event{}
		}
		response["history"] = history.Events
		response["historyTotals"] = history.Totals
		response["historyTruncated"] = history.Truncated
		response["historyDays"] = security.HistoryDays
	}
}

func (s *Server) unlockSecurity(w http.ResponseWriter, r *http.Request, ctx context.Context, session *login) {
	var input struct {
		Password  string `json:"password"`
		Code      string `json:"code"`
		Challenge string `json:"challenge"`
	}
	if err := decode(w, r, &input, 8192); err != nil {
		failure(w, 400, err)
		return
	}
	policy, err := s.Network.LoadProtection()
	if err != nil {
		failure(w, 422, err)
		return
	}
	if input.Challenge == "" {
		if _, err := s.Gate.Authenticate(ctx, s.clientIP(r), session.user.Name, []byte(input.Password), policy.PasswordAttempts); err != nil {
			s.audit(r, "security.unlockFailed", &session.user, "", "password", "")
			failure(w, 401, err)
			return
		}
		session.securityAuthorizedUntil = time.Time{}
		session.securityChallenge = ""
		result, err := files.Run(ctx, session.user, files.Request{Operation: "security-status"})
		if err != nil {
			failure(w, 422, err)
			return
		}
		if result.Security.Enabled {
			session.securityChallenge = randomToken()
			session.securityChallengeExpires = time.Now().Add(securityAuthorizationWindow)
			jsonResponse(w, 200, map[string]string{"challenge": session.securityChallenge})
			return
		}
	} else {
		if input.Challenge != session.securityChallenge || !time.Now().Before(session.securityChallengeExpires) {
			failure(w, 401, i18n.New("security.challengeExpired"))
			return
		}
		if _, err := files.Run(ctx, session.user, files.Request{Operation: "security-verify", Content: strings.TrimSpace(input.Code), Mode: "authenticator", Protection: &policy}); err != nil {
			s.audit(r, "security.unlockFailed", &session.user, "", "second factor", countFailedSecondFactor)
			failure(w, 401, err)
			return
		}
	}
	if ctx.Err() != nil || session.ctx.Err() != nil {
		failure(w, 401, i18n.New("backend.server.signInToContinue"))
		return
	}
	session.securityChallenge = ""
	session.securityAuthorizedUntil = time.Now().Add(securityOpenWindow)
	jsonResponse(w, 200, map[string]any{"authorized": true, "remaining": int(securityOpenWindow / time.Second)})
}

func (s *Server) revokeOtherLogins(current *login) {
	current.securityAuthorizedUntil = time.Time{}
	current.securityChallenge = ""
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, session := range s.logins {
		if session.user.UID == current.user.UID && session != current {
			session.cancel()
			delete(s.logins, key)
		}
	}
	for key, pending := range s.pendingLogins {
		if pending.user.UID == current.user.UID {
			delete(s.pendingLogins, key)
		}
	}
}
