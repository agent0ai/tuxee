package terminal

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"
	"tuxee/internal/identity"
)

func compareNative(t *testing.T, e, ref *Engine) {
	t.Helper()
	a, err := e.Checkpoint()
	if err != nil {
		t.Fatal(err)
	}
	if e.native != nil {
		restored := restoreNative(a)
		if restored == nil {
			t.Fatal("native checkpoint rejected")
		}
		again, err := restored.snapshot(true)
		if err != nil || !bytes.Equal(again, a) {
			t.Fatal("native round trip", err)
		}
	}
	b, err := ref.Checkpoint()
	if err != nil {
		t.Fatal(err)
	}
	if e.native != nil && restoreNative(b) == nil {
		t.Fatal("reference checkpoint rejected")
	}
	var x, y any
	if json.Unmarshal(a, &x) != nil || json.Unmarshal(b, &y) != nil {
		t.Fatal("invalid checkpoint")
	}
	if !reflect.DeepEqual(x, y) {
		p, _ := json.Marshal(x)
		q, _ := json.Marshal(y)
		i := 0
		for i < min(len(p), len(q)) && p[i] == q[i] {
			i++
		}
		start := max(0, i-42)
		t.Fatalf("checkpoint at %d: native %.118s; xterm %.118s", i, p[start:], q[start:])
	}
	var left, right struct{ Text string }
	a1, err := e.call("archive")
	if err != nil {
		t.Fatal(err)
	}
	b1, err := ref.call("archive")
	if err != nil {
		t.Fatal(err)
	}
	if json.Unmarshal([]byte(a1), &left) != nil || json.Unmarshal([]byte(b1), &right) != nil || left != right {
		t.Fatalf("archive differs: native %q; reference %q", left.Text, right.Text)
	}
}

func TestNativeDifferential(t *testing.T) {
	for _, size := range [][2]int{{2, 1}, {11, 3}, {80, 24}, {240, 5}, {500, 2}} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			cols, rows := size[0], size[1]
			e, err := NewEngine(cols, rows)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			ref, err := newInterpreter(cols, rows)
			if err != nil {
				t.Fatal(err)
			}
			defer ref.Close()
			for _, v := range []*Engine{e, ref} {
				if err = v.SetBackground("#Ffc150", "#12Ab88"); err != nil {
					t.Fatal(err)
				}
			}
			compareNative(t, e, ref)
			apply := func(p string) {
				t.Helper()
				a, err := e.Apply([]byte(p), 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				b, err := ref.Apply([]byte(p), 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(a.Reply, b.Reply) || a.Synchronized != b.Synchronized {
					t.Fatalf("response %q: %v != %v", p, a, b)
				}
			}
			for _, p := range []string{"\x1b[24m", "\x1b[1;25;28;29;55;24m", "\x1b(B", "ascii", "\x1b]7;file://localhost/tmp/界\a", "\x1b]133;A\x1b\\", "\x1b[J", "\x1b[0J", "\x1b[>4;1m", "\x1b[>4;0m", "\x1b[=", "5u", "\x1b[=0u", "\x1b", "[", "?", "2004", "h\x1b[0;1;38;2;54;207;167m~\x1b[39m❯ \x1b[0m", "\x1b[?2004l\r\n", "\x1b[5n\x1b[6n", "\x1b]0;user@host: ~/界\a", "\x1b]1;icon\x1b\\", "\x1b]2;title\a", "\x1b]10;?\a\x1b]11;?\x1b\\\x1b]12;?\a", "\x1b[?25l", "\x1b[?1h", "\x1b=", "\x1b[?6n\x1b[c\x1b[>", "0c", "\x1b>", "\x1b[?66h", "\x1b[?66l\x1b[?1l\x1b[?25h", "界👋❯εž\r猫a\tX", "a\x00b\a\bX\vY\f", "\x1b[31;48;5;201mhello\r\nworld\t"} {
				apply(p)
				compareNative(t, e, ref)
			}
			r := rand.New(rand.NewSource(987))
			tokens := []string{"text", "a", " ", "\t", "\r", "\n", "\r\n", "\x1b[0m", "\x1b[22m", "\x1b[2;3m", "\x1b[7;96m", "\x1b[38;5;200m", "\x1b[48;2;1;2;3m", "\x1b[?2004h", "\x1b[5n", "\x1b[6n"}
			var data strings.Builder
			for range 180 {
				data.WriteString(tokens[r.Intn(len(tokens))])
			}
			for p := data.String(); len(p) > 0; {
				n := min(len(p), r.Intn(57)+1)
				apply(p[:n])
				p = p[n:]
				compareNative(t, e, ref)
			}
			if e.native == nil {
				t.Fatal("unexpected interpreter")
			}
			for _, p := range []string{"\x1b[?25l\x1b[?1h\x1b[?6n\x1b[H", "\x1b[?1l\x1b[?25h\x1b[6n\x1b[1;4m\x1b[6n", "\x1b[?1049h界é\x1b[6n", "\x1b]8;;https://example.org\x07link\x1b]8;;\x07", "\x1b[?1049l"} {
				apply(p)
				compareNative(t, e, ref)
			}
		})
	}
}

