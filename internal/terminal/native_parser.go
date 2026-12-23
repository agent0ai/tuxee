package terminal

import (
	"bytes"
	"strconv"
	"tuxee/internal/i18n"
	"unicode/utf8"
)

// State numbers, SGR flags and cell color modes match xterm 6's snapshot ABI.
const (
	ground    = 0
	escape    = 1
	csiEntry  = 3
	csiParam  = 4
	colorMask = 0x3ffffff
	// Pinned xterm changes only mode and low byte for indexed colors.
	// Preserve the unused middle bytes from a previous RGB attribute.
	indexedMask = 0x30000ff
)

func (s *nativeScreen) consume(p []byte) (int, DisplayUpdate, error) {
	u := DisplayUpdate{Reply: []byte{}}
	start := 0
	if s.interim[0] != 0 {
		// xterm 6 treats a saved 0x80 as the end of its partial sequence.
		// Let that decoder handle this case and all malformed continuations.
		var buf [utf8.UTFMax]byte
		n := 0
		for _, c := range s.interim {
			if c == 0 {
				break
			}
			if c == 0x80 {
				return 0, u, nil
			}
			buf[n] = c
			n++
		}
		chunk := buf[:n+copy(buf[n:], p)]
		if !utf8.FullRune(chunk) {
			copy(s.interim[:], chunk)
			return len(p), u, nil
		}
		r, size := utf8.DecodeRune(chunk)
		if size == 1 || r < 0xa0 || r == 0xfeff || nativeWidth(r) == 0 {
			return 0, u, nil
		}
		s.print(r, nativeWidth(r))
		clear(s.interim[:])
		start = size - n
	}
	for i := start; i < len(p); i++ {
		c := p[i]
		switch s.state {
		case ground:
			switch {
			case c >= 32 && c <= 126:
				s.print(rune(c), 1)
			case c == '\r':
				s.x = 0
				s.preceding = 0
			case c == 0 || c == '\a':
				s.preceding = 0
			case c == '\b':
				s.x = max(0, min(s.x, s.cols-1)-1)
				s.preceding = 0
			case c == '\n' || c == '\v' || c == '\f':
				s.down(false)
				s.x = min(s.x, s.cols-1)
				s.preceding = 0
			case c == '\t':
				if s.x < s.cols {
					s.x = min((s.x/8+1)*8, s.cols-1)
				}
				s.preceding = 0
			case c == 27:
				s.state = escape
				s.params[0] = 0
				s.length = 1
				s.collect = 0
			case c >= utf8.RuneSelf:
				if !utf8.FullRune(p[i:]) {
					copy(s.interim[:], p[i:])
					return len(p), u, nil
				}
				r, n := utf8.DecodeRune(p[i:])
				if n == 1 || r < 0xa0 || r == 0xfeff {
					return i, u, nil
				}
				width := nativeWidth(r)
				if width == 0 {
					return i, u, nil
				}
				s.print(r, width)
				i += n - 1
			default:
				return i, u, nil
			}
		case escape:
			if c == '(' && i+1 < len(p) && p[i+1] == 'B' {
				// Explicitly designating ASCII leaves a slot in xterm's G0 table.
				s.asciiG0 = true
				s.collect, s.state, s.preceding = '(', ground, 0
				i++
				continue
			}
			if c == ']' {
				n := s.osc(p[i+1:], &u)
				if n == 0 {
					return i, u, nil
				}
				if len(u.Reply) > 65536 {
					return i, u, i18n.New("engine.terminalQueryResponseLimitExceeded")
				}
				i += n
				s.state, s.preceding = ground, 0
				continue
			}
			if c == '=' || c == '>' {
				s.keypad = c == '='
				s.state, s.preceding = ground, 0
				continue
			}
			if c != '[' {
				return i, u, nil
			}
			s.state = csiEntry
		case csiEntry, csiParam:
			switch {
			case (c == '?' || c == '>' || c == '=') && s.state == csiEntry:
				s.collect = int(c)
				s.state = csiParam
			case c >= '0' && c <= '9':
				n := s.params[s.length-1]
				if n > 999999 {
					return i, u, nil
				}
				s.params[s.length-1] = n*10 + int(c-'0')
				s.state = csiParam
			case c == ';' && s.length < len(s.params):
				s.params[s.length] = 0
				s.length++
				s.state = csiParam
			default:
				if !s.dispatch(c, &u) {
					return i, u, nil
				}
				if len(u.Reply) > 65536 {
					return i, u, i18n.New("engine.terminalQueryResponseLimitExceeded")
				}
				s.state = ground
				s.preceding = 0
			}
		}
	}
	return len(p), u, nil
}

