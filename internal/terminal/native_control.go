package terminal

import (
	"bytes"
	"fmt"
	"slices"
	"strconv"
	"strings"
)

type nativeModes struct {
	graphics                                                            [4]bool
	level, sets                                                         int
	dcs                                                                 int
	sub, indices                                                        [32]int
	subLength                                                           int
	digitIsSub                                                          bool
	insert, noWrap, origin, reverseWrap, focus, syncOutput, initialized bool
	mouse, encoding, cursor                                             string
	blink                                                               bool
	body                                                                []byte
	palette                                                             *[259]uint32
	ext                                                                 uint32
	url, nextLink                                                       int
	links                                                               []nativeLink
	rich, unsafeHistory                                                 bool
	alt                                                                 *nativeBuffer // non-nil on a normal-buffer snapshot of the alternate screen
}
type cellExtra struct {
	Text string `json:"-"`
	Ext  uint32 `json:"ext"`
	URL  int    `json:"url"`
}
type linkLine struct {
	Buffer string `json:"buffer"`
	Line   int    `json:"line"`
}
type nativeLink struct {
	ID   int    `json:"id"`
	Key  string `json:"key,omitempty"`
	Data struct {
		URI string `json:"uri"`
		ID  string `json:"id,omitempty"`
	} `json:"data"`
	Lines []linkLine `json:"lines"`
}

