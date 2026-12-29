package terminal

import "strings"

type textRow struct {
	Text  string `json:"text"`
	Cells int    `json:"cells"`
}
type transcript struct {
	History      []textRow `json:"history"`
	Alternate    []textRow `json:"alternate"`
	Boundary     *int      `json:"boundary,omitempty"`
	Column       int       `json:"column"`
	HiddenCursor bool      `json:"hiddenCursor"`
	Full         bool      `json:"normalFullscreen"`
	Leaving      bool      `json:"normalLeaving"`
}

func (s *nativeScreen) trimMarkers(count int) {
	s.adjustMarkers(count, 0, 0)
}

// A scroll shifts markers; ED discards markers on fully reset lines.
func (s *nativeScreen) adjustMarkers(count, first, end int) {
	if s.normal == nil && s.Boundary != nil {
		v := *s.Boundary - count
		if v < 0 || v >= first && v < end {
			s.Boundary = nil
		} else {
			s.Boundary = &v
		}
	}
	links := s.links[:0]
	for _, l := range s.links {
		lines := l.Lines[:0]
		for _, p := range l.Lines {
			if p.Buffer == "alternate" {
				if s.normal != nil {
					p.Line -= count
				}
				if s.normal == nil && s.alt == nil || p.Line < 0 || p.Line >= s.rows {
					continue
				}
			} else if s.normal == nil {
				p.Line -= count
				if p.Line < 0 {
					continue
				}
			}
			if (p.Buffer == "alternate") == (s.normal != nil) && p.Line >= first && p.Line < end {
				continue
			}
			lines = append(lines, p)
		}
		if len(lines) > 0 {
			l.Lines = lines
			links = append(links, l)
		}
	}
	clear(s.links[len(links):])
	s.links = links
}
func (s *nativeScreen) fullscreen() bool { return s.normal != nil || s.Full }
func bounded(rows []textRow) []textRow {
	cells := 0
	for i := len(rows) - 1; i >= 0; i-- {
		cells += rows[i].Cells
		if cells > 512000 || len(rows)-i > 5000 {
			return rows[i+1:]
		}
	}
	return rows
}
func trimmed(v []nativeCell) int {
	n := len(v)
	for n > 0 && v[n-1].char == 0 {
		n--
	}
	return n
}
func (s *nativeScreen) mark() {
	i := s.used + s.y
	s.Column = s.x
	for i > 0 && s.row(i).wrapped {
		i--
		s.Column += trimmed(s.row(i).unpack(make([]nativeCell, s.cols)))
	}
	s.Boundary = &i
}
func (s *nativeScreen) textRows(full bool) []textRow {
	start, end, x := s.used, s.used+s.rows, 0
	buf := make([]nativeCell, s.cols)
	if !full {
		start = 0
		if s.Boundary != nil {
			start = *s.Boundary
			x = s.Column
		}
		for start+1 < end && s.row(start+1).wrapped {
			n := trimmed(s.row(start).unpack(buf))
			if x < n {
				break
			}
			x -= n
			start++
		}
		cursor := s.used + s.y
		for end > cursor && trimmed(s.row(end-1).unpack(buf)) == 0 {
			if end == cursor+1 && s.x > 0 {
				break
			}
			end--
		}
		if start >= end || end == start+1 && cursor == start && s.x <= x && trimmed(s.row(start).unpack(buf)) <= x {
			return nil
		}
		if end-start > 5000 {
			start = end - 5000
			x = 0
		}
	}
	rows := make([]textRow, 0, end-start)
	for i := start; i < end; i++ {
		cells := s.row(i).unpack(buf)
		x = min(x, len(cells))
		var b strings.Builder
		b.Grow(s.cols)
		for j, c := range cells[x:] {
			switch {
			case c.char == wideTail:
				if j == 0 || cells[x+j-1].char == 0 || cells[x+j-1].char == wideTail {
					b.WriteByte(' ')
				}
			case c.extra != nil && c.extra.Text != "":
				b.WriteString(c.extra.Text)
			case c.char == 0:
				b.WriteByte(' ')
			default:
				b.WriteRune(c.char)
			}
		}
		rows = append(rows, textRow{b.String(), s.cols - x})
		x = 0
	}
	return rows
}
func (s *nativeScreen) sample() {
	if !s.fullscreen() || s.Leaving {
		return
	}
	rows := s.textRows(true)
	for _, r := range rows {
		if strings.TrimSpace(r.Text) != "" {
			s.Alternate = rows
			return
		}
	}
}
func (s *nativeScreen) tail() []textRow {
	if s.fullscreen() {
		s.sample()
		return s.Alternate
	}
	return s.textRows(false)
}
func (s *nativeScreen) commit() {
	s.History = bounded(append(s.History, s.tail()...))
	s.Full = false
	s.Leaving = false
	s.Alternate = nil
}
func (s *nativeScreen) archiveText() string {
	rows := bounded(append(s.History, s.tail()...))
	var b strings.Builder
	for i, r := range rows {
		if i != 0 {
			b.WriteByte('\n')
		}
		b.WriteString(r.Text)
	}
	return b.String()
}

