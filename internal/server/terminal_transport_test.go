package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/sys/unix"
	"tuxee/internal/identity"
	"tuxee/internal/terminal"
)

type countedTerminalConn struct {
	net.Conn
	bytes atomic.Int64
}

func (c *countedTerminalConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.bytes.Add(int64(n))
	return n, err
}

func terminalFixture(t *testing.T, command string) (*Server, *terminal.Session, string) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("real PTY requires root")
	}
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	manager := terminal.NewManager()
	t.Cleanup(manager.Close)
	session, err := manager.Create(user, t.TempDir(), "transport", 80, 24, command, "", "", user.Shell, false, "en")
	if err != nil {
		t.Fatal(err)
	}
	server := New("test-instance", nil, manager, nil, "", fstest.MapFS{})
	httpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		server.terminalRoute(w, r, &login{user: user})
	}))
	t.Cleanup(httpServer.Close)
	return server, session, httpServer.URL + "/api/terminals/" + session.Info().ID + "/ws"
}

func readTerminalFrame(ctx context.Context, c *websocket.Conn) (terminal.Event, uint64, error) {
	kind, data, err := c.Read(ctx)
	if err != nil {
		return terminal.Event{}, 0, err
	}
	if kind == websocket.MessageBinary {
		if len(data) < 9 {
			return terminal.Event{}, 0, errors.New("invalid binary terminal frame")
		}
		return terminal.Event{Type: "data", Data: data[8:]}, binary.BigEndian.Uint64(data), nil
	}
	var event struct {
		terminal.Event
		Sequence uint64 `json:"sequence"`
	}
	err = json.Unmarshal(data, &event)
	return event.Event, event.Sequence, err
}

func terminalAck(ctx context.Context, c *websocket.Conn, sequence uint64) error {
	data, _ := json.Marshal(map[string]any{"type": "rendered", "sequence": sequence})
	return c.Write(ctx, websocket.MessageText, data)
}

