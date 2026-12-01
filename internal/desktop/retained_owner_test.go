package desktop

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"tuxee/internal/identity"
)

// The server runs as root: a display path redirected to a socket served by a
// different account must be refused instead of bridged.
func TestVNCBridgeRequiresTheTerminalOwnersSocket(t *testing.T) {
	path := filepath.Join(t.TempDir(), "vnc")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			conn.Close()
		}
	}()
	link := filepath.Join(t.TempDir(), "vnc")
	if err = os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	own := &Display{user: identity.User{UID: uint32(os.Geteuid())}, Address: link}
	conn, err := own.DialVNC(context.Background(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	other := &Display{user: identity.User{UID: uint32(os.Geteuid()) + 1}, Address: link}
	if _, err = other.DialVNC(context.Background(), time.Second); !errors.Is(err, os.ErrPermission) {
		t.Fatal("bridged a socket served by another account:", err)
	}
}
