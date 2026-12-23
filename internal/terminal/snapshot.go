package terminal

import (
	"bytes"
	"compress/flate"
	"encoding/json"
	"io"
)

// A reconnect or a second viewer of an idle shell needs the same display.
// Keep only a small compressed copy, never history-sized JSON or disk files.
// Engine calls are serialized by the session output lock.
type snapshotCache struct {
	packed []byte
	size   int
}

func (c *snapshotCache) Write(p []byte) (int, error) {
	if len(c.packed)+len(p) > 128<<10 {
		return 0, io.ErrShortWrite
	}
	c.packed = append(c.packed, p...)
	return len(p), nil
}

func (e *Engine) viewerSnapshot() (json.RawMessage, error) {
	if c := e.cached; c != nil && e.failed == nil {
		r := flate.NewReader(bytes.NewReader(c.packed))
		data := make([]byte, c.size)
		_, err := io.ReadFull(r, data)
		r.Close()
		if err == nil {
			return data, nil
		}
		e.cached = nil
	}
	data, err := e.Capture()
	if err != nil || len(data) <= 256<<10 {
		return data, err
	}
	c := &snapshotCache{size: len(data)}
	w, _ := flate.NewWriter(c, flate.BestSpeed)
	if _, err := w.Write(data); err == nil && w.Close() == nil {
		e.cached = c
	}
	return data, nil
}