func TestTerminalViewerIDValidation(t *testing.T) {
	_, _, address := terminalFixture(t, "")
	for _, viewer := range []string{"short", strings.Repeat("g", 32), strings.Repeat("a", 33)} {
		req, err := http.NewRequest("GET", address+"?viewer="+viewer, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", "http://localhost")
		response, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		response.Body.Close()
		if response.StatusCode != http.StatusBadRequest {
			t.Fatalf("viewer %q: status %d", viewer, response.StatusCode)
		}
	}
}

func TestTerminalViewerReplacesUnacknowledgedSnapshot(t *testing.T) {
	_, _, address := terminalFixture(t, "")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	first := dialTerminal(t, ctx, address+"?viewer="+strings.Repeat("a", 32))
	defer first.CloseNow()
	if event, _, err := readTerminalFrame(ctx, first); err != nil || !event.Control {
		t.Fatalf("first snapshot: control=%v, error=%v", event.Control, err)
	}
	other := dialTerminal(t, ctx, address+"?viewer="+strings.Repeat("b", 32))
	defer other.CloseNow()
	if event, _, err := readTerminalFrame(ctx, other); err != nil || event.Control {
		t.Fatalf("other snapshot: control=%v, error=%v", event.Control, err)
	}
	replacement := dialTerminal(t, ctx, address+"?viewer="+strings.Repeat("a", 32))
	defer replacement.CloseNow()
	if event, _, err := readTerminalFrame(ctx, replacement); err != nil || !event.Control {
		t.Fatalf("replacement snapshot: control=%v, error=%v", event.Control, err)
	}
}

func waitTerminalViewport(t *testing.T, ctx context.Context, session *terminal.Session, address string) {
	t.Helper()
	// A viewer attached during the 5,000-line burst can legitimately exhaust
	// its event queue. Wait for the writer first, then verify the PTY drained
	// through the marker using an independent viewer.
	seeded := session.Info().Directory + "/seeded"
	for {
		if _, err := os.Stat(seeded); err == nil {
			break
		} else if !os.IsNotExist(err) {
			t.Fatal(err)
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
	observer := dialTerminal(t, ctx, address+"?rows=1")
	defer observer.CloseNow()
	var seen []byte
	for !bytes.Contains(seen, []byte("VISIBLE")) {
		_, frame, err := observer.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		seq := uint64(1)
		if bytes.HasPrefix(frame, []byte("TXR1")) {
			seen = append(seen, frame...)
		} else {
			if len(frame) < 9 {
				t.Fatal("short output")
			}
			seq = binary.BigEndian.Uint64(frame)
			seen = append(seen, frame[8:]...)
		}
		if err := terminalAck(ctx, observer, seq); err != nil {
			t.Fatal(err)
		}
	}
	observer.CloseNow()
	for session.Info().Attached != 0 {
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
}

func TestTerminalProgressiveRecovery(t *testing.T) {
	_, session, address := terminalFixture(t, `printf 'row%05d\n' {1..5000}; printf 'VISIBLE\n'; : > seeded; read -r line; printf 'LIVE:%s\n' "$line"; exec sleep 60`)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	waitTerminalViewport(t, ctx, session, address)
	url := address + "?rows=2&viewer=" + strings.Repeat("d", 32)
	visible := func() *websocket.Conn {
		c := dialTerminal(t, ctx, url)
		kind, frame, err := c.Read(ctx)
		if err != nil || kind != websocket.MessageBinary || !bytes.HasPrefix(frame, []byte("TXR2")) || !bytes.Contains(frame, []byte("VISIBLE")) || bytes.Contains(frame, []byte("row00050")) {
			t.Fatal("invalid viewport", err)
		}
		return c
	}
	stale := visible()
	defer stale.CloseNow()
	c := visible() // Replace before ACK, with unread history.
	defer c.CloseNow()
	if err := terminalAck(ctx, c, 1); err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx, websocket.MessageBinary, []byte("early\n")); err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","columns":95,"rows":28}`)); err != nil {
		t.Fatal(err)
	}
	var live []byte
	var history, resized bool
	for !resized || !bytes.Contains(live, []byte("LIVE:early")) {
		kind, frame, err := c.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if kind == websocket.MessageBinary && !history {
			if !bytes.HasPrefix(frame, []byte("TXH2")) || !bytes.Contains(frame, []byte("row00050")) {
				t.Fatal("history order")
			}
			history = true
			if err := terminalAck(ctx, c, 2); err != nil {
				t.Fatal(err)
			}
		} else if kind == websocket.MessageBinary {
			if len(frame) < 9 || binary.BigEndian.Uint64(frame) < 3 {
				t.Fatal("bad live sequence")
			}
			live = append(live, frame[8:]...)
		} else {
			var event terminal.Event
			if err := json.Unmarshal(frame, &event); err != nil || event.Type == "error" {
				t.Fatal("control failure", err)
			}
			if event.Type == "resize" {
				if !history {
					t.Fatal("early resize")
				}
				resized = true
			}
		}
	}
}

func TestTerminalThroughput(t *testing.T) {
	if os.Getenv("TUXEE_TERMINAL_BENCHMARK") == "" {
		t.Skip("opt-in transport benchmark")
	}
	for _, delay := range []time.Duration{0, 25 * time.Millisecond} {
		t.Run(delay.String(), func(t *testing.T) {
			_, _, address := terminalFixture(t, "read -r; head -c 262144 /dev/zero | tr '\\0' x; printf '\\nBENCH_DONE\\n'; exec sleep 60")
			ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
			defer cancel()
			var wire *countedTerminalConn
			client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				c, err := (&net.Dialer{}).DialContext(ctx, network, address)
				wire = &countedTerminalConn{Conn: c}
				return wire, err
			}}}
			c, response, err := websocket.Dial(ctx, strings.Replace(address, "http:", "ws:", 1), &websocket.DialOptions{HTTPClient: client, HTTPHeader: http.Header{"Origin": {"http://localhost"}}, CompressionMode: websocket.CompressionNoContextTakeover})
			if err != nil {
				t.Fatal(err)
			}
			defer c.CloseNow()
			c.SetReadLimit(65 << 20)
			event, sequence, err := readTerminalFrame(ctx, c)
			if err != nil || event.Type != "snapshot" {
				t.Fatalf("snapshot: %s %v", event.Type, err)
			}
			t.Logf("initial snapshot: %d JSON bytes, %d wire bytes, compression %q", len(event.Snapshot), wire.bytes.Load(), response.Header.Get("Sec-WebSocket-Extensions"))
			if err := terminalAck(ctx, c, sequence); err != nil {
				t.Fatal(err)
			}
			started := time.Now()
			if err := c.Write(ctx, websocket.MessageBinary, []byte("\n")); err != nil {
				t.Fatal(err)
			}
			var output []byte
			type delayedAck struct {
				sequence uint64
				due      time.Time
			}
			acks := make(chan delayedAck, 512)
			var workers sync.WaitGroup
			workers.Go(func() {
				for ack := range acks {
					time.Sleep(time.Until(ack.due))
					_ = terminalAck(ctx, c, ack.sequence)
				}
			})
			defer func() { close(acks); cancel(); workers.Wait() }()
			for !bytes.Contains(output, []byte("BENCH_DONE")) {
				event, sequence, err = readTerminalFrame(ctx, c)
				if err != nil {
					t.Fatal(err)
				}
				output = append(output, event.Data...)
				if sequence != 0 {
					acks <- delayedAck{sequence, time.Now().Add(delay)}
				}
			}
			if bytes.Count(output, []byte("x")) != 262144 {
				t.Fatal("output bytes changed")
			}
			t.Logf("256 KiB, delayed acknowledgements %s: %s", delay, time.Since(started))
		})
	}
}

