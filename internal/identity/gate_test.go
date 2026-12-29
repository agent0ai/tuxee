package identity

import (
	"context"
	"testing"
	"time"
)

func TestGateBoundsAndClearsRejectedPasswords(t *testing.T) {
	gate := NewGate("login")
	gate.peers["peer"] = attempts{count: 30, until: time.Now().Add(time.Minute)}
	password := []byte("transient")
	if _, err := gate.Authenticate(context.Background(), "peer", "test", password, 30); err == nil {
		t.Fatal("admitted rate-limited login")
	}
	for _, value := range password {
		if value != 0 {
			t.Fatal("retained password bytes")
		}
	}
	for i := 0; i < cap(gate.slots); i++ {
		gate.slots <- struct{}{}
	}
	if _, err := gate.Authenticate(context.Background(), "different-peer", "test", []byte("transient"), 30); err == nil {
		t.Fatal("admitted login beyond concurrency bound")
	}
}

func TestGatePeerWindow(t *testing.T) {
	gate := NewGate("login")
	start := time.Now()
	for range 30 {
		if err := gate.admit("peer", start, 30); err != nil {
			t.Fatal(err)
		}
	}
	if gate.admit("peer", start.Add(59*time.Second), 30) == nil {
		t.Fatal("31st attempt admitted")
	}
	if gate.admit("other", start, 30) != nil {
		t.Fatal("another IP was blocked")
	}
	if gate.admit("peer", start.Add(time.Minute), 30) != nil {
		t.Fatal("block outlived window")
	}
}
