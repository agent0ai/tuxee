package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"html"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"tuxee/internal/audio"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
	"tuxee/internal/monitor"
	"tuxee/internal/processes"
	"tuxee/internal/security"
	"tuxee/internal/terminal"
	"tuxee/internal/tlsmanager"
	"tuxee/internal/update"
)

type login struct {
	// id names the login in Security's active-login list; it is not a credential.
	id                       string
	created                  time.Time
	agent                    string
	clientIP                 string
	enrollment               string
	enrollmentExpires        time.Time
	securityAuthorizedUntil  time.Time
	securityChallenge        string
	securityChallengeExpires time.Time
	translations             *i18n.Bundle
	user                     identity.User
	csrf                     string
	expires                  time.Time
	inactivityMinutes        int
	lastActivity             time.Time
	ctx                      context.Context
	cancel                   context.CancelFunc
	processMu                sync.Mutex
	processSnapshot          *processSnapshot
}

func loginExpiry(created time.Time, days *int) time.Time {
	const secondsPerDay = 86400
	duration := 7
	if days != nil && *days >= 0 {
		duration = *days
	}
	if duration == 0 {
		return time.Time{}
	}
	// Keep very large finite deadlines representable in Security's RFC 3339 response.
	last := time.Date(9999, 12, 31, 23, 59, 59, 0, time.UTC)
	if int64(duration) > (last.Unix()-created.Unix())/secondsPerDay {
		return last
	}
	return time.Unix(created.Unix()+int64(duration)*secondsPerDay, int64(created.Nanosecond())).UTC()
}

func (session *login) expired(now time.Time) bool {
	return !session.expires.IsZero() && !now.Before(session.expires) ||
		session.inactivityMinutes > 0 && now.Sub(session.lastActivity)/time.Minute >= time.Duration(session.inactivityMinutes)
}

func (s *Server) setLoginCookie(w http.ResponseWriter, r *http.Request, token string, expires time.Time) {
	const browserLimit = 400 * 24 * time.Hour
	lifetime := browserLimit
	if !expires.IsZero() {
		lifetime = min(browserLimit, time.Until(expires))
	}
	maxAge := -1
	if lifetime > 0 {
		maxAge = int((lifetime + time.Second - 1) / time.Second)
	}
	http.SetCookie(w, &http.Cookie{Name: s.cookieName, Value: token, Path: "/", HttpOnly: true, Secure: strings.HasPrefix(s.origin(r), "https:"), SameSite: http.SameSiteStrictMode, MaxAge: maxAge})
}

type Server struct {
	factorChanges  sync.Map
	Network        *security.NetworkStore
	pendingLogins  map[[32]byte]*pendingLogin
	Gate           *identity.Gate
	Terminals      *terminal.Manager
	TLS            *tlsmanager.Manager
	Origin         string
	Version        string
	Updates        *update.Checker
	updatePath     string
	updateApplying atomic.Bool
	updateReads    chan struct{}
	Restart        func()
	Assets         fs.FS
	cookieName     string
	instanceID     string
	languageCookie string
	Translations   *i18n.Store
	mu             sync.Mutex
	eventsMu       sync.Mutex
	inboxWatches   map[uint32]*inboxWatch
	settingsMu     sync.Map
	resets         resetJobs
	closed         atomic.Bool
	logins         map[[32]byte]*login
	archives       map[string]*archiveDownload
	fileSlots      chan struct{}
	clipSlots      chan struct{}
	sizeSlots      chan struct{}
	scriptHash     string
	loginHash      string
	monitor        *monitor.Collector
	processReads   chan struct{}
	processKills   chan struct{}
	// SecurityLogs is the instance's daily security-log folder; empty disables it.
	SecurityLogs string
	auditMu      sync.Mutex
	audits       chan auditEntry
}