func dialTerminal(t *testing.T, ctx context.Context, address string) *websocket.Conn {
	t.Helper()
	c, _, err := websocket.Dial(ctx, strings.Replace(address, "http:", "ws:", 1), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"http://localhost"}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	c.SetReadLimit(65 << 20)
	return c
}

func TestTerminalProbe(t *testing.T) {
	_, session, address := terminalFixture(t, "exec sleep 60")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for _, ready := range []bool{false, true} {
		c := dialTerminal(t, ctx, address)
		_, sequence, err := readTerminalFrame(ctx, c)
		if err != nil {
			t.Fatal(err)
		}
		if ready {
			if err := terminalAck(ctx, c, sequence); err != nil {
				t.Fatal(err)
			}
		}
		nonce := strings.Repeat("a", 32)
		if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"ping","nonce":"`+nonce+`"}`)); err != nil {
			t.Fatal(err)
		}
		for {
			kind, data, err := c.Read(ctx)
			if err != nil {
				t.Fatal(err)
			}
			if kind != websocket.MessageText {
				continue
			}
			var value map[string]any
			if err := json.Unmarshal(data, &value); err != nil {
				t.Fatal(err)
			}
			if value["type"] != "pong" {
				continue
			}
			if len(value) != 2 || value["nonce"] != nonce {
				t.Fatalf("unexpected probe reply: %s", data)
			}
			break
		}
		c.CloseNow()
	}
	if session.Info().Exited {
		t.Fatal("probe ended the terminal")
	}
}

func TestTerminalProtocolRejectsInvalidInput(t *testing.T) {
	for _, tc := range []struct {
		name  string
		kind  websocket.MessageType
		data  string
		ready bool
	}{
		{"before-recovery", websocket.MessageBinary, "x", false},
		{"early-resize", websocket.MessageText, `{"type":"resize","columns":80,"rows":24}`, false},
		{"empty-input", websocket.MessageBinary, "", true},
		{"future-ack", websocket.MessageText, `{"type":"rendered","sequence":999}`, true},
		{"repeated-ack", websocket.MessageText, `{"type":"rendered","sequence":1}`, true},
		{"zero-ack", websocket.MessageText, `{"type":"rendered","sequence":0}`, true},
		{"invalid-size", websocket.MessageText, `{"type":"resize","columns":501,"rows":24}`, true},
		{"invalid-json", websocket.MessageText, `{`, true},
		{"missing-probe-nonce", websocket.MessageText, `{"type":"ping"}`, true},
		{"invalid-probe-nonce", websocket.MessageText, `{"type":"ping","nonce":"zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"}`, true},
		{"unknown-control", websocket.MessageText, `{"type":"unknown"}`, true},
		{"oversized-control", websocket.MessageText, strings.Repeat(" ", 4097), true},
		{"oversized-input", websocket.MessageBinary, strings.Repeat("x", 65537), true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, session, address := terminalFixture(t, "exec sleep 60")
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			c := dialTerminal(t, ctx, address)
			first, sequence, err := readTerminalFrame(ctx, c)
			if err != nil || first.Type != "snapshot" || sequence != 1 {
				t.Fatalf("initial snapshot: %s %d %v", first.Type, sequence, err)
			}
			if tc.ready {
				if err := terminalAck(ctx, c, sequence); err != nil {
					t.Fatal(err)
				}
			}
			if err := c.Write(ctx, tc.kind, []byte(tc.data)); err != nil {
				t.Fatal(err)
			}
			for {
				if _, _, err := readTerminalFrame(ctx, c); err != nil {
					break
				}
			}
			if ctx.Err() != nil {
				t.Fatal("invalid input did not disconnect the view")
			}
			if session.Info().Exited {
				t.Fatal("invalid view terminated the retained PTY")
			}
		})
	}
}

func TestTerminalOutputWindow(t *testing.T) {
	_, session, address := terminalFixture(t, "read -r; head -c 300000 /dev/zero; printf '\\nWINDOW_DONE\\n'; exec sleep 60")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := dialTerminal(t, ctx, address)
	first, sequence, err := readTerminalFrame(ctx, c)
	if err != nil || first.Type != "snapshot" {
		t.Fatal("snapshot", err)
	}
	if err := terminalAck(ctx, c, sequence); err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx, websocket.MessageBinary, []byte("\n")); err != nil {
		t.Fatal(err)
	}
	type frame struct {
		event terminal.Event
		seq   uint64
		err   error
	}
	frames := make(chan frame)
	go func() {
		for {
			event, seq, err := readTerminalFrame(ctx, c)
			select {
			case frames <- frame{event, seq, err}:
			case <-ctx.Done():
				return
			}
			if err != nil {
				return
			}
		}
	}()
	var output []byte
	count, size := 0, 0
	stalled := false
	for !stalled {
		select {
		case next := <-frames:
			if next.err != nil {
				t.Fatal(next.err)
			}
			if next.seq == 0 {
				continue
			}
			if next.seq != sequence+1 {
				t.Fatal("nonconsecutive output")
			}
			sequence = next.seq
			count++
			size += next.event.Bytes()
			output = append(output, next.event.Data...)
		case <-time.After(time.Second):
			stalled = true
		}
	}
	if count < 2 || count > 64 || size > 256<<10 || size < 128<<10 {
		t.Fatalf("unbounded or stop-and-wait output: %d frames, %d bytes", count, size)
	}
	if session.Info().Attached != 1 {
		t.Fatal("bounded output detached a healthy view")
	}
	if err := terminalAck(ctx, c, sequence); err != nil {
		t.Fatal(err)
	}
	for !bytes.Contains(output, []byte("WINDOW_DONE")) {
		next := <-frames
		if next.err != nil {
			t.Fatal(next.err)
		}
		output = append(output, next.event.Data...)
		if next.seq != 0 {
			if err := terminalAck(ctx, c, next.seq); err != nil {
				t.Fatal(err)
			}
		}
	}
	if bytes.Count(output, []byte{0}) != 300000 {
		t.Fatal("window lost or duplicated output")
	}
}

func TestTerminalBlockedInputStillDrainsOutput(t *testing.T) {
	// A shell read on the noncanonical PTY can discard queued bytes from the following input frame.
	_, _, address := terminalFixture(t, "read -r; stty -echo -icanon; printf READY; dd bs=1 count=1 of=/dev/null 2>/dev/null; head -c 300000 /dev/zero; dd bs=65536 count=1 iflag=fullblock of=/dev/null 2>/dev/null; printf INPUT_DONE; exec sleep 60")
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	c := dialTerminal(t, ctx, address)
	var output []byte
	readyAck := false
	for !readyAck || !bytes.Contains(output, []byte("READY")) {
		event, seq, err := readTerminalFrame(ctx, c)
		if err != nil {
			t.Fatal(err)
		}
		output = append(output, event.Data...)

		if seq != 0 {
			if err := terminalAck(ctx, c, seq); err != nil {
				t.Fatal(err)
			}
		}
		if event.Type == "snapshot" {
			if err := c.Write(ctx, websocket.MessageBinary, []byte("\n")); err != nil {
				t.Fatal(err)
			}
		}
		if event.Type == "ack" {
			readyAck = true
		}
	}
	output = nil
	if err := c.Write(ctx, websocket.MessageBinary, []byte("\n")); err != nil {
		t.Fatal(err)
	}
	inputSent, inputAck := false, false
	for !inputAck || !bytes.Contains(output, []byte("INPUT_DONE")) {
		event, seq, err := readTerminalFrame(ctx, c)
		if err != nil {
			t.Fatal(err)
		}
		output = append(output, event.Data...)
		if seq != 0 {
			if err := terminalAck(ctx, c, seq); err != nil {
				t.Fatal(err)
			}
		}
		if event.Type == "ack" {
			if inputSent {
				inputAck = true
			} else {
				inputSent = true
				if err := c.Write(ctx, websocket.MessageBinary, bytes.Repeat([]byte("y"), 65536)); err != nil {
					t.Fatal(err)
				}
			}
		}
	}
	if bytes.Count(output, []byte{0}) != 300000 {
		t.Fatal("output stalled behind a blocked PTY input write")
	}
}

func TestTerminalInputPipeline(t *testing.T) {
	for _, mode := range []string{"ordered", "frames", "bytes", "resize", "controls", "invalid-resize"} {
		t.Run(mode, func(t *testing.T) {
			command := "exec sleep 60"
			gate := t.TempDir() + "/drain"
			if mode == "resize" {
				command = "while [ ! -f '" + gate + "' ]; do sleep .02; done; dd bs=65536 count=1 iflag=fullblock of=/dev/null 2>/dev/null; exec sleep 60"
			}
			if mode == "ordered" {
				command = "dd bs=64 count=1 iflag=fullblock 2>/dev/null; exec sleep 60"
			}
			_, session, address := terminalFixture(t, "read -r; stty -echo -icanon; printf READY; "+command)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			c := dialTerminal(t, ctx, address)
			var output []byte
			readyAck := false
			for !readyAck || !bytes.Contains(output, []byte("READY")) {
				event, seq, err := readTerminalFrame(ctx, c)
				if err != nil {
					t.Fatal(err)
				}
				output = append(output, event.Data...)
				if seq != 0 {
					if err := terminalAck(ctx, c, seq); err != nil {
						t.Fatal(err)
					}
				}
				if event.Type == "snapshot" {
					if err := c.Write(ctx, websocket.MessageBinary, []byte("\n")); err != nil {
						t.Fatal(err)
					}
				}
				readyAck = readyAck || event.Type == "ack"
			}
			payload := "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ!?"
			var frames [][]byte
			switch mode {
			case "ordered":
				for _, value := range []byte(payload) {
					frames = append(frames, []byte{value})
				}
			case "frames":
				// The first write fills the unread raw PTY, keeping all 64 slots occupied.
				frames = append(frames, bytes.Repeat([]byte("x"), 32768))
				for range 64 {
					frames = append(frames, []byte("x"))
				}
			case "resize", "controls", "invalid-resize":
				frames = [][]byte{bytes.Repeat([]byte("x"), 65536)}
			case "bytes":
				frames = [][]byte{bytes.Repeat([]byte("x"), 65536), []byte("x")}
			}
			for _, frame := range frames {
				if err := c.Write(ctx, websocket.MessageBinary, frame); err != nil {
					t.Fatal(err)
				}
			}
			wantError := "terminal input window is unavailable"
			switch mode {
			case "controls":
				for range 65 {
					if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"take-control"}`)); err != nil {
						t.Fatal(err)
					}
				}
			case "invalid-resize":
				wantError = terminal.ValidateSize(0, 0).Error()
				if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","columns":0,"rows":0}`)); err != nil {
					t.Fatal(err)
				}
			case "resize":
				for _, msg := range []string{`{"type":"resize","columns":90,"rows":30}`, `{"type":"ping","nonce":"0123456789abcdef0123456789abcdef"}`} {
					if err := c.Write(ctx, websocket.MessageText, []byte(msg)); err != nil {
						t.Fatal(err)
					}
				}
				// The pong proves both mutations arrived before we let the PTY drain.
				for _, want := range []string{"pong", "ack", "resize-ack"} {
					for {
						event, seq, err := readTerminalFrame(ctx, c)
						if err != nil {
							t.Fatal(err)
						}
						if seq != 0 {
							if event.Type == "resize" && want != "resize-ack" {
								t.Fatal("resize overtook input")
							}
							if err := terminalAck(ctx, c, seq); err != nil {
								t.Fatal(err)
							}
							continue
						}
						if event.Type != want {
							t.Fatalf("got %s, want %s", event.Type, want)
						}
						break
					}
					if want == "pong" {
						if err := os.WriteFile(gate, nil, 0600); err != nil {
							t.Fatal(err)
						}
					}
				}
				return
			}
			output = nil
			acks, rejected := 0, false
			for {
				event, seq, err := readTerminalFrame(ctx, c)
				if err != nil {
					if mode == "ordered" || !rejected || ctx.Err() != nil {
						t.Fatalf("pipeline closed unexpectedly: %v (acks=%d, rejected=%v)", err, acks, rejected)
					}
					break
				}
				if event.Type == "error" {
					if event.Message != wantError {
						t.Fatal(event.Message)
					}
					rejected = true
				}
				if event.Type == "ack" {
					acks++
				}
				output = append(output, event.Data...)
				if seq != 0 {
					if err := terminalAck(ctx, c, seq); err != nil {
						t.Fatal(err)
					}
				}
				if mode == "ordered" && acks == len(frames) && len(output) >= len(payload) {
					if string(output) != payload {
						t.Fatalf("input reordered or duplicated: %q", output)
					}
					break
				}
			}
			if session.Info().Exited {
				t.Fatal("input transport terminated the retained PTY")
			}
		})
	}
}

