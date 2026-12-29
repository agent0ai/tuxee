package terminal

import (
	"bytes"
	"encoding/json"
	"strconv"
	"strings"
	"unicode/utf8"
)

type wireAttr struct {
	Fg  int32  `json:"fg"`
	Bg  int32  `json:"bg"`
	Ext uint32 `json:"ext"`
	URL int    `json:"url"`
}

func (a wireAttr) style() nativeStyle { return nativeStyle{uint32(a.Fg), uint32(a.Bg)} }

type wireRow struct {
	Wrapped  bool              `json:"wrapped"`
	Length   int               `json:"length"`
	Data     []uint32          `json:"data"`
	Combined map[int]string    `json:"combined"`
	Extended map[int]cellExtra `json:"extended"`
}

func (r *wireRow) extras(cells []nativeCell) {
	r.Combined = map[int]string{}
	r.Extended = map[int]cellExtra{}
	for j, c := range cells {
		if a := c.extra; a != nil {
			if a.Text != "" {
				r.Combined[j] = a.Text
			}
			if a.Ext != 0 || a.URL != 0 {
				r.Extended[j] = *a
			}
		}
	}
}
func appendExtras(out []byte, cells []nativeCell) []byte {
	for _, c := range cells {
		if c.extra != nil {
			var row wireRow
			row.extras(cells)
			v, _ := json.Marshal(row.Combined)
			w, _ := json.Marshal(row.Extended)
			out = append(out, `],"combined":`...)
			out = append(out, v...)
			out = append(out, `,"extended":`...)
			out = append(out, w...)
			return append(out, '}')
		}
	}
	return append(out, `],"combined":{},"extended":{}}`...)
}
func (s *nativeScreen) altRows() any {
	if s.alt == nil {
		return []wireRow{}
	}
	out := make([]wireRow, s.rows)
	buf := make([]nativeCell, s.cols)
	for i, r := range s.alt.screen {
		v := r.unpack(buf)
		row := &out[i]
		row.Wrapped = r.wrapped
		row.Length = s.cols
		row.Data = make([]uint32, 3*s.cols)
		for j, c := range v {
			row.Data[3*j], row.Data[3*j+1], row.Data[3*j+2] = cellContent(v, j), c.fg, c.bg
		}
		row.extras(v)
	}
	return out
}

type oscHandler struct {
	Data     string `json:"data"`
	HitLimit bool   `json:"hitLimit"`
}
type oscState struct {
	ID     int          `json:"id"`
	State  int          `json:"state"`
	Active []oscHandler `json:"active"`
}

func (s *nativeScreen) oscState() any {
	o := oscState{ID: -1, Active: []oscHandler{}}
	if s.state == 8 {
		o.State = 1
	}
	if s.state == 8 && len(s.body) > 0 {
		code, value, ok := strings.Cut(string(s.body), ";")
		o.ID, _ = strconv.Atoi(code)
		o.State = 1
		if ok {
			o.State = 2
			switch o.ID {
			case 0, 1, 2, 4, 8, 10, 11, 12, 104, 110, 111, 112:
				o.Active = append(o.Active, oscHandler{Data: value})
			}
		}
	}
	return o
}
func (s *nativeScreen) geometry(alt bool) any {
	b := &s.nativeBuffer
	if alt {
		b = s.alt
		if b == nil {
			b = &nativeBuffer{bottom: s.rows - 1}
		}
	}
	return map[string]int{"x": b.x, "y": b.y, "scrollTop": b.top, "scrollBottom": b.bottom, "savedX": b.savedX, "savedY": b.savedY, "ybase": b.used, "ydisp": b.used}
}
func (s *nativeScreen) archiveSuffix() []byte {
	a := s.transcript
	a.HiddenCursor = s.hidden
	if a.History == nil {
		a.History = []textRow{}
	}
	if a.Alternate == nil {
		a.Alternate = []textRow{}
	}
	v, _ := json.Marshal(a)
	return append(append([]byte(`]}},"archive":`), v...), '}')
}

type wireBuffer struct {
	Geometry   struct{ X, Y, ScrollTop, ScrollBottom, SavedX, SavedY, Ybase int }
	SavedAttrs wireAttr
	Tabs       map[int]bool
	Lines      []wireRow
}