func New(instanceID string, gate *identity.Gate, terminals *terminal.Manager, tls *tlsmanager.Manager, origin string, assets fs.FS) *Server {
	s := &Server{Gate: gate, Terminals: terminals, TLS: tls, Origin: strings.TrimSuffix(origin, "/"), Assets: assets, logins: map[[32]byte]*login{}, archives: map[string]*archiveDownload{}, fileSlots: make(chan struct{}, 64), clipSlots: make(chan struct{}, 2)}
	s.inboxWatches = make(map[uint32]*inboxWatch)
	s.pendingLogins = make(map[[32]byte]*pendingLogin)
	s.audits = make(chan auditEntry, 256)
	s.cookieName = "tuxee_session_" + instanceID
	s.instanceID = instanceID
	s.languageCookie = "tuxee_language_" + instanceID
	s.Translations = i18n.NewStore(i18n.SystemDirectory)
	s.monitor = monitor.New()
	s.processReads = make(chan struct{}, 2)
	s.updateReads = make(chan struct{}, 2)
	s.updatePath, _ = os.Executable()
	s.sizeSlots = make(chan struct{}, 2)
	s.processKills = make(chan struct{}, 2)
	for name, target := range map[string]*string{"script-csp.txt": &s.scriptHash, "login-csp.txt": &s.loginHash} {
		if data, err := fs.ReadFile(assets, name); err == nil {
			if hash, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(data))); err == nil && len(hash) == 32 {
				*target = " 'sha256-" + base64.StdEncoding.EncodeToString(hash) + "'"
			}
		}
	}
	return s
}
func randomToken() string {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}
func jsonResponse(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func failure(w http.ResponseWriter, status int, err error) {
	jsonResponse(w, status, map[string]any{"error": err.Error(), "text": i18n.Describe(err)})
}
func decode(w http.ResponseWriter, r *http.Request, value any, limits ...int64) error {
	limit := int64(512 << 10)
	if len(limits) > 0 {
		limit = limits[0]
	}
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return i18n.New("backend.server.invalidRequestBody")
	}
	var extra any
	if decoder.Decode(&extra) != io.EOF {
		return i18n.New("backend.server.requestMustContainOneJSONValue")
	}
	return nil
}
func (s *Server) origin(r *http.Request) string {
	if s.Origin != "" {
		return s.Origin
	}
	scheme := "http"
	// Proxy/browser hints may enable HTTPS cookies and links, never relax origin admission.
	if r.TLS != nil || r.Header.Get("X-Forwarded-Proto") == "https" || strings.HasPrefix(r.Header.Get("Origin"), "https://") {
		scheme = "https"
	}
	return scheme + "://" + r.Host
}
func (s *Server) brandingBase(r *http.Request) string {
	base := s.origin(r)
	value := strings.TrimSuffix(r.Header.Get("X-Forwarded-Prefix"), "/")
	prefix, err := url.Parse(value)
	// A proxy prefix affects public metadata only, never origin admission or cookies.
	if err == nil && prefix.Scheme == "" && prefix.Host == "" && strings.HasPrefix(prefix.Path, "/") &&
		path.Clean(prefix.Path) == prefix.Path && !strings.ContainsAny(value, "?#,\\") && !strings.ContainsAny(prefix.Path, "\\\r\n") {
		base += prefix.EscapedPath()
	}
	return base
}
func (s *Server) allowedOrigin(r *http.Request) bool {
	check := *r
	// API GETs include interactive WebSockets; apply unsafe-request checks to every method.
	check.Method = http.MethodPost
	if s.Origin != "" {
		target, err := url.Parse(s.Origin)
		if err != nil {
			return false
		}
		check.Host = target.Host
	}
	return new(http.CrossOriginProtection).Check(&check) == nil
}
func (s *Server) Close() {
	s.closed.Store(true)
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, session := range s.logins {
		session.cancel()
		delete(s.logins, key)
	}
}
func (s *Server) Prune(ctx context.Context) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	go s.deliverAudits(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.pruneSecurity()
			s.mu.Lock()
			now := time.Now()
			for key, session := range s.logins {
				if session.expired(now) {
					session.cancel()
					delete(s.logins, key)
				}
			}
			s.mu.Unlock()
		}
	}
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/health" && s.Network != nil && !s.networkAdmission(w, r) {
		return
	}
	session := s.requestSession(r)
	policy := "default-src 'none'; script-src" + s.loginHash + "; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
	if session != nil && !s.closed.Load() {
		policy = "default-src 'self'; script-src 'self'" + s.scriptHash + "; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; frame-ancestors 'none'; frame-src 'self'; object-src 'self'; media-src 'self'; base-uri 'self'; form-action 'self'"
	}
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "same-origin")
	w.Header().Set("X-Frame-Options", "DENY")
	w.Header().Set("Content-Security-Policy", policy)
	if s.closed.Load() {
		w.Header().Set("Cache-Control", "no-store")
		failure(w, http.StatusServiceUnavailable, i18n.New("backend.server.serverRestarting"))
		return
	}
	if r.URL.Path == "/health" {
		w.Header().Set("Cache-Control", "no-store")
		w.Write([]byte("ok"))
		return
	}
	if !strings.HasPrefix(r.URL.Path, "/api/") {
		if session == nil {
			// Deny before filesystem lookup, including aliases, directories and build metadata.
			public := r.URL.Path == "/" || r.URL.Path == "/index.html" || r.URL.Path == "/login-logo.webp" || r.URL.Path == "/favicon.png" || r.URL.Path == "/social-preview.jpg"
			if !public || r.Method != http.MethodGet && r.Method != http.MethodHead {
				w.Header().Set("Cache-Control", "no-store")
				http.NotFound(w, r)
				return
			}
		}
		if r.URL.Path == "/reset" && session != nil && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			s.resetView(w, r, session)
			return
		}
		if r.URL.Path == "/" || r.URL.Path == "/index.html" {
			bundle := s.requestTranslations(r)
			translations, _ := json.Marshal(bundle)
			compressed := false
			for _, encoding := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
				fields := strings.Split(strings.TrimSpace(encoding), ";")
				if fields[0] == "gzip" && (len(fields) == 1 || strings.TrimSpace(fields[1]) != "q=0") {
					compressed = true
					break
				}
			}
			index := "login.html"
			if session != nil {
				index = "index.html"
			}
			data, err := fs.ReadFile(s.Assets, index)
			if err != nil {
				http.Error(w, (&i18n.Catalog{Texts: bundle.Texts}).Text(i18n.Message{Key: "server.frontendUnavailable"}), 500)
				return
			}
			hostname, version := "", ""
			if session != nil {
				hostname, err = os.Hostname()
				if err != nil {
					http.Error(w, (&i18n.Catalog{Texts: bundle.Texts}).Text(i18n.Message{Key: "server.hostnameUnavailable"}), 500)
					return
				}
				version = s.Version
			}
			data = []byte(strings.NewReplacer(
				"{{i18n}}", string(translations),
				"{{language}}", html.EscapeString(bundle.Language),
				"{{direction}}", bundle.Direction,
				"{{tagline}}", html.EscapeString((&i18n.Catalog{Texts: bundle.Texts}).Text(i18n.Message{Key: "app.tagline"})),
				"{{previewAlt}}", html.EscapeString((&i18n.Catalog{Texts: bundle.Texts}).Text(i18n.Message{Key: "app.previewAlt"})),
				"{{loading}}", html.EscapeString((&i18n.Catalog{Texts: bundle.Texts}).Text(i18n.Message{Key: "app.loading"})),
				"{{origin}}", html.EscapeString(s.brandingBase(r)),
				"{{hostname}}", html.EscapeString(hostname),
				"{{version}}", html.EscapeString(version),
			).Replace(string(data)))
			if compressed {
				var buffer bytes.Buffer
				writer := gzip.NewWriter(&buffer)
				writer.Write(data)
				writer.Close()
				data = buffer.Bytes()
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "private, no-store")
			w.Header().Set("Vary", "Accept-Encoding, Cookie")
			if compressed {
				w.Header().Set("Content-Encoding", "gzip")
			}
			http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader(data))
			return
		}
		w.Header().Set("Cache-Control", "private, no-cache")
		w.Header().Set("Vary", "Cookie")
		if r.URL.Path == "/favicon.png" || r.URL.Path == "/social-preview.jpg" || r.URL.Path == "/login-logo.webp" {
			w.Header().Set("Cache-Control", "no-cache")
		}
		if strings.HasPrefix(r.URL.Path, "/assets/") {
			if info, err := fs.Stat(s.Assets, strings.TrimPrefix(r.URL.Path, "/")); err == nil && !info.IsDir() {
				w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
			}
		}
		http.FileServer(http.FS(s.Assets)).ServeHTTP(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if !s.allowedOrigin(r) {
		failure(w, 403, i18n.New("backend.server.requestOriginIsNotAllowed"))
		return
	}
	if r.URL.Path == "/api/language" && r.Method == http.MethodGet {
		if session := s.requestSession(r); session != nil && session.translations != nil {
			jsonResponse(w, 200, session.translations)
		} else {
			s.Translations.Refresh()
			code := r.URL.Query().Get("language")
			if code == "" {
				if cookie, err := r.Cookie(s.languageCookie); err == nil {
					code = cookie.Value
				}
			}
			jsonResponse(w, 200, s.loginTranslations(code))
		}
		return
	}
	if r.URL.Path == "/api/login" && r.Method == http.MethodPost {
		s.signIn(w, r)
		return
	}
	if s.closed.Load() {
		failure(w, http.StatusServiceUnavailable, i18n.New("backend.server.serverRestarting"))
		return
	}
	if r.URL.Path == "/api/connection" && r.Method == "GET" {
		state := map[string]any{"authenticated": session != nil}
		if session != nil {
			state["uid"] = session.user.UID
			state["csrf"] = session.csrf
			s.mu.Lock()
			if session.inactivityMinutes > 0 {
				state["trackActivity"] = true
			}
			s.mu.Unlock()
			if session.translations != nil {
				state["language"] = session.translations.Language
			}
			if epoch := s.resetEpoch(session.user.UID); epoch != "" {
				state["reset"] = epoch
			}
		}
		jsonResponse(w, 200, state)
		return
	}
	if session == nil {
		failure(w, 401, i18n.New("backend.server.signInToContinue"))
		return
	}
	if r.Method != "GET" && r.Method != "HEAD" && subtle.ConstantTimeCompare([]byte(r.Header.Get("X-Tuxee-CSRF")), []byte(session.csrf)) != 1 {
		failure(w, 403, i18n.New("backend.server.invalidSessionRequestToken"))
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	stop := context.AfterFunc(session.ctx, cancel)
	defer stop()
	defer cancel()
	r = r.WithContext(ctx)
	switch {
	case r.URL.Path == "/api/activity" && r.Method == "POST":
		s.mu.Lock()
		now := time.Now()
		active := session.ctx.Err() == nil && !session.expired(now)
		if active && session.inactivityMinutes > 0 {
			session.lastActivity = now
		}
		s.mu.Unlock()
		if !active {
			failure(w, 401, i18n.New("backend.server.signInToContinue"))
			return
		}
		jsonResponse(w, 200, map[string]bool{"ok": true})
	case strings.HasPrefix(r.URL.Path, "/api/security"):
		s.securityOperation(w, r, session)
	case r.URL.Path == "/api/microphone" && r.Method == "GET":
		s.userMicrophone(w, r, session)
	case r.URL.Path == "/api/events" && r.Method == "GET":
		s.userEvents(w, r, session)
	case r.URL.Path == "/api/audio" && r.Method == "GET":
		s.userAudio(w, r, session)
	case r.URL.Path == "/api/reset" && (r.Method == "GET" || r.Method == "POST"):
		s.resetOperation(w, r, session)
	case r.URL.Path == "/api/restart" && r.Method == "POST":
		if s.Restart == nil {
			failure(w, 503, i18n.New("backend.server.runtimeRestartIsUnavailable"))
			return
		}
		select {
		case s.processKills <- struct{}{}:
			defer func() { <-s.processKills }()
		default:
			failure(w, 429, i18n.New("backend.server.processSignallingIsBusy"))
			return
		}
		if _, err := processes.Run(ctx, session.user, processes.Request{Operation: "check-parent-signal"}); err != nil {
			executable, pathErr := os.Executable()
			if pathErr != nil {
				failure(w, 500, pathErr)
				return
			}
			command := update.Command(executable) + " restart"
			if session.user.UID != 0 {
				command = "sudo " + command
			}
			jsonResponse(w, 403, struct {
				Error   string        `json:"error"`
				Text    *i18n.Message `json:"text"`
				Command string        `json:"command"`
			}{i18n.New("server.restartDenied", i18n.Vars{"detail": i18n.Describe(err)}).Error(), &i18n.Message{Key: "server.restartDenied", Vars: i18n.Vars{"detail": i18n.Describe(err)}}, command})
			return
		}
		s.restartRuntime(w)
	case r.URL.Path == "/api/processes" && (r.Method == "GET" || r.Method == "POST" || r.Method == "DELETE"):
		s.processOperation(w, r, session)
	case r.URL.Path == "/api/update" && (r.Method == "GET" || r.Method == "POST"),
		r.URL.Path == "/api/update/apply" && r.Method == "POST",
		r.URL.Path == "/api/update/schedule" && r.Method == "PUT":
		s.updateOperation(w, r, session)
	case r.URL.Path == "/api/notifications" && r.Method == "GET":
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		result, err := files.Run(ctx, session.user, files.Request{Operation: "notification-list", Version: s.Version, Replacement: r.URL.Query().Get("replacement")})
		if err != nil {
			failure(w, 422, err)
			return
		}
		inbox := result.Inbox
		if inbox == nil {
			inbox = &files.NotificationFeed{}
		}
		if inbox.Items == nil {
			inbox.Items = []files.Notification{}
		}
		jsonResponse(w, 200, inbox)
	case (r.URL.Path == "/api/notifications" || strings.HasPrefix(r.URL.Path, "/api/notifications/")) && r.Method == "DELETE":
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		req := files.Request{Operation: "notification-dismiss-all", Version: s.Version}
		if r.URL.Path != "/api/notifications" {
			req.Operation = "notification-dismiss"
			req.Path = strings.TrimPrefix(r.URL.Path, "/api/notifications/")
		}
		if _, err := files.Run(ctx, session.user, req); err != nil {
			failure(w, 422, err)
			return
		}
		jsonResponse(w, 200, map[string]bool{"ok": true})
	case r.URL.Path == "/api/metrics" && r.Method == "GET":
		jsonResponse(w, 200, s.monitor.Sample())
	case r.URL.Path == "/api/system" && r.Method == "GET":
		info, err := readSystemInfo(s.Version, session.user)
		if err != nil {
			failure(w, 500, i18n.New("backend.server.systemInformationIsUnavailable"))
			return
		}
		jsonResponse(w, 200, info)
	case r.URL.Path == "/api/me" && r.Method == "GET":
		defer s.lockSettings(session.user.UID)()
		settings, err := LoadSettings(ctx, session.user)
		if err != nil {
			failure(w, 500, err)
			return
		}
		s.pruneEditors(ctx, session.user, settings)
		response := map[string]any{"user": session.user, "csrf": session.csrf, "settings": settings, "audio": audio.Available(), "i18n": session.translations, "reset": s.resetEpoch(session.user.UID)}
		// The Security menu warns about public addresses only when the factor state is known.
		if factor, err := files.Run(ctx, session.user, files.Request{Operation: "security-status"}); err == nil {
			response["twoFactor"] = factor.Security.Enabled
		}
		jsonResponse(w, 200, response)
	case r.URL.Path == "/api/logout" && r.Method == "POST":
		cookie, _ := r.Cookie(s.cookieName)
		s.audit(r, "logout", &session.user, "", "", "")
		s.mu.Lock()
		delete(s.logins, sha256.Sum256([]byte(cookie.Value)))
		session.cancel()
		s.mu.Unlock()
		http.SetCookie(w, &http.Cookie{Name: s.cookieName, Path: "/", MaxAge: -1, HttpOnly: true, Secure: strings.HasPrefix(s.origin(r), "https:"), SameSite: http.SameSiteStrictMode})
		jsonResponse(w, 200, map[string]bool{"ok": true})
	case r.URL.Path == "/api/settings" && r.Method == "PUT":
		// Accept old clients' timeout field without retaining or applying it.
		var input struct {
			Settings
			IdleHours json.RawMessage `json:"idleHours"`
		}
		err := decode(w, r, &input)
		value := input.Settings
		if err == nil {
			err = validateSettings(&value)
		}
		if err != nil {
			failure(w, 400, err)
			return
		}
		data, _ := json.Marshal(value)
		defer s.lockSettings(session.user.UID)()
		if _, err = files.Run(ctx, session.user, files.Request{Operation: "settings-save", Settings: data}); err != nil {
			failure(w, 400, err)
			return
		}
		background, foreground := value.terminalColors()
		s.pruneEditors(ctx, session.user, value)
		s.Terminals.SetBackground(session.user, background, foreground)
		jsonResponse(w, 200, value)
	case r.URL.Path == "/api/files" && r.Method == "POST":
		s.fileOperation(w, r, session)
	case r.URL.Path == "/api/file-size" && r.Method == "POST":
		s.fileSize(w, r, session)
	case r.URL.Path == "/api/wallpapers" || r.URL.Path == "/api/wallpapers/file":
		s.wallpapers(w, r, session)
	case r.URL.Path == "/api/upload" && r.Method == "POST":
		s.upload(w, r, session)
	case strings.HasPrefix(r.URL.Path, "/api/preview/") && (r.Method == "GET" || r.Method == "HEAD"):
		s.preview(w, r, session)
	case r.URL.Path == "/api/download" && r.Method == "GET":
		s.download(w, r, session)
	case r.URL.Path == "/api/download-archive" && (r.Method == "POST" || r.Method == "GET" || r.Method == "DELETE"):
		s.archiveOperation(w, r, session)
	case r.URL.Path == "/api/terminals" && r.Method == "GET":
		values, err := s.Terminals.ArchiveInventory(r.Context(), session.user)
		if err != nil {
			failure(w, 500, err)
			return
		}
		jsonResponse(w, 200, values)
	case r.URL.Path == "/api/terminals" && r.Method == "POST":
		var input struct {
			Directory string `json:"directory"`
			Name      string `json:"name"`
			Columns   int    `json:"columns"`
			Rows      int    `json:"rows"`
			Command   string `json:"command"`
		}
		if err := decode(w, r, &input); err != nil {
			failure(w, 400, err)
			return
		}
		// Keep creation ordered with saved colors and updates to retained terminals.
		defer s.lockSettings(session.user.UID)()
		settings, err := LoadSettings(ctx, session.user)
		if err != nil {
			failure(w, 500, err)
			return
		}
		background, foreground := settings.terminalColors()
		if input.Directory == "" {
			input.Directory = settings.defaultDirectory(session.user.Home)
		}
		if input.Name == "" {
			terminals, err := s.Terminals.ArchiveInventory(ctx, session.user)
			if err != nil {
				failure(w, 500, err)
				return
			}
			names := make(map[string]bool)
			for _, terminal := range terminals {
				if terminal.ClosedAt == nil {
					names[terminal.Name] = true
				}
			}
			catalog := i18n.Catalog{Texts: session.translations.Texts}
			for number := 1; number <= len(names)+1; number++ {
				input.Name = catalog.Text(i18n.Message{Key: "term.defaultName", Vars: i18n.Vars{"count": number}})
				if !names[input.Name] {
					break
				}
			}
		}
		value, err := s.Terminals.Create(session.user, input.Directory, input.Name, input.Columns, input.Rows, input.Command, background, foreground, settings.ShellCommand, settings.UseTuxeePrompt == nil || *settings.UseTuxeePrompt, session.translations.Language)
		if err != nil {
			failure(w, 400, err)
			return
		}
		jsonResponse(w, 201, value.Info())
	case strings.HasPrefix(r.URL.Path, "/api/terminals/"):
		s.terminalRoute(w, r, session)
	case r.URL.Path == "/api/tls" && r.Method == "GET":
		direct := r.TLS != nil && s.TLS != nil
		for name := range r.Header {
			name = strings.ToLower(name)
			if name == "forwarded" || name == "via" || strings.HasPrefix(name, "x-forwarded-") {
				direct = false
				break
			}
		}
		if direct {
			jsonResponse(w, 200, s.TLS.Status(r.TLS.ServerName))
			return
		}
		// A proxy's browser-facing certificate is not the backend certificate.
		source := "http"
		if r.TLS != nil {
			source = "https"
		}
		jsonResponse(w, 200, map[string]string{"source": source})
	case r.URL.Path == "/api/tls/ca" && r.Method == "GET" && s.TLS != nil:
		w.Header().Set("Content-Type", "application/x-pem-file")
		w.Header().Set("Content-Disposition", `attachment; filename="tuxee-local-ca.crt"`)
		w.Write(s.TLS.RootCertificate())
	default:
		failure(w, 404, i18n.New("backend.server.endpointNotFound"))
	}
}

// loginBodyTimeout bounds how long an anonymous client may take to send its credentials.
var loginBodyTimeout = 10 * time.Second

func (s *Server) signIn(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("X-Tuxee-Client") != "web" {
		failure(w, 403, i18n.New("backend.server.missingApplicationRequestHeader"))
		return
	}
	var input struct {
		Username  string `json:"username"`
		Password  string `json:"password"`
		Language  string `json:"language"`
		Challenge string `json:"challenge"`
		Code      string `json:"code"`
	}
	// Read the anonymous body under a deadline before taking a shared slot, so
	// stalled connections cannot hold file operations and logins.
	body := http.NewResponseController(w)
	_ = body.SetReadDeadline(time.Now().Add(loginBodyTimeout))
	if err := decode(w, r, &input, 8192); err != nil {
		// Keep the deadline: the server drains an unread body before replying.
		failure(w, 400, err)
		return
	}
	_ = body.SetReadDeadline(time.Time{})
	start := time.Now()
	select {
	case s.fileSlots <- struct{}{}:
	default:
		s.audit(r, "login.busy", nil, "", "file slots", "")
		loginFailure(w)
		return
	}
	policy, err := s.Network.LoadProtection()
	if err != nil {
		<-s.fileSlots
		s.auditInstance(r, "login.error", "", "login policy unavailable")
		loginFailure(w)
		return
	}
	if input.Challenge != "" {
		err := s.completeSecondFactor(w, r, input.Challenge, input.Code, policy)
		<-s.fileSlots
		if err != nil {
			if policy.DummyChallenges {
				waitLogin(r.Context(), start.Add(150*time.Millisecond))
			}
			failure(w, 401, err)
		}
		return
	}
	password := []byte(input.Password)
	input.Password = ""
	token := s.passwordLogin(w, r, input.Username, password, input.Language, policy)
	<-s.fileSlots
	if token != "" {
		// PAM commonly delays rejected passwords. Pad both challenge paths without
		// holding a worker slot, an account lock or the session mutex.
		if policy.DummyChallenges {
			waitLogin(r.Context(), start.Add(3250*time.Millisecond))
		}
		jsonResponse(w, 200, map[string]string{"challenge": token})
	}
}

func waitLogin(ctx context.Context, until time.Time) {
	select {
	case <-ctx.Done():
	case <-time.After(time.Until(until)):
	}
}

func loginFailure(w http.ResponseWriter) {
	failure(w, http.StatusUnauthorized, i18n.New("app.signInFailed"))
}

func (s *Server) passwordLogin(w http.ResponseWriter, r *http.Request, name string, password []byte, language string, policy security.LoginProtection) string {
	user, err := s.Gate.Authenticate(r.Context(), s.clientIP(r), name, password, policy.PasswordAttempts)
	proved := err == nil
	if !proved {
		key := i18n.Describe(err).Key
		switch key {
		case "backend.identity.loginAttemptLimit":
			s.audit(r, "login.limited", nil, name, "password rate limit", "")
			if policy.ShowTimeouts {
				failure(w, 401, err)
				return ""
			}
			loginFailure(w)
			return ""
		case "backend.identity.authenticationIsBusyTryAgainShortly":
			s.audit(r, "login.busy", nil, name, "authentication slots", "")
			loginFailure(w)
			return ""
		case "backend.identity.invalidCredentials":
			s.audit(r, "login.failed", nil, name, "invalid input", "")
			loginFailure(w)
			return ""
		}
		// Resolve only worker credentials, never a login identity. Audit the
		// first step even if the client abandons the code prompt.
		reason, counter := "password", countFailedLogins
		if errors.Is(err, identity.ErrAccountPolicy) || key == "backend.identity.accountHasNoLoginShell" {
			reason, counter = "account policy", ""
		}
		user, err = identity.LookupAccount(name)
		if err != nil {
			reason = "account lookup failed"
			if i18n.Describe(err).Key == "backend.identity.accountNotFound" {
				reason = "unknown account"
			}
			s.auditInstance(r, "login.failed", name, reason)
			if policy.DummyChallenges {
				return randomToken()
			}
			loginFailure(w)
			return ""
		}
		s.audit(r, "login.failed", nil, name, reason, counter)
		if !policy.DummyChallenges {
			loginFailure(w)
			return ""
		}
	}
	unlock := s.lockFactor(user.UID)
	defer unlock()
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	result, err := files.Run(ctx, user, files.Request{Operation: "security-status"})
	if err != nil || result.Security == nil {
		s.audit(r, "login.error", nil, name, "factor status unavailable", "")
		if policy.DummyChallenges {
			return randomToken()
		}
		loginFailure(w)
		return ""
	}
	if !proved {
		// Dummy tokens never enter the pending map, displace real challenges,
		// invoke factor verification or change a user's cooldown.
		if result.Security.Enabled {
			return randomToken()
		}
		loginFailure(w)
		return ""
	}
	if result.Security.Enabled {
		s.audit(r, "login.password", &user, "", "second factor required", "")
		return s.beginSecondFactor(r, user, language, policy)
	}
	s.issueLogin(w, r, ctx, user, language)
	return ""
}

func (s *Server) issueLogin(w http.ResponseWriter, r *http.Request, settingsCtx context.Context, user identity.User, language string) {
	if s.Network != nil && !s.networkAdmission(w, r) {
		return
	}
	s.Terminals.RegisterArchiveUser(user)
	s.Terminals.RecoverHistory(user)
	// Keep sign-in and /reset available when settings cannot be loaded.
	settings, _ := LoadSettings(settingsCtx, user)
	var inactivity loginInactivity
	if saved, err := files.Run(settingsCtx, user, files.Request{Operation: "login-inactivity-load"}); err == nil {
		_ = json.Unmarshal(saved.Settings, &inactivity)
	}
	token := randomToken()
	ctx, cancel := context.WithCancel(context.Background())
	now := time.Now()
	session := &login{id: randomToken(), user: user, csrf: randomToken(), created: now, expires: loginExpiry(now, settings.LoginExpiryDays), ctx: ctx, cancel: cancel, clientIP: s.clientIP(r), agent: strings.ToValidUTF8(r.UserAgent(), "\uFFFD")}
	session.inactivityMinutes, session.lastActivity = inactivity.Minutes, now
	if len(session.agent) > 256 {
		session.agent = strings.ToValidUTF8(session.agent[:256], "")
	}
	s.Translations.Refresh()
	session.translations = s.Translations.Bundle(language, s.languageCookie)
	s.mu.Lock()
	if s.closed.Load() {
		s.mu.Unlock()
		cancel()
		failure(w, http.StatusServiceUnavailable, i18n.New("backend.server.serverRestarting"))
		return
	}
	if len(s.logins) >= 1024 {
		s.mu.Unlock()
		cancel()
		failure(w, 503, i18n.New("backend.server.tooManyActiveLoginSessions"))
		return
	}
	if old, err := r.Cookie(s.cookieName); err == nil {
		key := sha256.Sum256([]byte(old.Value))
		if oldSession := s.logins[key]; oldSession != nil {
			oldSession.cancel()
			delete(s.logins, key)
		}
	}
	s.logins[sha256.Sum256([]byte(token))] = session
	s.mu.Unlock()
	s.audit(r, "login.succeeded", &user, "", "", "")
	s.setLoginCookie(w, r, token, session.expires)
	jsonResponse(w, 200, map[string]any{"user": user, "csrf": session.csrf})
}

func (s *Server) fileSlot(w http.ResponseWriter) bool {
	select {
	case s.fileSlots <- struct{}{}:
		return true
	default:
		failure(w, 429, i18n.New("backend.server.fileOperationsAreBusyTryAgainShortly"))
		return false
	}
}
func (s *Server) fileOperation(w http.ResponseWriter, r *http.Request, session *login) {
	var input files.Request
	if err := decode(w, r, &input, 8<<20); err != nil {
		failure(w, 400, err)
		return
	}
	switch input.Operation {
	case "list", "stat", "mkdir", "delete", "trash", "trash-list", "trash-restore", "trash-delete", "trash-empty", "chmod", "permissions", "rename", "copy", "move", "read", "write", "archive-formats", "compress", "extract":
	case "editor-open", "editor-load", "editor-read", "editor-checkpoint", "editor-save", "editor-close":
		defer s.lockSettings(session.user.UID)()
		settings, err := LoadSettings(r.Context(), session.user)
		if err != nil {
			failure(w, 500, err)
			return
		}
		found := false
		for _, ws := range settings.Workspaces {
			for _, panel := range ws.Panels {
				if panel.Kind == "files" && panel.ID == input.EditorID {
					found = true
				}
			}
		}
		if !found {
			failure(w, 404, os.ErrNotExist)
			return
		}
		input.Instance = s.instanceID
	default:
		failure(w, 400, i18n.New("backend.server.invalidFileOperation"))
		return
	}
	if !s.fileSlot(w) {
		return
	}
	defer func() { <-s.fileSlots }()
	response, err := files.Run(r.Context(), session.user, input)
	if err != nil {
		if input.Operation == "editor-save" && i18n.Describe(err).Key == "backend.files.fileChangedReopenItBeforeEditing" {
			failure(w, http.StatusConflict, err)
			return
		}
		failure(w, 400, err)
		return
	}
	jsonResponse(w, 200, response)
}

const maxUploadBytes = 1 << 40

func (s *Server) upload(w http.ResponseWriter, r *http.Request, session *login) {
	size, err := strconv.ParseInt(r.Header.Get("X-Tuxee-Size"), 10, 64)
	if err != nil || size < 0 || size > maxUploadBytes {
		failure(w, 400, i18n.New("backend.server.uploadSizeLimit", i18n.Vars{"maxTiB": float64(maxUploadBytes) / (1 << 40)}))
		return
	}
	if !s.fileSlot(w) {
		return
	}
	defer func() { <-s.fileSlots }()
	r.Body = http.MaxBytesReader(w, r.Body, size+1)
	process, err := files.Start(r.Context(), session.user, files.Request{Operation: "upload", Path: r.URL.Query().Get("path"), Size: size, Unique: r.URL.Query().Get("unique") == "true"}, r.Body)
	if err != nil {
		failure(w, 400, err)
		return
	}
	defer process.Cancel()
	if err = process.Wait(); err != nil {
		failure(w, 400, err)
		return
	}
	jsonResponse(w, 200, process.Response)
}
func (s *Server) download(w http.ResponseWriter, r *http.Request, session *login) {
	if token := r.URL.Query().Get("archive"); token != "" {
		s.downloadArchive(w, r, session, token)
		return
	}
	if !s.fileSlot(w) {
		return
	}
	defer func() { <-s.fileSlots }()
	process, err := files.Start(r.Context(), session.user, files.Request{Operation: "download", Path: r.URL.Query().Get("path")}, nil)
	if err != nil {
		failure(w, 400, err)
		return
	}
	defer process.Cancel()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": filepath.Base(process.Response.Entry.Path)}))
	w.Header().Set("Content-Length", strconv.FormatInt(process.Response.Entry.Size, 10))
	_, _ = io.Copy(w, process.Reader)
	_ = process.Wait()
}

func ValidateOrigin(value string) error {
	if value == "" {
		return nil
	}
	u, err := url.Parse(value)
	if err != nil || u.Host == "" || u.Scheme != "http" && u.Scheme != "https" || u.User != nil || u.Path != "" && u.Path != "/" || u.RawQuery != "" || u.Fragment != "" {
		return i18n.New("backend.server.originMustBeAnHTTPSOriginWithoutAPath")
	}
	return nil
}

// Settings, terminal creation, editors and reset share one lock per Linux UID.
func (s *Server) lockSettings(uid uint32) func() {
	value, _ := s.settingsMu.LoadOrStore(uid, &sync.Mutex{})
	lock := value.(*sync.Mutex)
	lock.Lock()
	return lock.Unlock
}
