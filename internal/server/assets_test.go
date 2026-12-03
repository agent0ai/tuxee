package server

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"html"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"tuxee/web"
)

func assetRequest(t *testing.T, s *Server, method, path string) *http.Request {
	t.Helper()
	if s.logins[sha256.Sum256([]byte("asset-token"))] == nil {
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		s.logins[sha256.Sum256([]byte("asset-token"))] = &login{ctx: ctx, cancel: cancel, expires: time.Now().Add(time.Hour), translations: s.Translations.Bundle("en", s.languageCookie)}
	}
	request := httptest.NewRequest(method, "http://tuxee.test"+path, nil)
	request.AddCookie(&http.Cookie{Name: s.cookieName, Value: "asset-token"})
	return request
}

func TestSelfContainedIndexAndCSP(t *testing.T) {
	for _, authenticated := range []bool{false, true} {
		t.Run(fmt.Sprint(authenticated), func(t *testing.T) {
			testSelfContainedIndexAndCSP(t, authenticated)
		})
	}
}
func testSelfContainedIndexAndCSP(t *testing.T, authenticated bool) {
	s := New("test-instance", nil, nil, nil, "", web.Assets())
	s.Version = "0.2.1"
	request := httptest.NewRequest("GET", "https://tuxee.test/", nil)
	if authenticated {
		request = assetRequest(t, s, "GET", "/")
	}
	plain := httptest.NewRecorder()
	s.ServeHTTP(plain, request)
	if plain.Code != 200 {
		t.Fatal(plain.Code)
	}
	html := plain.Body.String()
	if strings.Contains(html, `<script src=`) || strings.Contains(html, `rel="stylesheet"`) {
		t.Fatal("index still depends on separate script/style requests")
	}
	start := strings.Index(html, `<script type="module">`)
	if start < 0 {
		t.Fatal("missing inline script")
	}
	script := strings.SplitN(html[start+len(`<script type="module">`):], "</script>", 2)[0]
	hash := sha256.Sum256([]byte(script))
	if !strings.Contains(plain.Header().Get("Content-Security-Policy"), "'sha256-"+base64.StdEncoding.EncodeToString(hash[:])+"'") {
		t.Fatal("CSP does not match the built script")
	}
	request.Header.Set("Accept-Encoding", "gzip")
	compressed := httptest.NewRecorder()
	s.ServeHTTP(compressed, request)
	if compressed.Header().Get("Content-Encoding") != "gzip" {
		t.Fatal("gzip negotiation failed")
	}
	reader, err := gzip.NewReader(compressed.Body)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	data, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(data, plain.Body.Bytes()) {
		t.Fatal("compressed asset differs from source")
	}
}

func TestAuthenticatedAssetCaching(t *testing.T) {
	assets := web.Assets()
	s := New("test-instance", nil, nil, nil, "", assets)
	index, err := fs.ReadFile(assets, "index.html")
	if err != nil {
		t.Fatal(err)
	}
	logos, err := fs.Glob(assets, "assets/tuxee-logo-*.webp")
	if err != nil || len(logos) != 4 {
		t.Fatalf("expected a shared emblem, the light vertical and light/dark horizontal logos (the dark vertical ships once as login-logo.webp), got %v: %v", logos, err)
	}
	for _, name := range logos {
		if !regexp.MustCompile(`^assets/tuxee-logo-[a-z-]+-[A-Z0-9]{8}\.webp$`).MatchString(name) {
			t.Fatalf("logo filename lacks a content hash: %s", name)
		}
		data, err := fs.ReadFile(assets, name)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Contains(index, []byte("/"+name)) || bytes.Contains(index, []byte(base64.StdEncoding.EncodeToString(data))) {
			t.Fatalf("logo must be referenced by URL, not embedded: %s", name)
		}
		for _, method := range []string{"GET", "HEAD"} {
			response := httptest.NewRecorder()
			s.ServeHTTP(response, assetRequest(t, s, method, "/"+name))
			if response.Code != 200 || response.Header().Get("Content-Type") != "image/webp" || response.Header().Get("Cache-Control") != "private, max-age=31536000, immutable" {
				t.Fatalf("authenticated logo cache policy differs: %s %d %v", name, response.Code, response.Header())
			}
			if method == "GET" && !bytes.Equal(response.Body.Bytes(), data) {
				t.Fatalf("logo response differs from the build: %s", name)
			}
		}
	}
	for _, path := range []string{"/", "/index.html", "/favicon.png", "/social-preview.jpg", "/sw.js"} {
		response := httptest.NewRecorder()
		s.ServeHTTP(response, assetRequest(t, s, "GET", path))
		cache := "no-cache"
		if path == "/sw.js" {
			cache = "private, no-cache"
		}
		if path == "/" || path == "/index.html" {
			cache = "private, no-store"
		}
		if response.Code != 200 || response.Header().Get("Cache-Control") != cache {
			t.Fatalf("unversioned resource must revalidate: %s %d %v", path, response.Code, response.Header())
		}
	}
	for _, path := range []string{"/assets/", "/assets/missing-AAAAAAAA.webp", "/assets/../favicon.png"} {
		response := httptest.NewRecorder()
		s.ServeHTTP(response, assetRequest(t, s, "GET", path))
		if strings.Contains(response.Header().Get("Cache-Control"), "immutable") {
			t.Fatalf("only existing generated files may be immutable: %s", path)
		}
	}
}