func (s *nativeScreen) loadBuffer(b wireBuffer, alt bool) bool {
	g := b.Geometry
	if g.X < 0 || g.X > s.cols || g.Y < 0 || g.Y >= s.rows || g.Ybase < 0 || g.Ybase > s.limit() || alt && g.Ybase != 0 || g.ScrollTop < 0 || g.ScrollBottom < g.ScrollTop || g.ScrollBottom >= s.rows || g.SavedX < 0 || g.SavedX > 500 || g.SavedY < 0 || g.SavedY > 5200 || len(b.Lines) != g.Ybase+s.rows {
		return false
	}
	s.x, s.y, s.used = g.X, g.Y, g.Ybase
	s.top, s.bottom = g.ScrollTop, g.ScrollBottom
	s.savedX, s.savedY, s.saved = g.SavedX, g.SavedY, b.SavedAttrs.style()
	for x := range b.Tabs {
		if x < 0 || x >= 500 {
			return false
		}
		s.tabCols = max(s.tabCols, x+1)
	}
	for i, r := range b.Lines {
		if r.Length != s.cols || len(r.Data) != 3*s.cols {
			return false
		}
		v := make([]nativeCell, s.cols)
		for j := range v {
			n := r.Data[3*j]
			ch := rune(n & 0x1fffff)
			a := r.Extended[j]
			a.Text = r.Combined[j]
			if n == 0 {
				ch = wideTail
				if j == 0 || r.Data[3*j-3]>>22 != 2 {
					s.rich = true
				}
			} else if a.Text != "" {
				ch, _ = utf8.DecodeRuneInString(a.Text)
				if ch < 32 || len(a.Text) > 52 {
					return false
				}
			} else if !utf8.ValidRune(ch) || ch != 0 && (ch < 32 || ch >= 127 && ch < 160) {
				return false
			}
			if (r.Data[3*j+1]|r.Data[3*j+2])>>28 != 0 {
				s.rich = true
			}
			v[j] = nativeCell{ch, nativeStyle{r.Data[3*j+1], r.Data[3*j+2]}, nil}
			if a != (cellExtra{}) {
				s.rich = true
				v[j].extra = &a
			}
		}
		row := nativeRow{cells: v, wrapped: r.Wrapped}
		if i < g.Ybase {
			s.storeRow(i, row)
		} else {
			s.screen[i-g.Ybase] = row
		}
	}
	return true
}

// Rich v1 snapshots retain the browser ABI. Validate bounds before allocating
// screen rows, then compare the entire reconstructed checkpoint, not a subset.
func restoreRich(data []byte) *nativeScreen {
	var cp struct {
		Archive transcript
		Display struct {
			Cols, Rows          int
			Active, Title, Icon string
			Normal, Alternate   wireBuffer
			Attr, Erase         wireAttr
			Hidden, Initialized bool
			Charset             struct {
				Glevel   int
				Charsets []json.RawMessage
			}
			UTF8Interim [3]byte
			Palette     struct{ Colors, Defaults [259]uint32 }
			Links       []nativeLink
			NextLinkID  int
			Mouse       struct{ Protocol, Encoding string }
			Modes       struct{ InsertMode bool }
			DecModes    struct {
				BracketedPasteMode, ApplicationCursorKeys, ApplicationKeypad, Origin, ReverseWraparound, SendFocus, SynchronizedOutput, Wraparound, CursorBlink bool
				CursorStyle                                                                                                                                     string
			}
			Parser struct {
				State, Collect, Preceding int
				Params                    wireParams
				Dcs                       wireDCS
				Osc                       oscState
			}
		}
	}
	if json.Unmarshal(data, &cp) != nil {
		return nil
	}
	d := cp.Display
	if !validSize(d.Cols, d.Rows) || len(d.Title) > maxNativeTitle || len(d.Icon) > maxNativeTitle || len(d.Links) > 4096 || d.NextLinkID < 1 || d.NextLinkID > 1<<52 {
		return nil
	}
	s := newNativeScreen(d.Cols, d.Rows)
	if !s.loadBuffer(d.Normal, false) {
		return nil
	}
	s.transcript = cp.Archive
	if len(s.History) > 5000 || len(s.Alternate) > 5000 || s.Column < 0 || s.Column > 512000 || s.Boundary != nil && (*s.Boundary < 0 || *s.Boundary >= s.used+s.rows) {
		return nil
	}
	for _, lines := range [][]textRow{s.History, s.Alternate} {
		for _, r := range lines {
			if r.Cells < 0 || r.Cells > 512000 || len(r.Text) > 512000 {
				return nil
			}
		}
	}
	if d.Active == "alternate" {
		b := s.nativeBuffer
		s.normal = &b
		s.nativeBuffer = nativeBuffer{screen: make([]nativeRow, s.rows)}
		if !s.loadBuffer(d.Alternate, true) {
			return nil
		}
	}
	s.attr = d.Attr.style()
	s.ext, s.url = d.Attr.Ext, d.Attr.URL
	s.erase = uint32(d.Erase.Bg)
	s.fg, s.bg = d.Palette.Defaults[256], d.Palette.Defaults[257]
	if d.Palette.Colors != d.Palette.Defaults {
		s.palette = &d.Palette.Colors
	}
	markers := 0
	for _, l := range d.Links {
		markers += len(l.Lines)
		if markers > 32768 || l.ID < 1 || l.ID >= d.NextLinkID {
			return nil
		}
		for _, line := range l.Lines {
			if line.Line < 0 || line.Line >= 5200 || line.Buffer != "normal" && line.Buffer != "alternate" {
				return nil
			}
		}
	}
	s.links, s.nextLink = d.Links, d.NextLinkID
	s.interim = d.UTF8Interim
	s.hidden, s.initialized = d.Hidden, d.Initialized
	s.title, s.icon = d.Title, d.Icon
	s.level = d.Charset.Glevel
	s.sets = len(d.Charset.Charsets)
	if s.level < 0 || s.level >= 4 || s.sets > 4 {
		return nil
	}
	for i, ch := range d.Charset.Charsets {
		s.graphics[i] = string(ch) != "null"
	}
	s.asciiG0 = s.sets > 0
	s.mouse, s.encoding = d.Mouse.Protocol, d.Mouse.Encoding
	s.insert = d.Modes.InsertMode
	m := d.DecModes
	s.paste, s.cursorKeys, s.keypad = m.BracketedPasteMode, m.ApplicationCursorKeys, m.ApplicationKeypad
	s.origin, s.reverseWrap, s.focus, s.syncOutput, s.noWrap = m.Origin, m.ReverseWraparound, m.SendFocus, m.SynchronizedOutput, !m.Wraparound
	s.cursor, s.blink = m.CursorStyle, m.CursorBlink
	p := d.Parser
	s.state, s.collect, s.preceding = p.State, p.Collect, p.Preceding
	s.params, s.length = p.Params.Params, p.Params.Length
	if s.length < 1 || s.length > 32 || s.state < 0 || s.state > 13 {
		return nil
	}
	s.sub, s.indices, s.subLength, s.digitIsSub = p.Params.Sub, p.Params.Indices, p.Params.SubLength, p.Params.DigitIsSub
	if s.subLength < 0 || s.subLength > 32 || s.digitIsSub && s.subLength == 0 {
		return nil
	}
	if s.state == 9 && (s.length != 1 || s.params[0] != 0 || s.collect != 0 || s.subLength != 0) {
		return nil
	}
	for _, v := range s.sub {
		if v < -1 || v > 2147483647 {
			return nil
		}
	}
	for i, idx := range s.indices {
		if i < s.length && (idx&255 > s.subLength || i == s.length-1 && idx&255 != s.subLength) {
			return nil
		}
		if idx < 0 || idx>>8 > idx&255 || idx&255 > 32 {
			return nil
		}
	}
	s.dcs = p.Dcs.ID
	if s.state == 13 && len(p.Dcs.Active) > 0 {
		s.body = []byte(p.Dcs.Active[0].Data)
	}
	for _, n := range s.params {
		if n < 0 || n > 2147483647 {
			return nil
		}
	}
	if s.state == 8 && p.Osc.State != 0 && p.Osc.ID >= 0 {
		s.body = strconv.AppendInt(nil, int64(p.Osc.ID), 10)
		if p.Osc.State == 2 {
			s.body = append(s.body, ';')
			if len(p.Osc.Active) > 0 {
				s.body = append(s.body, p.Osc.Active[0].Data...)
			}
		}
	}
	check, err := s.snapshot(true)
	if err != nil || !bytes.Equal(check, data) && !sameMetadata(data, check) {
		return nil
	}
	return s
}

