package terminal

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"
	"tuxee/internal/i18n"

	"github.com/dop251/goja"
	"github.com/dop251/goja_nodejs/eventloop"
)

//go:embed engine.js
var engineSource string

var compiledEngine = sync.OnceValues(func() (*goja.Program, error) {
	return goja.Compile("tuxee-terminal.js", engineSource, true)
})

const MaxSnapshotBytes = 64 << 20

type Engine struct {
	cached      *snapshotCache
	outputBytes atomic.Uint64
	failed      error
	native      *nativeScreen
	*interpreter
}

type interpreter struct {
	loop  *eventloop.EventLoop
	vm    *goja.Runtime
	fault chan error
}

type DisplayUpdate struct {
	Reply        []byte `json:"reply"`
	Synchronized bool   `json:"synchronized"`
}

// Export on the event loop. Only the detached Uint32Array backing stores and
// ordinary Go values may survive the call (including on a timeout).
type interpreterRow struct {
	Wrapped  bool     `json:"wrapped"`
	Length   int      `json:"length"`
	Data     []uint32 `json:"data"`
	Combined any      `json:"combined"`
	Extended any      `json:"extended"`
}

func exportRows(lines []*goja.Object) ([]interpreterRow, error) {
	rows := make([]interpreterRow, len(lines))
	for i, line := range lines {
		data, ok := line.Get("data").Export().([]uint32)
		if !ok {
			return nil, i18n.New("engine.invalidTerminalLine")
		}
		rows[i] = interpreterRow{line.Get("wrapped").ToBoolean(), len(data) / 3, data, line.Get("combined").Export(), line.Get("extended").Export()}
	}
	return rows, nil
}

func NewEngine(cols, rows int) (*Engine, error) {
	if !validSize(cols, rows) {
		return newInterpreter(cols, rows)
	}
	return &Engine{native: newNativeScreen(cols, rows)}, nil
}

// Transfer state only after the reference interpreter accepts it. Never replay
// PTY bytes before the handoff point: those queries have already been answered.
func (e *Engine) handoff(data json.RawMessage) error {
	n := e.native
	next, err := newInterpreter(n.cols, n.rows)
	if err != nil {
		return err
	}
	if data == nil {
		err = n.transfer(next)
	} else {
		err = next.Restore(data)
	}
	if err != nil {
		next.Close()
		return err
	}
	e.interpreter = next.interpreter
	e.native = nil
	e.cached = nil
	return nil
}

func newInterpreter(cols, rows int) (*Engine, error) {
	program, err := compiledEngine()
	if err != nil {
		return nil, err
	}
	e := &Engine{interpreter: &interpreter{loop: eventloop.NewEventLoop(eventloop.EnableConsole(false)), fault: make(chan error, 1)}}
	ready := make(chan error, 1)
	e.loop.Start()
	e.loop.RunOnLoop(func(vm *goja.Runtime) {
		e.vm = vm
		_ = vm.Set("__archiveText", archiveText)
		_ = vm.Set("__encodeUTF8", func(s string) []byte { return []byte(s) })
		_ = vm.Set("process", map[string]any{"title": "tuxee"})
		started := time.Now()
		_ = vm.Set("performance", map[string]any{"now": func() float64 { return float64(time.Since(started).Microseconds()) / 1000 }})
		_ = vm.Set("__engineFault", func(value goja.Value) {
			select {
			case e.fault <- engineError(value):
			default:
			}
		})
		_, _ = vm.RunString(`globalThis.queueMicrotask = f => Promise.resolve().then(f).catch(e => __engineFault(e)); const timer = setTimeout; globalThis.setTimeout = (f, delay, ...args) => timer(() => {try { f(...args); } catch(e) { __engineFault(e); }}, delay); globalThis.console = { log(){}, warn(){}, error(){}, debug(){} };`)
		_, err := vm.RunProgram(program)
		ready <- err
	})
	if err = <-ready; err == nil {
		_, err = e.call("init", cols, rows)
	}
	if err != nil {
		e.loop.Terminate()
		return nil, err
	}
	return e, nil
}