func TestNativePromptContinuation(t *testing.T) {
	const prompt = "\x1b(B\x1b[24m\x1b[J\x1b]7;file:///tmp\a\x1b]133;A\a\x1b[>4;1m\x1b[=5u\x1b]0;λ界\x1b\\\x1b]11;?\a\x1b[>c\x1b[?25l\x1b[?1h\x1b[?6n"
	for split := 1; split < len(prompt); split++ {
		t.Run(fmt.Sprint(split), func(t *testing.T) {
			e, err := NewEngine(12, 3)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			ref, err := newInterpreter(12, 3)
			if err != nil {
				t.Fatal(err)
			}
			defer ref.Close()
			for i, part := range []string{prompt[:split], prompt[split:], "\x1b[Hredraw\x1b[?1l\x1b[?25h"} {
				if i == 1 {
					data, err := e.Checkpoint()
					if err != nil {
						t.Fatal(err)
					}
					resumed, err := NewEngine(12, 3)
					if err != nil {
						t.Fatal(err)
					}
					defer resumed.Close()
					if err = resumed.Restore(data); err != nil {
						t.Fatal(err)
					}
					e = resumed
				}
				a, err := e.Apply([]byte(part), 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				b, err := ref.Apply([]byte(part), 0, 0)
				if err != nil || !bytes.Equal(a.Reply, b.Reply) {
					t.Fatalf("reply %q, want %q: %v", a.Reply, b.Reply, err)
				}
				compareNative(t, e, ref)
			}
		})
	}
}

func BenchmarkNativePrompt(b *testing.B) {
	for _, kind := range []string{"native", "xterm"} {
		b.Run(kind, func(b *testing.B) {
			open := NewEngine
			if kind == "xterm" {
				open = newInterpreter
			}
			e, err := open(80, 24)
			if err != nil {
				b.Fatal(err)
			}
			defer e.Close()
			p := []byte("\x1b]0;user@host: ~/界\a\x1b[?25l\r\x1b[K\x1b[32mprogress: 90%\x1b[0m\x1b[?25h\x1b]11;?\x1b\\\x1b[6n")
			b.SetBytes(int64(len(p)))
			b.ReportAllocs()
			for b.Loop() {
				if u, err := e.Apply(p, 0, 0); err != nil || len(u.Reply) == 0 {
					b.Fatal("missing reply", err)
				}
			}
		})
	}
}

func TestNativeWideOverwrites(t *testing.T) {
	for _, size := range [][2]int{{2, 1}, {5, 2}, {10, 4}} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			e, err := NewEngine(size[0], size[1])
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			ref, err := newInterpreter(size[0], size[1])
			if err != nil {
				t.Fatal(err)
			}
			defer ref.Close()
			// Starting a second wide glyph on the previous tail at the
			// right margin must clear both old cells before wrapping.
			for _, v := range []*Engine{e, ref} {
				if _, err = v.Apply([]byte(strings.Repeat("x", size[0]-2)+"界\x1b["+fmt.Sprint(size[0])+"G👋"), 0, 0); err != nil {
					t.Fatal(err)
				}
			}
			compareNative(t, e, ref)
			r := rand.New(rand.NewSource(7))
			chars := []rune("xy界界Ж👋\r\n\t\b")
			for range 24 {
				var b strings.Builder
				for range 16 {
					b.WriteRune(chars[r.Intn(len(chars))])
				}
				for _, v := range []*Engine{e, ref} {
					if _, err = v.Apply([]byte(b.String()), 0, 0); err != nil {
						t.Fatal(err)
					}
				}
				compareNative(t, e, ref)
			}
		})
	}
}