func TestBrandingOrigin(t *testing.T) {
	for _, test := range []struct{ request, origin, expected string }{
		{"http://local.test:8080/?workspace=private", "", "http://local.test:8080"},
		{"https://local.test/", "", "https://local.test"},
		{"http://internal.test/", "https://public.test", "https://public.test"},
	} {
		s := New("test-instance", nil, nil, nil, test.origin, web.Assets())
		request := httptest.NewRequest("GET", test.request, nil)
		request.Header.Set("X-Forwarded-Host", "untrusted.test")
		response := httptest.NewRecorder()
		s.ServeHTTP(response, request)
		for _, tag := range []string{
			`property="og:url" content="` + test.expected + `/"`,
			`property="og:image" content="` + test.expected + `/social-preview.jpg"`,
			`name="twitter:image" content="` + test.expected + `/social-preview.jpg"`,
		} {
			if !strings.Contains(response.Body.String(), tag) {
				t.Fatalf("missing absolute branding URL %s", tag)
			}
		}
		if strings.Contains(response.Body.String(), "{{origin}}") || strings.Contains(response.Body.String(), "workspace=private") || strings.Contains(response.Body.String(), "untrusted.test") {
			t.Fatal("metadata leaked request state or used forwarded headers")
		}
	}
	s := New("test-instance", nil, nil, nil, "", web.Assets())
	request := httptest.NewRequest("GET", "http://local.test/", nil)
	request.Host = `local.test"><script>injected</script>`
	response := httptest.NewRecorder()
	s.ServeHTTP(response, request)
	if strings.Contains(response.Body.String(), "<script>injected</script>") || !strings.Contains(response.Body.String(), "&lt;script&gt;injected&lt;/script&gt;") {
		t.Fatal("origin must be escaped as HTML attribute text")
	}
}

func TestBrandingPrefix(t *testing.T) {
	for _, test := range []struct{ prefix, suffix string }{
		{"", ""}, {"/", ""}, {"/tuxee", "/tuxee"}, {"/tuxee/", "/tuxee"},
		{"/tools/tuxee", "/tools/tuxee"}, {"/my%20tools/tuxee", "/my%20tools/tuxee"},
		{"tuxee", ""}, {"https://evil.test/tuxee", ""}, {"//evil.test", ""},
		{"/../tuxee", ""}, {"/tools/../tuxee", ""}, {"/tools//tuxee", ""},
		{"/%2e%2e/tuxee", ""}, {"/%2fhost", ""}, {"/tuxee?x=y", ""}, {"/tuxee#", ""},
		{"/tuxee,/other", ""}, {"/tuxee\\other", ""}, {"/tuxee%5cother", ""},
		{"/tuxee%0d%0aX-Test:yes", ""}, {"/bad%xx", ""},
	} {
		for _, authenticated := range []bool{false, true} {
			s := New("test-instance", nil, nil, nil, "", web.Assets())
			r := httptest.NewRequest("GET", "http://tuxee.test/index.html", nil)
			if authenticated {
				r = assetRequest(t, s, "GET", "/index.html")
			}
			r.Header.Set("X-Forwarded-Prefix", test.prefix)
			response := httptest.NewRecorder()
			s.ServeHTTP(response, r)
			for _, tag := range []string{
				`property="og:url" content="http://tuxee.test` + test.suffix + `/"`,
				`property="og:image" content="http://tuxee.test` + test.suffix + `/social-preview.jpg"`,
				`name="twitter:image" content="http://tuxee.test` + test.suffix + `/social-preview.jpg"`,
			} {
				if response.Code != 200 || !strings.Contains(response.Body.String(), tag) {
					t.Fatalf("prefix %q, authenticated %v: missing %s", test.prefix, authenticated, tag)
				}
			}
			if s.origin(r) != "http://tuxee.test" {
				t.Fatal("metadata prefix changed the security origin")
			}
			r.Header.Set("Origin", "http://tuxee.test")
			if !s.allowedOrigin(r) {
				t.Fatal("metadata prefix rejected the real origin")
			}
			r.Header.Set("Origin", "https://evil.test")
			if s.allowedOrigin(r) {
				t.Fatal("metadata prefix admitted a foreign origin")
			}
		}
	}
}

func TestAuthenticatedServerIdentity(t *testing.T) {
	hostname, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	for _, version := range []string{"0.0.0", "0.2.1", `test"><script>injected</script>{{origin}}`} {
		for _, path := range []string{"/", "/index.html"} {
			s := New("test-instance", nil, nil, nil, "", web.Assets())
			s.Version = version
			response := httptest.NewRecorder()
			s.ServeHTTP(response, assetRequest(t, s, "GET", path))
			if response.Code != 200 {
				t.Fatal(response.Code)
			}
			for _, tag := range []string{
				`<title>Tuxee ` + html.EscapeString(hostname) + `</title>`,
				`name="tuxee-hostname" content="` + html.EscapeString(hostname) + `"`,
				`name="tuxee-version" content="` + html.EscapeString(version) + `"`,
			} {
				if !strings.Contains(response.Body.String(), tag) {
					t.Fatalf("missing authenticated server metadata %s", tag)
				}
			}
			if strings.Contains(response.Body.String(), "<script>injected</script>") {
				t.Fatal("server metadata must be escaped as HTML")
			}
		}
	}
}