func TestTerminalSnapshotCompression(t *testing.T) {
	_, _, address := terminalFixture(t, "exec sleep 60")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var wire *countedTerminalConn
	transport := &http.Transport{DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
		c, err := (&net.Dialer{}).DialContext(ctx, network, address)
		wire = &countedTerminalConn{Conn: c}
		return wire, err
	}}
	defer transport.CloseIdleConnections()
	c, response, err := websocket.Dial(ctx, strings.Replace(address, "http:", "ws:", 1), &websocket.DialOptions{HTTPClient: &http.Client{Transport: transport}, HTTPHeader: http.Header{"Origin": {"http://localhost"}}, CompressionMode: websocket.CompressionNoContextTakeover})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	c.SetReadLimit(65 << 20)
	event, seq, err := readTerminalFrame(ctx, c)
	if err != nil || event.Type != "snapshot" || seq != 1 || !json.Valid(event.Snapshot) {
		t.Fatal("compressed recovery failed", err)
	}
	if !strings.Contains(response.Header.Get("Sec-WebSocket-Extensions"), "permessage-deflate") {
		t.Fatal("recovery compression was not negotiated")
	}
	if wire.bytes.Load() >= int64(len(event.Snapshot)/3) {
		t.Fatalf("empty recovery did not compress: %d wire, %d JSON", wire.bytes.Load(), len(event.Snapshot))
	}
}