var decGraphics = []rune("◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·")
var decTable = func() map[string]string {
	m := map[string]string{}
	for i, r := range decGraphics {
		m[string(rune(96+i))] = string(r)
	}
	return m
}()

func (s *nativeScreen) charset() any {
	n := s.sets
	if s.asciiG0 {
		n = max(n, 1)
	}
	sets := make([]any, n)
	for i := range sets {
		if s.graphics[i] {
			sets[i] = decTable
		}
	}
	v := map[string]any{"glevel": s.level, "charsets": sets}
	if s.graphics[s.level] {
		v["charset"] = decTable
	}
	return v
}

type wireParams struct {
	Params          [32]int `json:"params"`
	Length          int     `json:"length"`
	Sub             [32]int `json:"sub"`
	Indices         [32]int `json:"indices"`
	SubLength       int     `json:"subLength"`
	DigitIsSub      bool    `json:"digitIsSub"`
	RejectDigits    bool    `json:"rejectDigits"`
	RejectSubDigits bool    `json:"rejectSubDigits"`
}

func (s *nativeScreen) parameters() any {
	return wireParams{Params: s.params, Length: s.length, Sub: s.sub, Indices: s.indices, SubLength: s.subLength, DigitIsSub: s.digitIsSub}
}

type wireDCS struct {
	ID     int          `json:"id"`
	Active []dcsHandler `json:"active"`
}
type dcsHandler struct {
	oscHandler
	Params wireParams `json:"params"`
}

func (s *nativeScreen) dcsState() any {
	v := wireDCS{ID: s.dcs, Active: []dcsHandler{}}
	if s.dcs == 0x2471 {
		v.Active = append(v.Active, dcsHandler{oscHandler{Data: string(s.body)}, wireParams{Length: 1}})
	}
	return v
}
