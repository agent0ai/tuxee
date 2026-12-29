package terminal

import (
	"bytes"
	"encoding/json"
	"strconv"
	"unicode/utf8"
)

// Both v1 writers emit the same rows, but xterm puts the alternate buffer
// after the normal buffer. Only normalize key order in bounded metadata.
// Compare the entire envelope, including archive and palette, before loading
// cells. Never install a partially decoded buffer.
func restoreNative(data []byte) *nativeScreen {
	if s := restoreSimple(data); s != nil {
		return s
	}
	return restoreRich(data)
}
func restoreSimple(data []byte) *nativeScreen {
	const marker = `"lines":[{"wrapped":`
	cut := bytes.Index(data[:min(len(data), 32768)], []byte(marker))
	if cut < 0 {
		return nil
	}
	cut += len(`"lines":[`)
	// Never search unbounded history for metadata, or unmarshal cell arrays.
	end := bytes.LastIndex(data[max(cut, len(data)-32768):], []byte(`]},"alternate":`))
	legacy := end >= 0
	if legacy {
		end += max(cut, len(data)-32768)
	} else {
		end = len(data)
	}
	meta := bytes.Clone(data[:cut])
	if legacy {
		meta = append(meta, data[end:]...)
	} else {
		meta = append(meta, `]}}}`...)
	}
	var cp struct {
		Display struct {
			Cols, Rows  int
			Title, Icon string
			Charset     struct{ Charsets []json.RawMessage }
			Normal      struct {
				Geometry struct{ X, Y, Ybase int }
				Tabs     map[int]bool
			}
			UTF8Interim [3]byte
			Attr, Erase struct{ Fg, Bg uint32 }
			Hidden      bool
			DecModes    struct{ BracketedPasteMode, ApplicationCursorKeys, ApplicationKeypad bool }
			Parser      struct {
				Preceding, State, Collect int
				Params                    struct {
					Length int
					Params [32]int
				}
			}
			Palette struct{ Colors [259]uint32 }
		}
	}
	if json.Unmarshal(meta, &cp) != nil {
		return nil
	}
	d := cp.Display
	g := d.Normal.Geometry
	if !validSize(d.Cols, d.Rows) || g.X < 0 || g.X > d.Cols || g.Y < 0 || g.Y >= d.Rows || g.Ybase < 0 || g.Ybase > 0 && g.Y != d.Rows-1 {
		return nil
	}
	s := newNativeScreen(d.Cols, d.Rows)
	for x := range d.Normal.Tabs {
		if x < 0 || x >= 500 {
			return nil
		}
		s.tabCols = max(s.tabCols, x+1)
	}
	s.interim = d.UTF8Interim
	if pending := bytes.TrimRight(s.interim[:], "\x00"); len(pending) > 0 && (utf8.FullRune(pending) || d.Parser.State != ground) {
		return nil
	}
	if g.Ybase > s.limit() {
		return nil
	}
	s.x, s.y, s.used = g.X, g.Y, g.Ybase
	s.attr = nativeStyle{d.Attr.Fg, d.Attr.Bg}
	s.erase = d.Erase.Bg
	if len(d.Title) > maxNativeTitle || len(d.Icon) > maxNativeTitle {
		return nil
	}
	s.title, s.icon = d.Title, d.Icon
	s.asciiG0 = len(d.Charset.Charsets) == 1
	s.paste, s.hidden = d.DecModes.BracketedPasteMode, d.Hidden
	s.cursorKeys, s.keypad = d.DecModes.ApplicationCursorKeys, d.DecModes.ApplicationKeypad
	s.fg, s.bg = d.Palette.Colors[256], d.Palette.Colors[257]
	if s.fg&255 != 255 || s.bg&255 != 255 || !s.attr.valid() || s.erase > colorMask {
		return nil
	}
	p := d.Parser
	s.state, s.collect, s.preceding = p.State, p.Collect, p.Preceding
	s.params, s.length = p.Params.Params, p.Params.Length
	if s.state != ground && s.state != escape && s.state != csiEntry && s.state != csiParam || s.collect != 0 && s.collect != '?' && s.collect != '>' && s.collect != '=' && !(s.collect == '(' && s.state == ground && s.asciiG0) || s.preceding != 0 && s.preceding != 2 && s.preceding != 4 || s.length < 1 || s.length > len(s.params) {
		return nil
	}
	for _, v := range s.params {
		if v < 0 || v > 9999999 {
			return nil
		}
	}
	prefix, suffix, err := s.envelope(true)
	if err != nil {
		return nil
	}
	if legacy {
		if !sameMetadata(meta, append(prefix, suffix...)) {
			return nil
		}
	} else {
		end -= len(suffix)
		if len(prefix) != cut || end < cut || !bytes.HasPrefix(data, prefix) || !bytes.HasSuffix(data, suffix) {
			return nil
		}
	}
	input := cellReader(data[cut:end])
	scratch := make([]nativeCell, s.cols)
	length := `,"length":` + strconv.Itoa(s.cols) + `,"data":[`
	for i := 0; i < s.used+s.rows; i++ {
		if i > 0 && !input.take(",") {
			return nil
		}
		if !input.take(`{"wrapped":`) {
			return nil
		}
		wrapped := input.take("true")
		if !wrapped && !input.take("false") || !input.take(length) {
			return nil
		}
		wide := false
		for j := range scratch {
			if j > 0 && !input.take(",") {
				return nil
			}
			content, ok := input.number()
			if !ok || !input.take(",") {
				return nil
			}
			fg, ok := input.number()
			if !ok || !input.take(",") {
				return nil
			}
			bg, ok := input.number()
			style := nativeStyle{fg, bg}
			if !ok || !style.valid() {
				return nil
			}
			c := rune(content & 0x1fffff)
			if wide {
				if content != 0 {
					return nil
				}
				c = wideTail
				wide = false
			} else {
				width := 1
				if c != 0 {
					if c < 32 || c >= 127 && c < 160 || !utf8.ValidRune(c) {
						return nil
					}
					if c >= 128 {
						width = nativeWidth(c)
					}
				}
				if width == 0 || content != uint32(width<<22)|uint32(c) {
					return nil
				}
				wide = width == 2
			}
			scratch[j] = nativeCell{c, style, nil}
		}
		if wide || !input.take(`],"combined":{},"extended":{}}`) {
			return nil
		}
		row := nativeRow{wrapped: wrapped, cells: scratch}
		if i < s.used {
			s.storeRow(i, row)
		} else if i-s.used <= s.y {
			row.cells = append([]nativeCell(nil), scratch...)
			s.screen[i-s.used] = row
		} else {
			if wrapped {
				return nil
			}
			for _, c := range scratch {
				if c != (nativeCell{}) {
					return nil
				}
			}
		}
	}
	if len(input) != 0 {
		return nil
	}
	return s
}