func TestConcurrentTerminalRecovery(t *testing.T) {
	server, first, address := terminalFixture(t, "exec sleep 90")
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	base := strings.TrimSuffix(address, first.Info().ID+"/ws")
	n := 5
	if os.Getenv("TUXEE_TERMINAL_BENCHMARK") != "" {
		n = 32
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	var sockets []*websocket.Conn
	for i := 0; i < n; i++ {
		session := first
		if i != 0 {
			session, err = server.Terminals.Create(user, t.TempDir(), "load", 80, 24, "exec sleep 90", "", "", "/bin/sh", false, "en")
			if err != nil {
				t.Fatal(err)
			}
		}
		sockets = append(sockets, dialTerminal(t, ctx, base+session.Info().ID+"/ws"))
	}
	// Deliberately withhold every render ACK until all initial snapshots arrive.
	for i, c := range sockets {
		event, seq, err := readTerminalFrame(ctx, c)
		if err != nil || event.Type != "snapshot" || seq != 1 {
			t.Fatalf("terminal %d: %s %v", i, event.Type, err)
		}
	}
	for _, c := range sockets {
		if err := terminalAck(ctx, c, 1); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("%d independent unacknowledged snapshots", n)
}

func TestSettingsLockIsPerAccount(t *testing.T) {
	s := &Server{}
	defer s.lockSettings(1)()
	done := make(chan struct{})
	go func() { defer s.lockSettings(2)(); close(done) }()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("settings lock blocked another account")
	}
}

func TestTerminalRecoveryKeepalive(t *testing.T) {
	_, session, address := terminalFixture(t, `printf '%079d\n' {1..5000}; printf 'VISIBLE\n'; : > seeded; exec sleep 90`)
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	waitTerminalViewport(t, ctx, session, address)
	for _, tc := range []struct {
		mode  string
		after int
	}{{"", 1}, {"1", 1}, {"2", 2}, {"3", 0}} {
		t.Run("rows="+tc.mode, func(t *testing.T) {
			ctx, cancel := context.WithCancel(ctx)
			a, err := session.AttachDisplay(ctx, "", tc.mode)
			if err != nil {
				cancel()
				t.Fatal(err)
			}
			defer a.Close()
			pings := make(chan struct{})
			rendered := make(chan terminalAckRequest)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
				if err != nil {
					t.Error(err)
					return
				}
				defer c.CloseNow()
				_ = terminalOutput(ctx, c, a, rendered, tc.mode, pings)
			}))
			defer srv.Close()
			defer cancel()
			c := dialTerminal(t, ctx, srv.URL)
			for seq := 1; seq <= max(1, tc.after); seq++ {
				if _, _, err := c.Read(ctx); err != nil {
					t.Fatal(err)
				}
				if tc.after == 0 {
					break
				}
				select {
				case <-pings:
					t.Fatal("ping can queue behind recovery")
				default:
				}
				ack := terminalAckRequest{uint64(seq), make(chan error, 1)}
				select {
				case rendered <- ack:
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				}
				select {
				case err := <-ack.done:
					if err != nil {
						t.Fatal(err)
					}
				case <-ctx.Done():
					t.Fatal(ctx.Err())
				}
			}
			select {
			case <-pings:
			default:
				t.Fatal("keepalive not started")
			}
		})
	}
}