const maxNativeTitle = 1024

// Handle only complete, bounded OSCs. On a partial string or unknown command
// leave the parser at ESC so xterm receives the original introducer and body.
func (s *nativeScreen) osc(p []byte, u *DisplayUpdate) int {
	end := bytes.IndexAny(p[:min(len(p), maxNativeTitle+3)], "\a\x1b")
	if end < 2 {
		return 0
	}
	n := end + 1
	if p[end] == 27 {
		if n == len(p) || p[n] != '\\' {
			return 0
		}
		n++
	}
	title := p[0] >= '0' && p[0] <= '2' && p[1] == ';'
	if title || bytes.HasPrefix(p[:end], []byte("7;")) || bytes.HasPrefix(p[:end], []byte("133;")) {
		for _, c := range string(p[2:end]) {
			if c < 32 || c >= 127 && c < 160 || c == utf8.RuneError || c == 0xfeff {
				return 0
			}
		}
		// Fish reports cwd and prompt boundaries. Pinned xterm has no handlers;
		// Tuxee reads cwd from the shell process, never from output.
		if !title {
			return n
		}
		text := string(p[2:end])
		if p[0] != '1' {
			s.title = text
		}
		if p[0] != '2' {
			s.icon = text
		}
		return n
	}
	if end != 4 || p[0] != '1' || p[1] < '0' || p[1] > '2' || p[2] != ';' || p[3] != '?' {
		return 0
	}
	color := nativePalette[256+int(p[1]-'0')]
	if p[1] == '0' && s.fg != 0 {
		color = s.fg
	} else if p[1] == '1' && s.bg != 0 {
		color = s.bg
	}
	const hex = "0123456789abcdef"
	u.Reply = append(u.Reply, 27, ']', '1', p[1], ';', 'r', 'g', 'b', ':')
	for shift := 24; shift >= 8; shift -= 8 {
		if shift != 24 {
			u.Reply = append(u.Reply, '/')
		}
		v := byte(color >> shift)
		u.Reply = append(u.Reply, hex[v>>4], hex[v&15], hex[v>>4], hex[v&15])
	}
	u.Reply = append(u.Reply, 27, '\\')
	return n
}

func (s *nativeScreen) dispatch(c byte, u *DisplayUpdate) bool {
	p := s.params[:s.length]
	if c == 'c' && len(p) == 1 && p[0] == 0 {
		switch s.collect {
		case 0:
			u.Reply = append(u.Reply, "\x1b[?1;2c"...)
		case '>':
			u.Reply = append(u.Reply, "\x1b[>0;276;0c"...)
		default:
			return false
		}
		return true
	}
	if s.collect == '=' {
		// Fish requests kitty keyboard flags, unhandled by pinned xterm.
		return c == 'u' && len(p) == 1 && (p[0] == 5 || p[0] == 0)
	}
	if s.collect == '>' {
		// xterm 6 has no modifyOtherKeys handler. These are not SGR.
		return c == 'm' && len(p) == 2 && p[0] == 4 && p[1] <= 2
	}
	if s.collect == '?' && !(c == 'n' && len(p) == 1 && p[0] == 6) {
		if len(p) != 1 || c != 'h' && c != 'l' {
			return false
		}
		on := c == 'h'
		switch p[0] {
		case 1:
			s.cursorKeys = on
		case 25:
			s.hidden = !on
		case 66:
			s.keypad = on
		case 2004:
			s.paste = on
		default:
			return false
		}
		return true
	}
	if len(p) == 1 {
		n := max(1, p[0])
		last := s.cols - 1
		switch c {
		case 'C':
			s.x = min(last, s.x+n)
			return true
		case 'D':
			s.x = max(0, min(s.x, last)-n)
			return true
		case 'G':
			s.x = min(last, n-1)
			return true
		case '@', 'P', 'X':
			return s.editChars(c, min(s.x, last), n)
		case 'J':
			// Rows below the native cursor are already blank. Styled erase
			// there would violate the resize and restore invariant.
			if p[0] != 0 || s.y+1 < s.rows && s.attr.bg&colorMask != 0 {
				return false
			}
			s.eraseLine(0)
			return true
		case 'K':
			if p[0] > 2 {
				return false
			}
			s.eraseLine(p[0])
			return true
		}
	}
	if c == 'm' {
		return s.sgr(p)
	}
	if c == 'n' && len(p) == 1 {
		switch p[0] {
		case 5:
			u.Reply = append(u.Reply, "\x1b[0n"...)
		case 6:
			u.Reply = append(u.Reply, "\x1b["...)
			if s.collect == '?' {
				u.Reply = append(u.Reply, '?')
			}
			u.Reply = strconv.AppendInt(u.Reply, int64(s.y+1), 10)
			u.Reply = append(u.Reply, ';')
			u.Reply = strconv.AppendInt(u.Reply, int64(s.x+1), 10)
			u.Reply = append(u.Reply, 'R')
		default:
			return false
		}
		return true
	}
	return false
}

