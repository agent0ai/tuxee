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
	s.unsafeHistory = false
	if s.interim[0] != 0 {
		pending := bytes.TrimRight(s.interim[:], "\x00")
		p = append(pending[:len(pending):len(pending)], p...)
		clear(s.interim[:])
	}
	for i := 0; i < len(p); i++ {
		c := p[i]
		if c == 24 || c == 26 {
			s.state = ground
			s.body = nil
			continue
		}
		if s.state == 8 || s.state == 13 || s.state == 7 {
			if c == 27 || c == 7 && s.state == 8 {
				if s.state == 8 {
					s.finishOSC(&u)
				} else if s.state == 13 {
					s.finishDCS(&u)
					s.dcs = 0
					s.collect = 0
				}
				s.body = nil
				s.state = ground
				s.preceding = 0
				if c == 27 {
					s.state = escape
				}
				if len(u.Reply) > 65536 {
					return i, u, i18n.New("engine.terminalQueryResponseLimitExceeded")
				}
				continue
			}
			if c >= 128 && !utf8.FullRune(p[i:]) && utf8.RuneStart(c) {
				copy(s.interim[:], p[i:])
				return len(p), u, nil
			}
			if c >= 32 && len(s.body) < 8192 {
				s.body = append(s.body, c)
			}
			continue
		}
		if c == 27 {
			s.state = escape
			s.params[0] = 0
			s.subLength = 0
			s.indices[0] = 0
			s.digitIsSub = false
			s.length = 1
			s.collect = 0
			continue
		}
		switch s.state {
		case ground:
			switch {
			case c >= 32 && c <= 126:
				ch := rune(c)
				if c >= 96 && s.graphics[s.level] {
					ch = decGraphics[c-96]
				}
				s.print(ch, 1)
			case c == 14:
				s.level = 1
			case c == 15:
				s.level = 0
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
			case c >= utf8.RuneSelf:
				if !utf8.FullRune(p[i:]) {
					copy(s.interim[:], p[i:])
					return len(p), u, nil
				}
				r, n := utf8.DecodeRune(p[i:])
				if n == 1 || r < 0xa0 || r == 0xfeff {
					i += n - 1
					continue
				}
				width := nativeWidth(r)
				s.print(r, width)
				i += n - 1
			}
		case escape, 2:
			if c >= 32 && c <= 47 {
				s.collect = (s.collect&65535)<<8 | int(c)
				s.state = 2
				continue
			}
			if s.state == escape {
				switch c {
				case '[':
					s.state = csiEntry
					continue
				case ']':
					s.state = 8
					continue
				case 'P':
					s.state = 9
					continue
				case '_', '^', 'X':
					s.state = 7
					continue
				}
			}
			s.esc(c)
			s.state = ground
			s.preceding = 0
		case 9, 10, 11, 12:
			if c >= 32 && c <= 47 {
				s.collect = (s.collect&65535)<<8 | int(c)
				s.state = 12
			} else if c >= 64 && c <= 126 {
				s.dcs = s.collect<<8 | int(c)
				s.state = 13
			} else if c >= 48 && c <= 63 {
				s.state = 10
			}
		case csiEntry, csiParam, 5, 6:
			switch {
			case c < 32:
				continue
			case c >= 32 && c <= 47:
				s.collect = (s.collect&65535)<<8 | int(c)
				s.state = 5
			case (c == '?' || c == '>' || c == '=') && s.state == csiEntry:
				s.collect = int(c)
				s.state = csiParam
			case c >= '0' && c <= '9':
				v := &s.params[s.length-1]
				if s.digitIsSub {
					v = &s.sub[s.subLength-1]
				}
				*v = min(2147483647, max(0, *v)*10+int(c-'0'))
				s.state = csiParam
			case c == ':':
				if s.subLength < 32 {
					s.sub[s.subLength] = -1
					s.subLength++
					s.indices[s.length-1]++
					s.digitIsSub = true
				}
				s.state = csiParam
			case c == ';':
				if s.length == len(s.params) {
					continue
				}
				s.digitIsSub = false
				s.indices[s.length] = s.subLength * 257
				s.params[s.length] = 0
				s.length++
				s.state = csiParam
			default:
				s.dispatch(c, &u)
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

func (s *nativeScreen) colorReply(u *DisplayUpdate, id int) {
	color := s.defaultColor(id)
	if s.palette != nil {
		color = s.palette[id]
	}
	const hex = "0123456789abcdef"
	u.Reply = append(u.Reply, 27, ']')
	if id < 256 {
		u.Reply = append(u.Reply, '4', ';')
	} else {
		id -= 246
	}
	u.Reply = strconv.AppendInt(u.Reply, int64(id), 10)
	u.Reply = append(u.Reply, ";rgb:"...)
	for shift := 24; shift >= 8; shift -= 8 {
		if shift != 24 {
			u.Reply = append(u.Reply, '/')
		}
		v := byte(color >> shift)
		u.Reply = append(u.Reply, hex[v>>4], hex[v&15], hex[v>>4], hex[v&15])
	}
	u.Reply = append(u.Reply, 27, '\\')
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
	if s.collect == '?' && (c == 'h' || c == 'l') {
		for _, v := range p {
			s.mode(v, c == 'h')
		}
		return true
	}
	if s.collect != 0 && !(s.collect == '?' && c == 'n') {
		return s.privateCSI(c, p, u)
	}
	if s.control(c, p) {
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
			s.eraseDisplay(p[0])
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

// Unknown SGR attributes do not cancel the rest of the rendition.
func (s *nativeScreen) sgr(params []int) bool {
	a := s.attr
	for i := 0; i < len(params); i++ {
		p := params[i]
		idx := s.indices[i]
		sub := s.sub[idx>>8 : idx&255]
		if len(sub) > 0 {
			switch p {
			case 4:
				style := max(0, min(5, sub[0]))
				if style == 0 {
					p = 24
				} else {
					a.fg |= 1 << 28
					a.bg |= 1 << 28
					s.ext = s.ext&colorMask | uint32(style)<<26
					continue
				}
			case 38, 48, 58:
				var color uint32
				if sub[0] == 5 && len(sub) > 1 {
					color = 2<<24 | uint32(sub[1]&255)
				} else if sub[0] == 2 && len(sub) >= 4 {
					rgb := sub[len(sub)-3:]
					color = 3<<24 | uint32(rgb[0]&255)<<16 | uint32(rgb[1]&255)<<8 | uint32(rgb[2]&255)
				} else {
					continue
				}
				switch p {
				case 38:
					a.fg = a.fg&^colorMask | color
				case 48:
					a.bg = a.bg&^colorMask | color
				case 58:
					s.ext = s.ext&^colorMask | color
				}
				continue
			}
		}
		switch p {
		case 0:
			a = nativeStyle{}
			s.ext = 0
			if s.url != 0 {
				a.bg |= 1 << 28
			}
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
		case 4, 21:
			a.fg |= 1 << 28
			a.bg |= 1 << 28
			s.ext = 1 << 26
			if p == 21 {
				s.ext = 2 << 26
			}
		case 5, 6:
			a.fg |= 1 << 29
		case 8:
			a.fg |= 1 << 30
		case 9:
			a.fg |= 1 << 31
		case 53:
			a.bg |= 1 << 30
		case 24:
			a.fg &^= 1 << 28
			s.ext = 0
			if s.url == 0 {
				a.bg &^= 1 << 28
			}
		case 25:
			a.fg &^= 1 << 29
		case 28:
			a.fg &^= 1 << 30
		case 29:
			a.fg &^= 1 << 31
		case 55:
			a.bg &^= 1 << 30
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
	orphan := op == '@' && n < s.cols-x && cells != nil && cells[x].char == wideTail
	if orphan && x > 0 {
		// Shifted orphan tails require full cell triples, not TXR width inference.
		s.rich = true
		cells[x-1] = nativeCell{nativeStyle: nativeStyle{bg: s.attr.bg & colorMask}}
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
	if orphan {
		tail := cells[x+n]
		s.blank(row, x, x+n)
		cells[x+n] = tail
	} else {
		s.blank(row, x, x+n)
	}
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
	if start > 0 && start < s.cols && row.cells[start].char == wideTail {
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