func (e *Engine) call(name string, args ...any) (string, error) {
	// Only read-only operations may preserve a reusable viewer snapshot.
	switch name {
	case "capture", "checkpoint", "sampleArchive", "archive":
	default:
		e.cached = nil
	}
	if e.failed != nil {
		return "", e.failed
	}
	if e.native != nil {
		switch name {
		case "archive":
			return e.native.archive()
		case "sampleArchive":
			return "", nil
		}
	}
	type result struct {
		text string
		err  error
	}
	answer := make(chan result, 1)
	if !e.loop.RunOnLoop(func(vm *goja.Runtime) {
		api := vm.Get("tuxeeEngine").ToObject(vm)
		fn, ok := goja.AssertFunction(api.Get(name))
		if !ok {
			answer <- result{err: i18n.New("backend.terminal.missingDisplayOperation", i18n.Vars{"name": name})}
			return
		}
		values := make([]goja.Value, len(args))
		for i, arg := range args {
			values[i] = vm.ToValue(arg)
		}
		value, err := fn(api, values...)
		if err != nil {
			if exception, ok := err.(*goja.Exception); ok {
				err = engineError(exception.Value())
			}
			answer <- result{err: err}
			return
		}
		if _, ok := value.Export().(*goja.Promise); ok {
			obj := value.ToObject(vm)
			then, _ := goja.AssertFunction(obj.Get("then"))
			_, err = then(obj, vm.ToValue(func(c goja.FunctionCall) goja.Value {
				answer <- result{text: c.Argument(0).String()}
				return goja.Undefined()
			}), vm.ToValue(func(c goja.FunctionCall) goja.Value {
				answer <- result{err: engineError(c.Argument(0))}
				return goja.Undefined()
			}))
			if err != nil {
				answer <- result{err: err}
			}
		} else {
			answer <- result{text: value.String()}
		}
	}) {
		return "", i18n.New("backend.terminal.terminalDisplayIsClosed")
	}
	select {
	case r := <-answer:
		return r.text, r.err
	case err := <-e.fault:
		e.failed = err
		return "", err
	case <-time.After(10 * time.Second):
		e.failed = i18n.New("backend.terminal.terminalDisplayOperationTimedOut")
		e.vm.Interrupt("terminal display operation timed out")
		return "", e.failed
	}
}

func (e *Engine) Apply(data []byte, cols, rows int) (DisplayUpdate, error) {
	e.outputBytes.Add(uint64(len(data)))
	if e.native != nil {
		e.cached = nil
		var update DisplayUpdate
		if cols == 0 || e.native.resize(cols, rows) {
			used, u, err := e.native.consume(data)
			if err != nil || used == len(data) {
				return u, err
			}
			data = data[used:]
			update = u
			cols, rows = 0, 0
		}
		if err := e.handoff(nil); err != nil {
			return DisplayUpdate{}, err
		}
		tail, err := decodeUpdate(e.call("apply", data, cols, rows))
		if len(update.Reply) != 0 {
			tail.Reply = append(update.Reply, tail.Reply...)
			if len(tail.Reply) > 65536 {
				return DisplayUpdate{}, i18n.New("engine.terminalQueryResponseLimitExceeded")
			}
		}
		return tail, err
	}
	if data == nil {
		data = []byte{}
	}
	return decodeUpdate(e.call("apply", data, cols, rows))
}

func (e *Engine) Flush() (DisplayUpdate, error) {
	if e.native != nil {
		return DisplayUpdate{}, nil
	}
	return decodeUpdate(e.call("flush"))
}

func (e *Engine) SetBackground(color, foreground string) error {
	if e.native != nil {
		e.cached = nil
		return e.native.background(color, foreground)
	}
	_, err := e.call("background", color, foreground)
	return err
}

func decodeUpdate(text string, err error) (DisplayUpdate, error) {
	var update DisplayUpdate
	if err != nil {
		return update, err
	}
	err = json.Unmarshal([]byte(text), &update)
	return update, err
}

func (e *Engine) Capture() (json.RawMessage, error) {
	if e.native != nil {
		return e.native.snapshot(false)
	}
	return e.interpreterSnapshot("capture")
}

func (e *Engine) Checkpoint() (json.RawMessage, error) {
	if e.native != nil {
		return e.native.snapshot(true)
	}
	return e.interpreterSnapshot("checkpoint")
}