func TestTerminalBlockedHistoryInput(t *testing.T) {
	server, session, address := terminalFixture(t, `printf '%079d\n' {1..5000}; printf 'VISIBLE\n'; : > seeded; read -r line; printf '%s' "$line" > received; exec sleep 60`)
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	waitTerminalViewport(t, ctx, session, address)
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	// Constrain the actual TCP queues; a proxy holding an already-written frame
	// would not exercise simultaneous ACK processing and a blocked server Write.
	accepted := make(chan *net.TCPConn, 1)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { server.terminalRoute(w, r, &login{user: user}) }))
	srv.Config.ConnState = func(conn net.Conn, state http.ConnState) {
		if state == http.StateNew {
			tcp := conn.(*net.TCPConn)
			if err := tcp.SetWriteBuffer(4096); err != nil {
				t.Error(err)
			}
			accepted <- tcp
		}
	}
	srv.Start()
	defer srv.Close()
	tr := &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		conn, err := (&net.Dialer{}).DialContext(ctx, network, addr)
		if err != nil {
			return nil, err
		}
		if err = conn.(*net.TCPConn).SetReadBuffer(8192); err != nil {
			conn.Close()
			return nil, err
		}
		return conn, nil
	}}
	c, _, err := websocket.Dial(ctx, srv.URL+"/api/terminals/"+session.Info().ID+"/ws?rows=2", &websocket.DialOptions{HTTPClient: &http.Client{Transport: tr}, HTTPHeader: http.Header{"Origin": {"http://localhost"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	c.SetReadLimit(1 << 20)
	_, frame, err := c.Read(ctx)
	if err != nil || !bytes.HasPrefix(frame, []byte("TXR2")) {
		t.Fatal("viewport", err)
	}
	raw, err := (<-accepted).SyscallConn()
	if err != nil {
		t.Fatal(err)
	}
	blocked := func() bool {
		var info *unix.TCPInfo
		var sockErr error
		if err := raw.Control(func(fd uintptr) { info, sockErr = unix.GetsockoptTCPInfo(int(fd), unix.IPPROTO_TCP, unix.TCP_INFO) }); err != nil || sockErr != nil {
			t.Fatal(err, sockErr)
		}
		return info.Notsent_bytes > 0
	}
	for !blocked() {
		if ctx.Err() != nil {
			t.Fatal("history did not block")
		}
		time.Sleep(time.Millisecond)
	}
	if err = terminalAck(ctx, c, 1); err != nil {
		t.Fatal(err)
	}
	if err = c.Write(ctx, websocket.MessageBinary, []byte("early\n")); err != nil {
		t.Fatal(err)
	}
	for {
		data, _ := os.ReadFile(session.Info().Directory + "/received")
		if string(data) == "early" {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("stdin blocked behind history")
		}
		time.Sleep(time.Millisecond)
	}
	if !blocked() {
		t.Fatal("history drained before PTY input")
	}
	_, frame, err = c.Read(ctx)
	if err != nil || !bytes.HasPrefix(frame, []byte("TXH2")) || len(frame) < 350000 {
		t.Fatal("lost history", err)
	}
	if err = terminalAck(ctx, c, 2); err != nil {
		t.Fatal(err)
	}
}

func TestTerminalChunkedRecovery(t *testing.T) {
	_, session, address := terminalFixture(t, `printf 'row%05d\n' {1..5000}; printf 'VISIBLE\n'; : > seeded; read -r line; printf 'LIVE:%s\n' "$line"; exec sleep 60`)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	waitTerminalViewport(t, ctx, session, address)
	c := dialTerminal(t, ctx, address+"?rows=3")
	defer c.CloseNow()
	kind, frame, err := c.Read(ctx)
	if err != nil || kind != websocket.MessageBinary || !bytes.HasPrefix(frame, []byte("TXR3")) || !bytes.Contains(frame, []byte("VISIBLE")) {
		t.Fatal("viewport", err)
	}
	end := len(frame) - 4
	var viewport struct {
		Snapshot struct {
			Normal struct{ Geometry struct{ Ybase int } }
		}
	}
	if err := json.Unmarshal(frame[end-int(binary.LittleEndian.Uint32(frame[end:])):end], &viewport); err != nil {
		t.Fatal(err)
	}
	pending := viewport.Snapshot.Normal.Geometry.Ybase
	if err := terminalAck(ctx, c, 1); err != nil {
		t.Fatal(err)
	}
	if err := c.Write(ctx, websocket.MessageBinary, []byte("early\n")); err != nil {
		t.Fatal(err)
	}
	// Hold every cumulative ACK after the viewport until Bash's actual response.
	var live []byte
	chunks, sequence := 0, uint64(1)
	released := false
	for {
		kind, frame, err := c.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if kind == websocket.MessageText {
			var event struct {
				Type     string
				Sequence uint64
			}
			if err := json.Unmarshal(frame, &event); err != nil {
				t.Fatal(err)
			}
			if event.Type == "ack" || event.Type == "resize-ack" {
				continue
			}
			if event.Type != "resize" || !released || pending != 0 || event.Sequence != sequence+1 {
				t.Fatal("resize crossed history barrier", event, pending)
			}
			break
		}
		sequence++
		if bytes.HasPrefix(frame, []byte("TXH3")) {
			chunks++
			if len(frame) < 16 || len(frame) > 14+(12<<10) || binary.BigEndian.Uint64(frame[4:]) != sequence || !released && chunks > 2 {
				t.Fatal("history window")
			}
			count := int(binary.BigEndian.Uint16(frame[12:]))
			pending -= count
			if count == 0 || pending < 0 {
				t.Fatal("history count")
			}
		} else {
			if len(frame) < 9 || binary.BigEndian.Uint64(frame) != sequence {
				t.Fatal("live sequence")
			}
			live = append(live, frame[8:]...)
		}
		if !released {
			if !bytes.Contains(live, []byte("LIVE:early")) {
				continue
			}
			if chunks != 2 || pending == 0 {
				t.Fatal("echo did not interleave")
			}
			if err := c.Write(ctx, websocket.MessageText, []byte(`{"type":"resize","columns":95,"rows":28}`)); err != nil {
				t.Fatal(err)
			}
			released = true
		}
		if err := terminalAck(ctx, c, sequence); err != nil {
			t.Fatal(err)
		}
	}
}
