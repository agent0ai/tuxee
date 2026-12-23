package terminal

import (
	_ "embed"
	"encoding/json"
	"errors"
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
	loop        *eventloop.EventLoop
	vm          *goja.Runtime
	fault       chan error
	failed      error
}

type DisplayUpdate struct {
	Reply        []byte `json:"reply"`
	Synchronized bool   `json:"synchronized"`
}

// The interpreter exports Uint32Array as []uint32 without boxing each cell.
// Marshal synchronously while the event loop owns the detached line buffers.
func encodeLines(lines []*goja.Object) (string, error) {
	type row struct {
		Wrapped  bool     `json:"wrapped"`
		Length   int      `json:"length"`
		Data     []uint32 `json:"data"`
		Combined any      `json:"combined"`
		Extended any      `json:"extended"`
	}
	rows := make([]row, len(lines))
	for i, line := range lines {
		data, ok := line.Get("data").Export().([]uint32)
		if !ok {
			return "", i18n.New("engine.invalidTerminalLine")
		}
		rows[i] = row{line.Get("wrapped").ToBoolean(), len(data) / 3, data, line.Get("combined").Export(), line.Get("extended").Export()}
	}
	data, err := json.Marshal(rows)
	return string(data), err
}

func NewEngine(cols, rows int) (*Engine, error) {
	program, err := compiledEngine()
	if err != nil {
		return nil, err
	}
	e := &Engine{loop: eventloop.NewEventLoop(eventloop.EnableConsole(false)), fault: make(chan error, 1)}
	ready := make(chan error, 1)
	e.loop.Start()
	e.loop.RunOnLoop(func(vm *goja.Runtime) {
		e.vm = vm
		_ = vm.Set("__archiveText", archiveText)
		_ = vm.Set("__encodeLines", encodeLines)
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
	if data == nil {
		data = []byte{}
	}
	return decodeUpdate(e.call("apply", data, cols, rows))
}

func (e *Engine) Flush() (DisplayUpdate, error) { return decodeUpdate(e.call("flush")) }

func (e *Engine) SetBackground(color, foreground string) error {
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
	s, err := e.call("capture")
	if len(s) > MaxSnapshotBytes {
		return nil, i18n.New("backend.terminal.terminalSnapshotExceedsItsByteLimit")
	}
	return json.RawMessage(s), err
}

func (e *Engine) Checkpoint() (json.RawMessage, error) {
	s, err := e.call("checkpoint")
	if len(s) > MaxSnapshotBytes {
		return nil, i18n.New("backend.terminal.terminalSnapshotExceedsItsByteLimit")
	}
	return json.RawMessage(s), err
}

func (e *Engine) Restore(data json.RawMessage) error {
	e.outputBytes.Store(uint64(len(data)))
	if len(data) > MaxSnapshotBytes {
		return i18n.New("backend.terminal.terminalSnapshotExceedsItsByteLimit")
	}
	_, err := e.call("restore", string(data))
	return err
}

func (e *Engine) Close() { _, _ = e.call("close"); e.loop.Terminate() }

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