func (a nativeStyle) valid() bool { return a.fg&0xf0000000 == 0 && a.bg&0xf0000000 == 0 }

type cellReader []byte

func (r *cellReader) take(s string) bool {
	if !bytes.HasPrefix(*r, []byte(s)) {
		return false
	}
	*r = (*r)[len(s):]
	return true
}

func (r *cellReader) number() (uint32, bool) {
	p := *r
	var v uint64
	i := 0
	for i < len(p) && p[i] >= '0' && p[i] <= '9' {
		if i == 10 {
			return 0, false
		}
		v = v*10 + uint64(p[i]-'0')
		i++
	}
	*r = p[i:]
	return uint32(v), i > 0 && v <= 0xffffffff && (i == 1 || p[0] != '0')
}

func sameMetadata(a, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	canonical := func(data []byte) []byte {
		var obj map[string]any
		decoder := json.NewDecoder(bytes.NewReader(data))
		decoder.UseNumber()
		if decoder.Decode(&obj) != nil {
			return nil
		}
		out, err := json.Marshal(obj)
		if err != nil || len(out) != len(data) {
			return nil
		}
		return out
	}
	x := canonical(a)
	return x != nil && bytes.Equal(x, canonical(b))
}

// Split the two v1 writers' dense cell arrays from the interpreter metadata.
// A NUL cannot occur in a JSON string without this exact escape. If present
// already, leave the original document entirely to the regular JSON reader.
func splitCheckpointCells(data []byte) ([]byte, []cellReader) {
	const field = `,"data":[`
	if len(data) < 64<<10 || bytes.Contains(data, []byte(`\u0000`)) {
		return nil, nil
	}
	var meta []byte
	var rows []cellReader
	for {
		i := bytes.Index(data, []byte(field))
		if i < 0 {
			break
		}
		i += len(field) - 1
		// Only shorten ordinary v1 rows. A uint32 has at most ten digits.
		end := bytes.IndexByte(data[i:min(len(data), i+2+1500*11)], ']')
		if end < 0 || !bytes.HasPrefix(data[i+end:], []byte(`],"combined":`)) || len(rows) >= 5400 {
			return nil, nil
		}
		rows = append(rows, data[i+1:i+end])
		meta = append(meta, data[:i]...)
		meta = append(meta, `"\u0000`...)
		meta = strconv.AppendInt(meta, int64(len(rows)-1), 10)
		meta = append(meta, '"')
		data = data[i+end+1:]
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return append(meta, data...), rows
}

func (r cellReader) decode(dst []uint32) bool {
	for i := range dst {
		if i != 0 && !r.take(",") {
			return false
		}
		n, ok := r.number()
		if !ok {
			return false
		}
		dst[i] = n
	}
	return len(r) == 0
}