// Keep the decimal cell payload out of Goja strings. A single combined
// character would otherwise convert the entire JSON result to UTF-16.
func (e *Engine) interpreterSnapshot(operation string) (json.RawMessage, error) {
	var out bytes.Buffer
	if err := e.writeInterpreter(&out, operation); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

// Keep writer ownership on the caller: a timed-out event loop must never
// write to a checkpoint after the keeper client has discarded it.
func (e *Engine) writeInterpreter(w io.Writer, operation string) error {
	var parts [3]string
	var buffers [2][]interpreterRow
	var encodeErr error
	encode := func(prefix string, lines []*goja.Object, middle string, alternate []*goja.Object, suffix string) {
		parts = [3]string{prefix, middle, suffix}
		buffers[0], encodeErr = exportRows(lines)
		if encodeErr == nil {
			buffers[1], encodeErr = exportRows(alternate)
		}
	}
	if _, err := e.call(operation, encode); err != nil {
		return err
	}
	if encodeErr != nil {
		return encodeErr
	}
	size := len(parts[0]) + len(parts[1]) + len(parts[2])
	if size == 0 || size > MaxSnapshotBytes {
		return i18n.New("backend.terminal.terminalSnapshotExceedsItsByteLimit")
	}
	if out, ok := w.(*bytes.Buffer); ok {
		estimate := size + 4
		for _, rows := range buffers {
			for _, row := range rows {
				estimate += 80 + 13*row.Length
			}
		}
		out.Grow(min(estimate, MaxSnapshotBytes))
	}
	for i, rows := range buffers {
		if _, err := io.WriteString(w, parts[i]); err != nil {
			return err
		}
		// Bound the JSON encoder's scratch space, joining batches into one
		// v1 array. A zero-length alternate buffer must still encode as [].
		for first := true; ; first = false {
			n := min(64, len(rows))
			chunk, err := json.Marshal(rows[:n])
			if err != nil {
				return err
			}
			rows = rows[n:]
			if !first {
				chunk[0] = ','
			}
			if len(rows) > 0 {
				chunk = chunk[:len(chunk)-1]
			}
			size += len(chunk)
			if size > MaxSnapshotBytes {
				return i18n.New("backend.terminal.terminalSnapshotExceedsItsByteLimit")
			}
			if _, err = w.Write(chunk); err != nil {
				return err
			}
			if len(rows) == 0 {
				break
			}
		}
	}
	_, err := io.WriteString(w, parts[2])
	return err
}

func (e *Engine) Restore(data json.RawMessage) error {
	e.outputBytes.Store(uint64(len(data)))
	if len(data) > MaxSnapshotBytes {
		return i18n.New("backend.terminal.terminalSnapshotExceedsItsByteLimit")
	}
	if e.native != nil {
		if screen := restoreNative(data); screen != nil {
			e.native = screen
			e.cached = nil
			return nil
		}
		if data == nil {
			data = json.RawMessage{}
		}
		return e.handoff(data)
	}
	if meta, rows := splitCheckpointCells(data); rows != nil {
		decode := func(i int, target goja.Value) bool {
			dst, ok := target.Export().([]uint32)
			return ok && i >= 0 && i < len(rows) && rows[i].decode(dst)
		}
		result, err := e.call("restoreCells", string(meta), len(rows), decode)
		if err != nil || result != "retry" {
			return err
		}
	}
	_, err := e.call("restore", string(data))
	return err
}

func (e *Engine) Close() {
	if e.interpreter != nil {
		_, _ = e.call("close")
		e.loop.Terminate()
		e.interpreter = nil
	}
	e.native = nil
	e.cached = nil
	e.failed = i18n.New("backend.terminal.terminalDisplayIsClosed")
}

func engineError(value goja.Value) error {
	if object, ok := value.(*goja.Object); ok {
		text := object.Get("text")
		if text != nil && !goja.IsUndefined(text) && !goja.IsNull(text) {
			var message i18n.Message
			data, err := json.Marshal(text.Export())
			if err == nil && json.Unmarshal(data, &message) == nil && message.Key != "" {
				return i18n.New(message.Key, message.Vars)
			}
		}
	}
	return errors.New(value.String())
}