func (s *nativeScreen) primary() *nativeScreen {
	if s.normal == nil {
		return s
	}
	n := *s
	n.alt = &s.nativeBuffer
	n.nativeBuffer = *s.normal
	n.normal = nil
	return &n
}
func (s *nativeScreen) packable() bool {
	if s.normal != nil {
		return false
	}
	if !s.rich {
		return true
	}
	// Rich data is not a permanent transport downgrade. Check once per
	// attachment, and resume packed recovery after it scrolls out or clears.
	scratch := make([]nativeCell, s.cols)
	for i := 0; i < s.used+s.rows; i++ {
		cells := s.row(i).unpack(scratch)
		for j, c := range cells {
			if c.extra != nil || !c.nativeStyle.valid() || c.char == wideTail && (j == 0 || nativeWidth(cells[j-1].char) != 2) {
				return false
			}
		}
	}
	s.rich = false
	return true
}
func (s *nativeScreen) combine(c rune) {
	if s.x == 0 {
		return
	}
	v := s.screen[s.y].cells
	if v == nil {
		return
	}
	i := s.x - 1
	if i > 0 && v[i].char == wideTail {
		i--
	}
	if v[i].char == wideTail {
		return
	}
	a := cellExtra{}
	if v[i].extra != nil {
		a = *v[i].extra
	}
	if a.Text == "" {
		if v[i].char == 0 {
			v[i].char = ' '
		}
		a.Text = string(v[i].char)
	}
	if len(a.Text) < 48 {
		a.Text += string(c)
	}
	v[i].extra = &a
	s.rich = true
	s.preceding = nativeWidth(v[i].char)*2 + 1
}
func (s *nativeScreen) defaultColor(id int) uint32 {
	if id == 256 && s.fg != 0 {
		return s.fg
	}
	if id == 257 && s.bg != 0 {
		return s.bg
	}
	return nativePalette[id]
}
func (s *nativeScreen) finishOSC(u *DisplayUpdate) {
	code, text, _ := strings.Cut(string(bytes.ToValidUTF8(s.body, nil)), ";")
	id, err := strconv.Atoi(code)
	if err != nil {
		return
	}
	switch id {
	case 0, 1, 2:
		if len(text) > maxNativeTitle {
			text = strings.ToValidUTF8(text[:maxNativeTitle], "")
		}
		if id != 1 {
			s.title = text
		}
		if id != 2 {
			s.icon = text
		}
	case 8:
		args, uri, ok := strings.Cut(text, ";")
		s.url = 0
		if s.ext == 0 {
			s.attr.bg &^= 1 << 28
		}
		if !ok || uri == "" || len(uri) > 4096 {
			return
		}
		b := "normal"
		if s.normal != nil {
			b = "alternate"
		}
		line := linkLine{b, s.used + s.y}
		l := nativeLink{ID: s.nextLink, Lines: []linkLine{line}}
		l.Data.URI = uri
		for _, arg := range strings.Split(args, ":") {
			if id, ok := strings.CutPrefix(arg, "id="); ok && id != "" {
				l.Data.ID = id
				l.Key = id + ";;" + uri
				break
			}
		}
		total, markers, existing := len(uri)+len(l.Key), 0, -1
		for i := range s.links {
			old := &s.links[i]
			total += len(old.Data.URI) + len(old.Key)
			markers += len(old.Lines)
			if l.Key != "" && old.Key == l.Key {
				existing = i
			}
		}
		if existing >= 0 {
			old := &s.links[existing]
			s.url = old.ID
			s.attr.bg |= 1 << 28
			if markers < 32768 && !slices.Contains(old.Lines, line) {
				old.Lines = append(old.Lines, line)
			}
			return
		}
		if markers >= 32768 || total > 1<<20 || len(s.links) >= 4096 {
			return
		}
		s.url = s.nextLink
		s.nextLink++
		s.attr.bg |= 1 << 28
		s.links = append(s.links, l)
	case 4, 10, 11, 12, 104, 110, 111, 112:
		if id == 104 && text == "" {
			if s.palette != nil {
				copy(s.palette[:256], nativePalette[:256])
			}
			return
		}
		idx := id%100 + 246
		if id == 4 || id == 104 {
			var num string
			num, text, _ = strings.Cut(text, ";")
			idx, err = strconv.Atoi(num)
			if err != nil || idx < 0 || idx >= 256 {
				return
			}
		}
		if text == "?" {
			s.colorReply(u, idx)
			return
		}
		v := s.defaultColor(idx)
		if id < 100 {
			if len(text) != 7 || text[0] != '#' {
				return
			}
			n, err := strconv.ParseUint(text[1:], 16, 24)
			if err != nil {
				return
			}
			v = uint32(n)<<8 | 255
		}
		if s.palette == nil {
			p := nativePalette
			p[256] = s.defaultColor(256)
			p[257] = s.defaultColor(257)
			s.palette = &p
		}
		s.palette[idx] = v
	}
}
func (s *nativeScreen) finishDCS(u *DisplayUpdate) {
	if s.dcs != 0x2471 {
		return
	}
	r := ""
	switch string(s.body) {
	case "r":
		r = fmt.Sprintf("%d;%dr", s.top+1, s.bottom+1)
	case "m":
		r = "0m"
	case " q":
		r = "2 q"
	case `"q`:
		r = `0"q`
	}
	if r == "" {
		u.Reply = append(u.Reply, "\x1bP0$r\x1b\\"...)
	} else {
		u.Reply = append(u.Reply, "\x1bP1$r"+r+"\x1b\\"...)
	}
}
func (s *nativeScreen) save() { s.savedX, s.savedY, s.saved = s.x, s.y+s.used, s.attr }
func (s *nativeScreen) restore() {
	s.x = min(s.savedX, s.cols-1)
	s.y = min(s.rows-1, max(0, s.savedY-s.used))
	s.attr = s.saved
}
func (s *nativeScreen) esc(c byte) {
	if s.collect != 0 {
		if s.collect >= '(' && s.collect <= '+' {
			i := s.collect - '('
			s.sets = max(s.sets, i+1)
			s.graphics[i] = c == '0'
			s.asciiG0 = true
		}
		return
	}
	switch c {
	case '=', '>':
		s.keypad = c == '='
	case '7':
		s.save()
	case '8':
		s.restore()
	case 'D', 'E':
		s.down(false)
		if c == 'E' {
			s.x = 0
		}
	case 'M':
		if s.y == s.top {
			s.shift(s.top, 1, true)
		} else {
			s.y = max(0, s.y-1)
		}
	case 'c':
		s.commit()
		n := newNativeScreen(s.cols, s.rows)
		n.History = s.History
		n.fg, n.bg = s.fg, s.bg
		n.unsafeHistory = true
		*s = *n
	}
}
func (s *nativeScreen) mode(id int, on bool) {
	switch id {
	case 1:
		s.cursorKeys = on
		if !on && s.Full {
			s.sample()
			s.Leaving = true
		}
	case 2:
		if on {
			s.graphics = [4]bool{}
			s.sets = 4
		}
	case 6:
		s.origin = on
		s.home()
	case 7:
		s.noWrap = !on
	case 25:
		s.hidden = !on
		if on && s.Leaving {
			s.commit()
			s.mark()
		}
	case 45:
		s.reverseWrap = on
	case 66:
		s.keypad = on
	case 9, 1000, 1002, 1003:
		s.mouse = ""
		if on {
			s.mouse = map[int]string{9: "X10", 1000: "VT200", 1002: "DRAG", 1003: "ANY"}[id]
		}
	case 1004:
		s.focus = on
	case 1006, 1016:
		s.encoding = ""
		if on {
			s.encoding = "SGR"
			if id == 1016 {
				s.encoding = "SGR_PIXELS"
			}
		}
	case 1048:
		if on {
			s.save()
		} else {
			s.restore()
		}
	case 47, 1047, 1049:
		s.unsafeHistory = true
		s.initialized = true
		if on && s.normal == nil {
			s.commit()
			s.mark()
			if id == 1049 {
				s.save()
			}
			b := s.nativeBuffer
			s.normal = &b
			s.nativeBuffer = nativeBuffer{x: b.x, y: b.y, bottom: s.rows - 1, screen: make([]nativeRow, s.rows)}
			for i := range s.screen {
				s.blank(&s.screen[i], 0, s.cols)
			}
		} else if !on && s.normal != nil {
			s.commit()
			s.nativeBuffer = *s.normal
			s.normal = nil
			s.trimMarkers(0)
			if id == 1049 {
				s.restore()
			}
		}
	case 2004:
		s.paste = on
	case 2026:
		s.syncOutput = on
	}
}
func (s *nativeScreen) home() {
	s.x, s.y = 0, 0
	if s.origin {
		s.y = s.top
	}
}
func (s *nativeScreen) eraseDisplay(mode int) {
	switch mode {
	case 3:
		s.unsafeHistory = true
		s.trimMarkers(s.used)
		s.history = nil
		s.first, s.used = 0, 0
		return
	case 0, 1, 2:
		first, end := s.used, s.used+s.rows
		if mode == 0 {
			first = s.used + s.y + 1
		}
		if mode == 1 {
			end = s.used + s.y
			s.screen[s.y].wrapped = false
		}
		s.adjustMarkers(0, first, end)
		if mode != 2 {
			s.eraseLine(mode)
		}
		for i := range s.screen {
			if mode == 0 && i <= s.y || mode == 1 && i >= s.y {
				continue
			}
			s.screen[i].wrapped = false
			s.blank(&s.screen[i], 0, s.cols)
		}
	}
}
func (s *nativeScreen) shift(start, n int, insert bool) {
	if start < s.top || start > s.bottom {
		return
	}
	r := s.screen[start : s.bottom+1]
	n = min(n, len(r))
	if insert {
		copy(r[n:], r)
		r = r[:n]
	} else {
		copy(r, r[n:])
		r = r[len(r)-n:]
	}
	for i := range r {
		r[i] = nativeRow{}
		s.blank(&r[i], 0, s.cols)
	}
}
func (s *nativeScreen) privateCSI(c byte, p []int, u *DisplayUpdate) bool {
	if s.collect == ' ' && c == 'q' && p[0] <= 6 {
		n := max(1, p[0])
		s.cursor = []string{"block", "underline", "bar"}[(n-1)/2]
		s.blink = n%2 == 1
		return true
	}
	if s.collect == '?'<<8|'$' && c == 'p' {
		m, ok := map[int]bool{1: s.cursorKeys, 6: s.origin, 7: !s.noWrap, 25: !s.hidden, 1004: s.focus, 1049: s.normal != nil, 2004: s.paste, 2026: s.syncOutput}[p[0]]
		v := 0
		if ok {
			v = 2
			if m {
				v = 1
			}
		}
		u.Reply = fmt.Appendf(u.Reply, "\x1b[?%d;%d$y", p[0], v)
		return true
	}
	return false
}
func (s *nativeScreen) control(c byte, p []int) bool {
	n := max(1, p[0])
	v := 1
	if len(p) > 1 {
		v = max(1, p[1])
	}
	top, bottom := 0, s.rows-1
	if s.origin {
		top, bottom = s.top, s.bottom
	}
	switch c {
	case 'H', 'f', 'd':
		if c == 'H' && s.normal == nil && s.hidden && s.cursorKeys && n == 1 && v == 1 {
			if !s.Full {
				s.commit()
				s.Full = true
			} else {
				s.sample()
			}
		}
		s.y = min(bottom, top+n-1)
		if c != 'd' {
			s.x = min(s.cols-1, v-1)
		}
	case 'A', 'F':
		if s.y >= s.top {
			top = s.top
		}
		s.y = max(top, s.y-n)
		if c == 'F' {
			s.x = 0
		}
	case 'B', 'e', 'E':
		if s.y <= s.bottom {
			bottom = s.bottom
		}
		s.y = min(bottom, s.y+n)
		if c == 'E' {
			s.x = 0
		}
	case 'a':
		s.x = min(s.cols-1, s.x+n)
	case '`':
		s.x = min(s.cols-1, n-1)
	case 'I':
		s.x = min(s.cols-1, (s.x/8+n)*8)
	case 'Z':
		s.x = max(0, ((s.x-1)/8+1-n)*8)
	case 's':
		s.save()
	case 'u':
		s.restore()
	case 'r':
		if len(p) < 2 || p[1] == 0 {
			v = s.rows
		}
		if n < v && v <= s.rows {
			s.top, s.bottom = n-1, v-1
			s.home()
		}
	case 'L', 'M':
		s.shift(s.y, n, c == 'L')
		s.x = 0
	case 'S', 'T':
		s.shift(s.top, n, c == 'T')
	case 'h', 'l':
		if p[0] == 4 {
			s.insert = c == 'h'
		}
	case 'b':
		if s.preceding != 0 && s.x > 0 && s.screen[s.y].cells != nil {
			a := s.screen[s.y].cells[s.x-1].char
			if a != 0 && a != wideTail {
				for range min(n, s.cols) {
					s.print(a, nativeWidth(a))
				}
			}
		}
	default:
		return false
	}
	s.x = min(s.x, s.cols-1)
	return true
}
