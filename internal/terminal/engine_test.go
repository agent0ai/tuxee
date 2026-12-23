package terminal

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"tuxee/internal/i18n"

	"github.com/dop251/goja"
)

func BenchmarkSnapshotCapture(b *testing.B) { benchmarkSnapshot(b, false) }
func BenchmarkSnapshotPacked(b *testing.B)  { benchmarkSnapshot(b, true) }
func benchmarkSnapshot(b *testing.B, packed bool) {
	for _, size := range []struct {
		name        string
		cols, lines int
	}{{"80x0", 80, 0}, {"80x5000", 80, 5000}, {"240x2000", 240, 2000}} {
		b.Run(size.name, func(b *testing.B) {
			e, err := NewEngine(size.cols, 24)
			if err != nil {
				b.Fatal(err)
			}
			defer e.Close()
			block := bytes.Repeat([]byte(strings.Repeat("x", size.cols-1)+"\r\n"), 100)
			for i := 0; i < size.lines; i += 100 {
				if _, err := e.Apply(block, 0, 0); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				if packed {
					_, _, err = e.native.packedSnapshot()
				} else {
					_, err = e.Capture()
				}
				if err != nil {
					b.Fatal(err)
				}
			}
			b.StopTimer()
		})
	}
}

func snapshotText(t *testing.T, data json.RawMessage, buffer string) string {
	t.Helper()
	var snapshot map[string]json.RawMessage
	if err := json.Unmarshal(data, &snapshot); err != nil {
		t.Fatal(err)
	}
	var saved struct{ Lines []struct{ Data []uint32 } }
	if err := json.Unmarshal(snapshot[buffer], &saved); err != nil {
		t.Fatal(err)
	}
	var text strings.Builder
	for _, line := range saved.Lines {
		for i := 0; i < len(line.Data); i += 3 {
			if codepoint := line.Data[i] & 0x1fffff; codepoint != 0 {
				text.WriteRune(rune(codepoint))
			}
		}
		text.WriteByte('\n')
	}
	return text.String()
}

func TestCanonicalDisplay(t *testing.T) {
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	for _, data := range [][]byte{[]byte("hello \xe2"), []byte("\x98\x83\r\n\x1b["), []byte("31mred\x1b[0m\x1b[6n")} {
		update, err := e.Apply(data, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(data), "6n") && string(update.Reply) != "\x1b[2;4R" {
			t.Fatalf("query response %q", update.Reply)
		}
	}
	snapshot, err := e.Capture()
	if err != nil || !json.Valid(snapshot) {
		t.Fatalf("capture: %v", err)
	}
	display := snapshotText(t, snapshot, "normal")
	if !strings.Contains(display, "hello") || !strings.Contains(display, "☃") || !strings.Contains(display, "red") {
		t.Fatalf("snapshot missing content: %q", display)
	}
	if strings.Contains(display, "\x1b[6n") {
		t.Fatal("snapshot included an application query")
	}
	if _, err := e.Apply([]byte("\x1b[?1049h\x1b[Hfull screen"), 0, 0); err != nil {
		t.Fatal(err)
	}
	snapshot, err = e.Capture()
	if err != nil || !strings.Contains(snapshotText(t, snapshot, "alternate"), "full screen") {
		t.Fatalf("alternate screen: %v", err)
	}
}

