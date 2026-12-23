package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestShutdownPreconnect(t *testing.T) {
	for _, protocol := range []string{"http", "https", "h2"} {
		t.Run(protocol, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			entered, release := make(chan struct{}), make(chan struct{})
			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				close(entered)
				select {
				case <-release:
					io.WriteString(w, r.Proto)
				case <-ctx.Done():
				}
			}))
			closePreconnectsOnShutdown(srv.Config)
			accepted := make(chan struct{}, 2)
			hook := srv.Config.ConnState
			srv.Config.ConnState = func(c net.Conn, state http.ConnState) {
				hook(c, state)
				if state == http.StateNew {
					accepted <- struct{}{}
				}
			}
			if protocol == "http" {
				srv.Start()
			} else {
				srv.EnableHTTP2 = protocol == "h2"
				srv.StartTLS()
			}
			defer srv.Close()
			idle, err := net.DialTimeout("tcp", srv.Listener.Addr().String(), time.Second)
			if err != nil {
				t.Fatal(err)
			}
			defer idle.Close()
			select {
			case <-accepted:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			done := make(chan string, 1)
			go func() {
				resp, err := srv.Client().Get(srv.URL)
				if err != nil {
					done <- err.Error()
					return
				}
				defer resp.Body.Close()
				body, err := io.ReadAll(resp.Body)
				if err != nil {
					done <- err.Error()
					return
				}
				done <- string(body)
			}()
			select {
			case <-entered:
			case msg := <-done:
				t.Fatal(msg)
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			stopped := make(chan error, 1)
			go func() { stopped <- srv.Config.Shutdown(ctx) }()
			idle.SetReadDeadline(time.Now().Add(time.Second))
			if _, err := idle.Read(make([]byte, 1)); err != io.EOF {
				t.Errorf("idle preconnection: %v", err)
			}
			select {
			case err := <-stopped:
				t.Fatalf("did not drain active request: %v", err)
			default:
			}
			close(release)
			want := "HTTP/1.1"
			if protocol == "h2" {
				want = "HTTP/2.0"
			}
			if got := <-done; got != want {
				t.Fatalf("active response: %q", got)
			}
			if err := <-stopped; err != nil {
				t.Fatal(err)
			}
		})
	}
}