// Do not commit any part of an SGR sequence until every parameter is known.
func (s *nativeScreen) sgr(params []int) bool {
	a := s.attr
	for i := 0; i < len(params); i++ {
		p := params[i]
		switch p {
		case 0:
			a = nativeStyle{}
		case 1:
			a.fg |= 1 << 27
		case 2:
			a.bg |= 1 << 27
		case 3:
			a.bg |= 1 << 26
		case 7:
			a.fg |= 1 << 26
		case 22:
			a.fg &^= 1 << 27
			a.bg &^= 1 << 27
		case 23:
			a.bg &^= 1 << 26
		case 24, 25, 28, 29, 55:
			// Clearing attributes that would already have forced handoff.
		case 27:
			a.fg &^= 1 << 26
		case 39:
			a.fg &^= colorMask
		case 49:
			a.bg &^= colorMask
		case 38, 48:
			var color uint32
			mask := uint32(colorMask)
			switch {
			case i+2 < len(params) && params[i+1] == 5 && params[i+2] < 256:
				mask = indexedMask
				color = 2<<24 | uint32(params[i+2])
				i += 2
			case i+4 < len(params) && params[i+1] == 2 && max(params[i+2], params[i+3], params[i+4]) < 256:
				color = 3<<24 | uint32(params[i+2]<<16|params[i+3]<<8|params[i+4])
				i += 4
			default:
				return false
			}
			if p == 38 {
				a.fg = a.fg&^mask | color
			} else {
				a.bg = a.bg&^mask | color
			}
		default:
			base := 0
			if p >= 90 {
				base = 8
				p -= 60
			}
			switch {
			case p >= 30 && p <= 37:
				a.fg = a.fg&^indexedMask | 1<<24 | uint32(p-30+base)
			case p >= 40 && p <= 47:
				a.bg = a.bg&^indexedMask | 1<<24 | uint32(p-40+base)
			default:
				return false
			}
		}
	}
	s.attr = a
	return true
}

// EL preserves pending wrap. Erasing either half of a wide glyph blanks both.
func (s *nativeScreen) eraseLine(mode int) {
	row := &s.screen[s.y]
	start, end := 0, s.cols
	if mode == 0 {
		start = s.x
	} else if mode == 1 {
		end = min(s.x+1, s.cols)
	}
	if mode != 1 && start == 0 {
		row.wrapped = false
	}
	s.blank(row, start, end)
}

// ICH, DCH and ECH clamp pending wrap but preserve the line's wrapped flag.
func (s *nativeScreen) editChars(op byte, x, n int) bool {
	row := &s.screen[s.y]
	cells := row.cells
	n = min(n, s.cols-x)
	if op == '@' && n < s.cols-x && cells != nil && cells[x].char == wideTail {
		// xterm shifts an orphan tail here, which packed rows cannot represent.
		return false
	}
	s.x = x
	if op == 'P' && cells == nil {
		// Even an untouched row shifts default blanks left. Only the new
		// right margin receives the current erase background.
		x = s.cols - n
	} else if len(cells) != 0 && n < s.cols-x {
		switch op {
		case '@':
			// Blank a wide character straddling the right truncation point.
			if cells[s.cols-n].char == wideTail {
				s.blank(row, s.cols-n-1, s.cols-n+1)
			}
			copy(cells[x+n:], cells[x:])
		case 'P':
			// Repair both wide boundaries before shifting the suffix left.
			s.blank(row, x, x+n)
			copy(cells[x:], cells[x+n:])
			clear(cells[s.cols-n:])
			x = s.cols - n
		}
	}
	s.blank(row, x, x+n)
	return true
}

func (s *nativeScreen) blank(row *nativeRow, start, end int) {
	s.erase = s.attr.bg & colorMask
	if row.cells == nil {
		if s.erase == 0 {
			return
		}
		row.cells = make([]nativeCell, s.cols)
	}
	if start < s.cols && row.cells[start].char == wideTail {
		start--
	}
	if end < s.cols && row.cells[end].char == wideTail {
		end++
	}
	fill := nativeCell{nativeStyle: nativeStyle{bg: s.erase}}
	for i := start; i < end; i++ {
		row.cells[i] = fill
	}
}