func TestTerminalBackground(t *testing.T) {
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	query := func(want string) {
		t.Helper()
		update, err := e.Apply([]byte("\x1b]11;?\x07"), 0, 0)
		if err != nil || string(update.Reply) != "\x1b]11;rgb:"+want+"\x1b\\" {
			t.Fatalf("background query: %q, %v", update.Reply, err)
		}
	}
	query("1818/1f1f/2e2e")
	if _, err := e.Apply([]byte("\x1b]4;2;#112233\x07\x1b]10;#abcdef\x07\x1b]2;partial"), 0, 0); err != nil {
		t.Fatal(err)
	}
	if err := e.SetBackground("#123456", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := e.Apply([]byte(" title\x07unchanged"), 0, 0); err != nil {
		t.Fatal(err)
	}
	query("1212/3434/5656")
	snapshot, err := e.Capture()
	if err != nil {
		t.Fatal(err)
	}
	var saved struct {
		Palette struct{ Colors, Defaults []uint32 }
	}
	if err := json.Unmarshal(snapshot, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.Palette.Colors[257] != 0x123456ff || saved.Palette.Defaults[257] != 0x123456ff ||
		saved.Palette.Colors[2] != 0x112233ff || saved.Palette.Colors[256] != 0xabcdefff ||
		!strings.Contains(snapshotText(t, snapshot, "normal"), "unchanged") {
		t.Fatal("background update lost palette or parser state")
	}
	if _, err := e.Apply([]byte("\x1b]11;#ffffff\x07\x1b]111\x07"), 0, 0); err != nil {
		t.Fatal(err)
	}
	query("1212/3434/5656")
	if err := e.SetBackground("red", ""); err == nil {
		t.Fatal("accepted invalid background")
	}
	query("1212/3434/5656")
	if err := e.SetBackground("", ""); err != nil {
		t.Fatal(err)
	}
	query("1818/1f1f/2e2e")
}

func TestTerminalLightColors(t *testing.T) {
	e, err := NewEngine(40, 8)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	if _, err := e.Apply([]byte("\x1b]4;2;#112233\x07\x1b]2;partial"), 0, 0); err != nil {
		t.Fatal(err)
	}
	if err := e.SetBackground("#f8f9fc", "#1c2638"); err != nil {
		t.Fatal(err)
	}
	if _, err := e.Apply([]byte(" title\x07retained"), 0, 0); err != nil {
		t.Fatal(err)
	}
	snapshot, err := e.Capture()
	if err != nil {
		t.Fatal(err)
	}
	var saved struct {
		Palette struct{ Colors, Defaults []uint32 }
	}
	if err := json.Unmarshal(snapshot, &saved); err != nil {
		t.Fatal(err)
	}
	if saved.Palette.Colors[256] != 0x1c2638ff || saved.Palette.Defaults[256] != 0x1c2638ff || saved.Palette.Colors[257] != 0xf8f9fcff || saved.Palette.Colors[2] != 0x112233ff || !strings.Contains(snapshotText(t, snapshot, "normal"), "retained") {
		t.Fatal("light colors lost palette or parser state")
	}
	if err := e.SetBackground("#000000", "invalid"); err == nil {
		t.Fatal("accepted invalid foreground")
	}
	update, err := e.Apply([]byte("\x1b]10;#ffffff\x07\x1b]110\x07\x1b]10;?\x07\x1b]11;?\x07"), 0, 0)
	if err != nil || string(update.Reply) != "\x1b]10;rgb:1c1c/2626/3838\x1b\\\x1b]11;rgb:f8f8/f9f9/fcfc\x1b\\" {
		t.Fatalf("light query/reset or invalid update: %q %v", update.Reply, err)
	}
}

func TestSynchronizedFrames(t *testing.T) {
	e, err := NewEngine(40, 8)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	update, err := e.Apply([]byte("\x1b[?2026h\x1b[HONE\x1b[?2026l\x1b[?2026h\x1b[HTWO"), 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	if !update.Synchronized {
		t.Fatal("synchronized output mode was lost")
	}
	update, err = e.Flush()
	if err != nil {
		t.Fatal(err)
	}
	if update.Synchronized {
		t.Fatal("deadline did not end synchronized output")
	}
	snapshot, err := e.Capture()
	if err != nil || !strings.Contains(snapshotText(t, snapshot, "normal"), "TWO") {
		t.Fatalf("flush lost final frame: %v", err)
	}
}

func TestEmojiColumnWidths(t *testing.T) {
	e, err := NewEngine(96, 25)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	for _, emoji := range []string{"👋", "👍"} {
		update, err := e.Apply([]byte("\r"+emoji+"A\x1b[6n"), 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if string(update.Reply) != "\x1b[1;4R" {
			t.Fatalf("%s must occupy two columns; cursor reply %q", emoji, update.Reply)
		}
	}
}

func TestSnapshotSerializedByteLimit(t *testing.T) {
	e, err := newInterpreter(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	ready := make(chan error, 1)
	e.loop.RunOnLoop(func(vm *goja.Runtime) {
		ready <- vm.Set("tuxeeEngine", map[string]any{"capture": func(encode goja.Callable) {
			_, _ = encode(goja.Undefined(), vm.ToValue(strings.Repeat(" ", MaxSnapshotBytes+1)), vm.NewArray(), vm.ToValue(""), vm.NewArray(), vm.ToValue(""))
		}, "close": func() {}})
	})
	if err := <-ready; err != nil {
		t.Fatal(err)
	}
	if data, err := e.Capture(); data != nil || i18n.Describe(err) == nil || i18n.Describe(err).Key != "backend.terminal.terminalSnapshotExceedsItsByteLimit" {
		t.Fatal("oversized serialized snapshot was admitted")
	}
}

func TestEngineErrorTranslation(t *testing.T) {
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	err = e.SetBackground("invalid", "")
	message := i18n.Describe(err)
	if message == nil || message.Key != "engine.invalidTerminalBackground" {
		t.Fatalf("engine lost translation metadata: %#v, %v", message, err)
	}
}

func TestSnapshotRichCells(t *testing.T) {
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	if _, err = e.Apply([]byte("e\u0301\x1b]8;;https://example.org\x1b\\link\x1b]8;;\x1b\\\r\n"+strings.Repeat("z", 85)), 0, 0); err != nil {
		t.Fatal(err)
	}
	snapshot, err := e.Capture()
	if err != nil {
		t.Fatal(err)
	}
	var state struct {
		Normal struct {
			Lines []struct {
				Combined map[string]string
				Extended map[string]struct{ URL int }
				Wrapped  bool
			}
		}
	}
	if err = json.Unmarshal(snapshot, &state); err != nil {
		t.Fatal(err)
	}
	lines := state.Normal.Lines
	if len(lines) != 24 || lines[0].Combined["0"] != "e\u0301" || lines[0].Extended["1"].URL == 0 || !lines[2].Wrapped {
		t.Fatal("lost combined text, link or wrap")
	}
	saved, err := e.Checkpoint()
	if err != nil {
		t.Fatal(err)
	}
	if err = e.Restore(saved); err != nil {
		t.Fatal(err)
	}
	restored, err := e.Capture()
	if err != nil || !bytes.Equal(snapshot, restored) {
		t.Fatalf("rich snapshot round trip: %v", err)
	}
}

func TestViewerSnapshotCache(t *testing.T) {
	e, err := NewEngine(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	if _, err = e.Apply([]byte(strings.Repeat("cached\r\n", 600)), 0, 0); err != nil {
		t.Fatal(err)
	}
	first, err := e.viewerSnapshot()
	if err != nil || e.cached == nil || len(e.cached.packed) > 128<<10 {
		t.Fatal("cache not populated", err)
	}
	again, err := e.viewerSnapshot()
	if err != nil || !bytes.Equal(first, again) {
		t.Fatal("inconsistent cached recovery", err)
	}
	if _, err = e.Apply([]byte("new"), 0, 0); err != nil || e.cached != nil {
		t.Fatal("stale cache", err)
	}
	latest, err := e.viewerSnapshot()
	if err != nil || !strings.Contains(snapshotText(t, latest, "normal"), "new") {
		t.Fatal("stale recovery", err)
	}
	if err = e.SetBackground("#abcdef", ""); err != nil || e.cached != nil {
		t.Fatal("stale palette", err)
	}
}

func BenchmarkInterpreterRestore(b *testing.B) {
	src, err := NewEngine(80, 24)
	if err != nil {
		b.Fatal(err)
	}
	defer src.Close()
	if _, err = src.Apply(bytes.Repeat([]byte("normal history\r\n"), 5000), 0, 0); err != nil {
		b.Fatal(err)
	}
	if _, err = src.Apply([]byte("e\u0301\x1b[?1049h\x1b[4m界"), 0, 0); err != nil {
		b.Fatal(err)
	}
	cp, err := src.Checkpoint()
	if err != nil {
		b.Fatal(err)
	}
	for _, mode := range []string{"json", "cells"} {
		b.Run(mode, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				e, err := newInterpreter(80, 24)
				if err != nil {
					b.Fatal(err)
				}
				if mode == "json" {
					_, err = e.call("restore", string(cp))
				} else {
					err = e.Restore(cp)
				}
				e.Close()
				if err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func TestInterpreterCellRestore(t *testing.T) {
	src, err := newInterpreter(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	for _, p := range []string{strings.Repeat("normal 界 e\u0301\r\n", 72), "\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\\x1b[?1049h\x1b[4m👋 alternate\x1b[38;2;1;"} {
		if _, err = src.Apply([]byte(p), 0, 0); err != nil {
			t.Fatal(err)
		}
	}
	cp, err := src.Checkpoint()
	if err != nil {
		t.Fatal(err)
	}
	meta, rows := splitCheckpointCells(cp)
	if len(rows) < 96 || len(meta) >= len(cp)/2 {
		t.Fatalf("cell split: %d rows, %d/%d bytes", len(rows), len(meta), len(cp))
	}
	original := bytes.Clone(cp)
	// The legacy JSON reader also accepts whitespace and reordered buffers.
	a := bytes.Index(cp, []byte(`,"normal":{`))
	b := bytes.Index(cp, []byte(`,"alternate":{`))
	c := bytes.Index(cp, []byte(`},"archive":`))
	if a < 0 || b <= a || c <= b {
		t.Fatal("checkpoint shape")
	}
	swapped := bytes.Join([][]byte{cp[:a], cp[b:c], cp[a:b], cp[c:]}, nil)
	for name, data := range map[string][]byte{"canonical": cp, "reordered": swapped, "space": bytes.Replace(cp, []byte(`,"data":[`), []byte(`,"data":[ `), 1)} {
		t.Run(name, func(t *testing.T) {
			e, err := NewEngine(80, 24)
			if err != nil {
				t.Fatal(err)
			}
			defer e.Close()
			if err = e.Restore(data); err != nil {
				t.Fatal(err)
			}
			ref, err := newInterpreter(80, 24)
			if err != nil {
				t.Fatal(err)
			}
			defer ref.Close()
			if _, err = ref.call("restore", string(cp)); err != nil {
				t.Fatal(err)
			}
			compareNative(t, e, ref)
			for _, v := range []*Engine{e, ref} {
				if _, err = v.Apply([]byte("2;3mcontinued\x1b[?1049l normal"), 0, 0); err != nil {
					t.Fatal(err)
				}
			}
			compareNative(t, e, ref)
		})
	}
	if !bytes.Equal(cp, original) {
		t.Fatal("mutated checkpoint")
	}
	for _, bad := range []string{`-1`, `4294967296`, `0.5`, `null`, `"\u00000"`, `1,2`, `01`} {
		data := bytes.Replace(cp, rows[0], []byte(bad+string(rows[0][bytes.IndexByte(rows[0], ','):])), 1)
		e, err := NewEngine(80, 24)
		if err != nil {
			t.Fatal(err)
		}
		err = e.Restore(data)
		e.Close()
		if err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
}

func BenchmarkInterpreterLinks(b *testing.B) {
	e, err := newInterpreter(80, 24)
	if err != nil {
		b.Fatal(err)
	}
	defer e.Close()
	batch := []byte(strings.Repeat("\x1b[32m界e\u0301👋\x1b[0m\x1b]8;;https://example.invalid\x1b\\link\x1b]8;;\x1b\\\r\n", 128) + "\x1b[6n")
	write := func(b *testing.B) {
		u, err := e.Apply(batch, 0, 0)
		if err != nil || string(u.Reply) != "\x1b[24;1R" {
			b.Fatalf("query: %q, %v", u.Reply, err)
		}
	}
	for range 40 {
		write(b)
	}
	b.Run("scroll", func(b *testing.B) {
		b.ReportAllocs()
		b.SetBytes(int64(len(batch)))
		for b.Loop() {
			write(b)
		}
	})
	b.Run("checkpoint", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			cp, err := e.Checkpoint()
			if err != nil || bytes.Count(cp, []byte(`"uri":"https://example.invalid"`)) != 5023 {
				b.Fatalf("link count %d, %v", bytes.Count(cp, []byte(`"uri":`)), err)
			}
		}
	})
	b.Run("retained", func(b *testing.B) {
		state := retainedState{Version: 1, ShellDirectory: "/fixture"}
		b.ReportAllocs()
		for b.Loop() {
			if err := state.write(io.Discard, e); err != nil {
				b.Fatal(err)
			}
		}
	})
}

func TestInterpreterLinkRollover(t *testing.T) {
	e, err := newInterpreter(12, 4)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	const link = "\x1b]8;id=shared;https://example.invalid\x1b\\line\x1b]8;;\x1b\\\r\n"
	var state struct {
		Display struct {
			Links []struct {
				Lines []struct {
					Buffer string
					Line   int
				}
			}
		}
	}
	check := func(count int) []byte {
		t.Helper()
		cp, err := e.Checkpoint()
		if err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal(cp, &state); err != nil {
			t.Fatal(err)
		}
		links := state.Display.Links
		if count == 0 && len(links) == 0 {
			return cp
		}
		if len(links) != 1 || len(links[0].Lines) != count {
			t.Fatal("unexpected link retention")
		}
		for i, m := range links[0].Lines {
			if m.Buffer != "normal" || m.Line != i {
				t.Fatalf("marker %d: %+v", i, m)
			}
		}
		return cp
	}
	write := func(p string) {
		t.Helper()
		if _, err := e.Apply([]byte(p), 0, 0); err != nil {
			t.Fatal(err)
		}
	}
	write(strings.Repeat(link, 6))
	cp := bytes.Replace(check(6), []byte(`"scrollback":5000`), []byte(`"scrollback":3`), 1)
	if err = e.Restore(cp); err != nil {
		t.Fatal(err)
	}
	write(strings.Repeat(link, 29))
	check(6)
	write("\x1b[3J")
	check(3)
	write("\x1b[2J")
	check(0)
}