// Resize the two buffers separately. Reflow complete logical lines only; the
// active cursor line is truncated by xterm and is redrawn by the application.
func (s *nativeScreen) resize(cols, rows int) {
	if cols == s.cols && rows == s.rows {
		return
	}
	if s.normal != nil {
		n := s.primary()
		n.resizeBuffer(cols, rows, false)
		s.normal = &n.nativeBuffer
		s.transcript = n.transcript
		s.links = n.links
	}
	s.resizeBuffer(cols, rows, s.normal != nil)
}
func (s *nativeScreen) resizeBuffer(cols, rows int, alt bool) {
	next := *s
	next.cols, next.rows = cols, rows
	next.tabCols = max(cols, s.tabCols)
	next.x = min(cols-1, s.x)
	next.top, next.bottom = 0, rows-1
	next.history = nil
	next.used, next.first = 0, 0
	next.screen = make([]nativeRow, rows)
	cursor := s.used + s.y
	start := max(0, s.used-next.limit())
	// Even a 500-to-2 column resize needs only the last scrollback window
	// before the cursor, plus at most one viewport following it.
	capacity := next.limit() + 2*rows
	out := make([]nativeRow, capacity)
	count, newCursor := 0, -1
	emit := func(r nativeRow) {
		if newCursor < 0 || count-newCursor < rows {
			out[count%capacity] = r
		}
		count++
	}
	scratch := make([]nativeCell, s.cols)
	var mark *int
	for i := start; i < s.used+s.rows; {
		end := i + 1
		if !alt && cols != s.cols {
			for end < s.used+s.rows && s.row(end).wrapped {
				end++
			}
		}
		if !alt && s.Boundary != nil && *s.Boundary >= i && *s.Boundary < end {
			v := count
			mark = &v
			if *s.Boundary == cursor {
				next.Column = min(next.Column, cols-1)
			}
		}
		if cols == s.cols || alt || cursor >= i && cursor < end {
			for j := i; j < end; j++ {
				r := s.row(j)
				if j == cursor {
					newCursor = count
				}
				if cols != s.cols {
					v := make([]nativeCell, cols)
					old := r.unpack(scratch)
					copy(v, old)
					if cols < s.cols && old[cols].char == wideTail {
						v[cols-1] = nativeCell{}
					}
					r = nativeRow{cells: v, wrapped: r.wrapped}
				}
				emit(r)
			}
		} else {
			row := nativeRow{cells: make([]nativeCell, cols), wrapped: s.row(i).wrapped}
			x := 0
			for j := i; j < end; j++ {
				v := s.row(j).unpack(scratch)
				length := trimmed(v)
				if j+1 == end {
					if end == i+1 && length <= cols {
						length = min(cols, s.cols)
					}
				} else {
					length = s.cols
					if v[s.cols-1].char == 0 && s.row(j + 1).unpack(make([]nativeCell, s.cols))[1].char == wideTail {
						length--
					}
				}
				for k, c := range v[:length] {
					if x == cols || x == cols-1 && k+1 < len(v) && v[k+1].char == wideTail {
						emit(row)
						row = nativeRow{cells: make([]nativeCell, cols), wrapped: true}
						x = 0
					}
					row.cells[x] = c
					x++
				}
			}
			emit(row)
		}
		i = end
	}
	base := max(0, newCursor+1-rows)
	if alt {
		base = 0
	} else if s.used > start {
		// Reflow consumes spare viewport rows before creating scrollback.
		y := s.y
		if y == s.rows-1 {
			y = max(y, rows-1)
		}
		base = max(base, newCursor-y)
	}
	drop := max(0, base-next.limit())
	next.used = base - drop
	next.y = min(rows-1, max(0, newCursor-base))
	if !alt {
		next.Boundary = mark
		if next.Boundary != nil && *next.Boundary >= base+rows {
			next.Boundary = nil
		}
		next.trimMarkers(drop)
		next.savedY = max(0, min(next.used+rows-1, s.savedY-start+count-(s.used+s.rows-start)))
	}
	for i := drop; i < min(count, base+rows); i++ {
		r := out[i%capacity]
		if i < base {
			next.storeRow(i-drop, r)
		} else {
			if r.cells == nil && len(r.packed) > 0 {
				r.cells = r.unpack(make([]nativeCell, cols))
				r.packed = nil
			}
			next.screen[i-base] = r
		}
	}
	*s = next
}