func TestNativeAdoption(t *testing.T) {
	e, err := NewEngine(17, 4)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	for range 51 {
		if _, err = e.Apply(bytes.Repeat([]byte("\x1b[31m👋\x1b[0m text\r\n"), 100), 0, 0); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = e.Apply([]byte("\x1b[38;2;3;"), 0, 0); err != nil {
		t.Fatal(err)
	}
	cp, err := e.Checkpoint()
	if err != nil {
		t.Fatal(err)
	}
	state := retainedState{Version: 1, Used: true, ShellDirectory: `/tmp/"<>&`}
	var encoded bytes.Buffer
	if err := state.write(&encoded, e); err != nil {
		t.Fatal(err)
	}
	data := encoded.Bytes()
	state.Engine = cp
	var decoded retainedState
	if json.Unmarshal(data, &decoded) != nil || !reflect.DeepEqual(decoded, state) {
		t.Fatal("retained envelope mismatch")
	}
	borrowed, err := decodeRetained(data)
	if err != nil || !reflect.DeepEqual(borrowed, state) || &borrowed.Engine[0] != &data[len(data)-1-len(cp)] {
		t.Fatal("native checkpoint was copied or changed", err)
	}
	legacy, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	old, err := decodeRetained(legacy)
	if err != nil || json.Unmarshal(legacy, &decoded) != nil || !reflect.DeepEqual(old, decoded) {
		t.Fatal("legacy envelope", err)
	}
	next, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer next.Close()
	if err = next.Restore(cp); err != nil || next.native == nil || next.native.used != 5000 {
		t.Fatal("adoption", err)
	}
	for _, engine := range []*Engine{e, next} {
		u, err := engine.Apply([]byte("4;5mready\x1b[6n"), 0, 0)
		if err != nil || string(u.Reply) != "\x1b[4;6R" {
			t.Fatal("continuation", err)
		}
	}
	a, _ := e.Checkpoint()
	b, _ := next.Checkpoint()
	if !bytes.Equal(a, b) {
		t.Fatal("adopted state differs")
	}
	for _, pair := range [][2]string{{`"length":17`, `"length":19`}, {`"state":4`, `"state":9`}, {`"history":[]`, `"history":[null]`}, {`"data":[`, `"data":[4294967296,`}, {`"params":[38`, `"params":[-1`}} {
		bad := bytes.Replace(cp, []byte(pair[0]), []byte(pair[1]), 1)
		if bytes.Equal(bad, cp) || restoreNative(bad) != nil {
			t.Fatalf("missed invalid %s", pair[0])
		}
	}
	for _, n := range []int{0, 1, 100, len(cp) / 2, len(cp) - 1} {
		if restoreNative(cp[:n]) != nil {
			t.Fatal("accepted truncation")
		}
	}
}

func TestNativeBashPTY(t *testing.T) { testNativeShellPTY(t, "bash", "❯") }

func TestNativeShellPTY(t *testing.T) {
	for _, shell := range []string{"zsh", "fish", "sh"} {
		t.Run(shell, func(t *testing.T) {
			if _, err := exec.LookPath(shell); err != nil {
				t.Skip(err)
			}
			prompt := "❯"
			if shell == "sh" {
				prompt = "$ "
			}
			testNativeShellPTY(t, shell, prompt)
		})
	}
}

func testNativeShellPTY(t *testing.T, shell, promptText string) {
	s, a, wait := nativePTY(t, shell)
	start := time.Now()
	var err error

	wait(promptText)
	prompt := time.Since(start)
	if err = a.Resize(116, 32); err != nil {
		t.Fatal(err)
	}
	start = time.Now()
	if err = a.Write(t.Context(), []byte("seq 5000; printf 'NATIVE_%s\\n' COMPLETE\n")); err != nil {
		t.Fatal(err)
	}
	wait("NATIVE_COMPLETE")
	duration := time.Since(start)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.engine.native == nil {
		t.Fatal("shell switched to interpreter")
	}
	if s.engine.native.used < s.engine.native.limit() {
		t.Fatal("short history")
	}
	t.Logf("first prompt %s; seq through marker %s", prompt, duration)
}

func nativePTY(t *testing.T, shell string) (*Session, *Attachment, func(string)) {
	if os.Geteuid() != 0 {
		t.Skip("credential switching requires root")
	}
	home, err := os.MkdirTemp("", "tuxee-native-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(home) })
	user := identity.User{Name: "nobody", UID: 65534, GID: 65534, Home: home, Shell: "/bin/bash"}
	if err = os.Chown(home, 65534, 65534); err != nil {
		t.Fatal(err)
	}
	m := NewManager()
	t.Cleanup(func() { m.Close() })

	s, err := m.Create(user, home, "native", 80, 24, "", "", "", shell, true, "en")
	if err != nil {
		t.Fatal(err)
	}
	a, err := s.Attach(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	wait := func(want string) {
		t.Helper()
		until := time.After(10 * time.Second)
		var output strings.Builder
		for {
			select {
			case ev, ok := <-a.Events:
				if !ok {
					t.Fatal("closed")
				}
				if len(ev.Data) > 0 {
					output.Write(ev.Data)
				}
				a.Release(ev)
				if strings.Contains(output.String()[max(0, output.Len()-len(ev.Data)-len(want)):], want) {
					return
				}
				if ev.Type == "snapshot" {
					s.mu.Lock()
					cp, e := s.engine.Capture()
					s.mu.Unlock()
					if e != nil {
						t.Fatal(e)
					}
					if strings.Contains(snapshotText(t, cp, "normal"), want) {
						return
					}
				}
			case <-until:
				t.Fatalf("timed out waiting for %q after %d bytes", want, output.Len())
			}
		}
	}
	return s, a, wait
}

func TestNativeResizeAndUTF8(t *testing.T) {
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	ref, err := newInterpreter(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer ref.Close()
	step := func(p string, c, r int) {
		t.Helper()
		a, err := e.Apply([]byte(p), c, r)
		if err != nil {
			t.Fatal(err)
		}
		b, err := ref.Apply([]byte(p), c, r)
		if err != nil {
			t.Fatal(err)
		}
		if e.native == nil || !bytes.Equal(a.Reply, b.Reply) {
			t.Fatalf("unexpected fallback or reply %dx%d %q", c, r, p)
		}
		compareNative(t, e, ref)
	}
	step("\x1b[2J\x1b[3J\x1b[H\x1b[?2026h", 0, 0)
	step(strings.Repeat("\x1b[38;2;30;20;150me wrapped text \x1b[0m", 13)+"\r\n╭──╮\r\n│❯ │\r\n╰──╯\x1b[?2026l", 0, 0)
	step("", 47, 21)
	step("", 115, 32)
	step("é\x1b[4:3munderlined\x1b[0m", 0, 0)
	step("\x1b[2J\x1b[3J\x1b[H", 0, 0)
	step("\x1b[?2004h~ ❯ ", 46, 15)
	for _, b := range []byte("é界👋\x1b[6n") {
		step(string([]byte{b}), 0, 0)
	}
	for _, p := range []string{"\r\x1b[K", "界界\x1b[3D\x1b[44m\x1b[K", "\r界界\x1b[3G\x1b[1K", "\x1b[2K\x1b[0m\x1b[80C\x1b[D!\x1b[K"} {
		step(p, 0, 0)
	}
	step("\r\x1b[K\r\n"+strings.Repeat("hi 界\r\n", 28), 0, 0)
	rng := rand.New(rand.NewSource(12))
	for range 18 {
		step("\x1b[6n", 12+rng.Intn(154), 1+rng.Intn(43))
	}
	for _, v := range []*Engine{e, ref} {
		if _, err := v.Apply([]byte("\x1b[?1049h"), 0, 0); err != nil {
			t.Fatal(err)
		}
	}
	compareNative(t, e, ref)
}

func TestNativeClosed(t *testing.T) {
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	e.Close()
	e.Close()
	if _, err = e.Apply([]byte("data"), 0, 0); err == nil {
		t.Fatal("accepted output after close")
	}
	if _, err = e.viewerSnapshot(); err == nil {
		t.Fatal("snapshot after close")
	}
}

func BenchmarkNativeRetained(b *testing.B) {
	e, err := NewEngine(80, 24)
	if err != nil {
		b.Fatal(err)
	}
	defer e.Close()
	row := []byte("\x1b[32m" + strings.Repeat("1", 79) + "\x1b[0m\r\n")
	for range 50 {
		if _, err = e.Apply(bytes.Repeat(row, 100), 0, 0); err != nil {
			b.Fatal(err)
		}
	}
	if e.native == nil || e.native.used < 4900 {
		b.Fatal("missing native history")
	}
	state := retainedState{Version: 1}
	for _, mode := range []string{"buffer", "stream"} {
		b.Run(mode, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if mode == "stream" {
					err = state.write(io.Discard, e)
				} else {
					_, err = e.Checkpoint()
				}
				if err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func TestNativeMixedRendition(t *testing.T) {
	for _, cols := range []int{2, 7, 80} {
		t.Run(fmt.Sprint(cols), func(t *testing.T) {
			e, err := NewEngine(cols, 3)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			ref, err := newInterpreter(cols, 3)
			if err != nil {
				t.Fatal(err)
			}
			defer ref.Close()
			step := func(chunk string) {
				t.Helper()
				a, err := e.Apply([]byte(chunk), 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				b, err := ref.Apply([]byte(chunk), 0, 0)
				if err != nil {
					t.Fatal(err)
				}
				if e.native == nil || !bytes.Equal(a.Reply, b.Reply) {
					t.Fatalf("unexpected handoff or reply on %q", chunk)
				}
				compareNative(t, e, ref)
			}
			// DCH on a never-written row styles the exposed right margin, not the cursor.
			step("\x1b[44m\x1b[P")
			step("\x1b[0m\x1b[2K")
			for _, chunk := range []string{"\x1b[38;2;18;52;86;48;2;171;205;239mX", "\x1b[31;104m界", "\x1b[38;5;202;48;5;37mY", "\x1b[K\r\n\x1b[39;49m"} {
				step(chunk)
			}
			for _, chunk := range []string{"\r\x1b[2K界\r\x1b[44m\x1b[X", "\r界\x1b[2G\x1b[P", "\rabc\r\x1b[@", "\x1b[999X\x1b[6n", "\x1b[999P\x1b[999@", "\r\x1b[0m"} {
				step(chunk)
			}
			step("\r" + strings.Repeat("a", cols-2) + "界\r\x1b[@")
			step("\r界\r\x1b[P\x1b[6n")
			rng := rand.New(rand.NewSource(int64(cols)))
			tokens := []string{"\x1b[0m", "\x1b[31m", "\x1b[101m", "\x1b[1;2;3;7m", "\x1b[38;2;230;14;80m", "\x1b[48;2;54;120;7m", "\x1b[48;5;20m", "\x1b[38;5;208m", "\x1b[6n", "\x1b[2K", "\x1b[1K", "\x1b[K", "\x1b[2D", "\x1b[3G", "\x1b[X", "\x1b[2P", "\r\x1b[2@", "\r", "\n", "\t", "\b", "abc", "界", "👋", "Ж"}
			var stream strings.Builder
			for range 500 {
				stream.WriteString(tokens[rng.Intn(len(tokens))])
			}
			for p := stream.String(); len(p) > 0; {
				n := min(len(p), 1+rng.Intn(80))
				step(p[:n])
				p = p[n:]
			}
			if cols > 2 {
				for _, v := range []*Engine{e, ref} {
					if _, err := v.Apply([]byte("\r界\x1b[2G\x1b[@"), 0, 0); err != nil {
						t.Fatal(err)
					}
				}
				if e.native == nil {
					t.Fatal("wide edit left native engine")
				}
				compareNative(t, e, ref)
			}
		})
	}
}

func TestNativeMetadataIsolation(t *testing.T) {
	for i, cols := range []int{2, 80, 240, 500} {
		t.Run(fmt.Sprint(cols), func(t *testing.T) {
			t.Parallel()
			s := newNativeScreen(cols, 24)
			s.title = fmt.Sprintf("<&\"界\u2028%d", cols)
			s.icon = fmt.Sprintf("\\\n\t%d", cols)
			s.hidden = i%2 == 0
			s.asciiG0 = i%2 != 0
			s.fg = uint32(cols)<<8 | 255
			s.bg = uint32(cols)<<16 | 255
			for range 20 {
				data, err := s.snapshot(true)
				if err != nil {
					t.Fatal(err)
				}
				n := restoreNative(data)
				if n == nil || n.cols != cols || n.title != s.title || n.icon != s.icon || n.hidden != s.hidden || n.asciiG0 != s.asciiG0 || n.fg != s.fg || n.bg != s.bg {
					t.Fatal("snapshot metadata mismatch")
				}
			}
		})
	}
}

// Include the first fill, then measure steady-state scrolling independently.
func BenchmarkNativeScroll(b *testing.B) {
	for _, tc := range []struct{ name, line string }{
		{"short", "row00001"}, {"dense", strings.Repeat("x", 79)}, {"styled", strings.Repeat("\x1b[32mx\x1b[31my", 39)},
	} {
		data := bytes.Repeat([]byte(tc.line+"\r\n"), 5000)
		for _, phase := range []string{"fill", "scroll", "capture", "progressive"} {
			b.Run(tc.name+"/"+phase, func(b *testing.B) {
				s := newNativeScreen(80, 24)
				apply := func() {
					if n, _, err := s.consume(data); err != nil || n != len(data) {
						b.Fatal("incomplete native read", n, err)
					}
				}
				apply()
				apply()
				b.ReportAllocs()
				for b.Loop() {
					switch phase {
					case "fill":
						s = newNativeScreen(80, 24)
						apply()
					case "scroll":
						apply()
					case "progressive":
						if _, _, err := s.pack(&PackedHistory{}); err != nil {
							b.Fatal(err)
						}
					case "capture":
						if _, _, err := s.packedSnapshot(); err != nil {
							b.Fatal(err)
						}
					}
				}
			})
		}
	}
}

func TestNativeBlockRollover(t *testing.T) {
	for _, cols := range []int{80, 160, 240, 500} {
		t.Run(fmt.Sprint(cols), func(t *testing.T) {
			s := newNativeScreen(cols, 24)
			count := 0
			// Each input line leaves one empty active row at the bottom.
			check := func() []byte {
				t.Helper()
				_, p, err := s.packedSnapshot()
				if err != nil || string(p[:4]) != "TXR1" || s.used != min(s.limit(), max(0, count+1-s.rows)) {
					t.Fatal("snapshot geometry", err)
				}
				frame := p
				p = p[4:]
				for i := count + 1 - s.rows - s.used; i <= count; i++ {
					n := int(binary.LittleEndian.Uint16(p))
					p = p[2:]
					want := fmt.Sprintf("row%05d", i)
					if i == count || i%7 == 0 {
						want = ""
					}
					if string(p[:n]) != want {
						t.Fatalf("wrong row %d", i)
					}
					p = p[n:]
				}
				if len(p) != 0 {
					t.Fatal("extra rows")
				}
				return frame
			}
			var previous, copyOfPrevious []byte
			advance := func(target int) {
				for count < target {
					if count%7 != 0 {
						s.consume([]byte(fmt.Sprintf("row%05d", count)))
					}
					s.consume([]byte("\r\n"))
					count++
				}
			}
			for _, target := range []int{86, 87, 88, s.limit() + 23, s.limit() + 24, 2*s.limit() + 119, 4*s.limit() + 313} {
				advance(target)
				if !bytes.Equal(previous, copyOfPrevious) {
					t.Fatal("published snapshot changed")
				}
				previous = check()
				copyOfPrevious = bytes.Clone(previous)
			}
			cp, err := s.snapshot(true)
			if err != nil {
				t.Fatal(err)
			}
			s = restoreNative(cp)
			if s == nil || !bytes.Equal(check(), previous) {
				t.Fatal("restored rows")
			}
			advance(count + 130)
			check()
		})
	}
}

func TestNativeSharedHistory(t *testing.T) {
	s := newNativeScreen(80, 24)
	data := bytes.Repeat([]byte("\x1b[32moriginal界\r\n"), 5120)
	s.consume(data)
	_, original, err := s.packedSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	var h PackedHistory
	_, view, err := s.pack(&h)
	if err != nil || string(view[:4]) != "TXR3" || h.bytes < len(original)-len(view) {
		t.Fatal("snapshot charge", err)
	}
	rows := s.used
	finished := make(chan struct{})
	go func() { defer close(finished); s.consume(bytes.Repeat([]byte("replacement\r\n"), 12000)) }()
	var got []byte
	buf := make([]byte, 0, 12<<10)
	for {
		frame, count, done := h.AppendChunk(buf)
		if count == 0 {
			t.Fatal("empty chunk")
		}
		rows -= count
		got = append(got, frame...)
		if done {
			break
		}
	}
	<-finished
	if rows != 0 || !bytes.Equal(append(got, view[4:]...), original[4:]) {
		t.Fatal("snapshot changed during rollover")
	}
}

func BenchmarkNativeArchiveBody(b *testing.B) {
	s := newNativeScreen(80, 24)
	s.consume(bytes.Repeat([]byte("row00001\r\n"), 5000))
	for _, body := range []bool{false, true} {
		b.Run(fmt.Sprintf("raw=%t", body), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if body {
					if len(s.archiveText()) < 400000 {
						b.Fatal("short body")
					}
				} else {
					encoded, err := s.archive()
					if err != nil {
						b.Fatal(err)
					}
					if _, err = json.Marshal(struct{ Archive json.RawMessage }{json.RawMessage(encoded)}); err != nil {
						b.Fatal(err)
					}
				}
			}
		})
	}
}

func TestNativeRedrawPTY(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 required")
	}
	s, a, wait := nativePTY(t, "bash")
	wait("❯")
	const script = `import os, signal
signals = {signal.SIGWINCH}
signal.pthread_sigmask(signal.SIG_BLOCK, signals)
print("READY-" + "WINCH", flush=True)
while True:
    signal.sigwait(signals)
    width = os.get_terminal_size().columns
    line = "\033[38;2;80;150;225m" + "message " * 10 + "\033[0m\n"
    print("\033[2J\033[3J\033[H" + line * 14000 + "╭──╮\n│❯ │\n╰──╯\nDONE-%d" % width, flush=True)`
	if err := a.Write(t.Context(), []byte("python3 -c '"+script+"'\n")); err != nil {
		t.Fatal(err)
	}
	wait("READY-WINCH")
	previous := ""
	for _, width := range []int{120, 95, 140} {
		if err := a.Resize(width, 32); err != nil {
			t.Fatal(err)
		}
		marker := fmt.Sprintf("DONE-%d", width)
		wait(marker)
		s.mu.Lock()
		cp, err := s.engine.Checkpoint()
		native := s.engine.native != nil
		s.mu.Unlock()
		if err != nil || !native {
			t.Fatal("native checkpoint", err)
		}
		restored := restoreNative(cp)
		if restored == nil || restored.used != restored.limit() {
			t.Fatal("incomplete redraw checkpoint")
		}
		text := restored.archiveText()
		if !strings.Contains(text, marker) || !strings.Contains(text, "│❯ │") || previous != "" && strings.Contains(text, previous) {
			t.Fatal("stale or missing redraw")
		}
		previous = marker
	}
}

func TestNativeRichRecovery(t *testing.T) {
	e, err := NewEngine(20, 4)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	const link = "\x1b]8;id=shared;https://example.invalid\x1b\\é\x1b]8;;\x1b\\\r\n"
	if _, err = e.Apply([]byte(strings.Repeat(link, 6)+"\x1b[4:3"), 0, 0); err != nil {
		t.Fatal(err)
	}
	cp, err := e.Checkpoint()
	if err != nil {
		t.Fatal(err)
	}
	if err = e.restore(cp, false); err != nil || e.native == nil || e.native.packable() {
		t.Fatal("rich restore", err)
	}
	if _, err = e.Apply([]byte("m\x1b[0m\x1b[2J\x1b[3J\x1b[H"), 0, 0); err != nil {
		t.Fatal(err)
	}
	if !e.native.unsafeHistory || !e.native.packable() || len(e.native.links) != 0 {
		t.Fatal("stale rich history after ED")
	}
	// Only legacy envelopes may use the xterm reader for smaller scrollback limits.
	legacy := bytes.Replace(cp, []byte(`"scrollback":5000`), []byte(`"scrollback":3`), 1)
	if err = e.restore(legacy, false); err == nil || e.native == nil {
		t.Fatal("native restore silently switched engines")
	}
	if err = e.Restore(legacy); err != nil || e.native != nil {
		t.Fatal("legacy reader", err)
	}
}
