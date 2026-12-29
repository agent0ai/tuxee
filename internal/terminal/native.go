package terminal

import (
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"io"
	"sort"
	"strconv"
	"time"
	"tuxee/internal/i18n"
)

// Both screens share one parser and rendition. Only the normal buffer has history.
type nativeBuffer struct {
	x, y, top, bottom, savedX, savedY int
	saved                             nativeStyle
	screen                            []nativeRow
	history                           []historyBlock
	first, used                       int
}
type nativeScreen struct {
	nativeBuffer
	normal              *nativeBuffer
	cols, rows, tabCols int
	nativeModes
	transcript
	interim                           [3]byte
	attr                              nativeStyle
	erase                             uint32
	state, collect, preceding, length int
	params                            [32]int
	paste, hidden, cursorKeys, keypad bool
	asciiG0                           bool
	title, icon                       string
	fg, bg                            uint32
}
type nativeStyle struct{ fg, bg uint32 }
type nativeCell struct {
	char rune // code point, or wideTail for the second half of a wide cell
	nativeStyle
	extra *cellExtra
}
type nativeRow struct {
	wrapped bool
	cells   []nativeCell
	packed  []byte
}

func newNativeScreen(cols, rows int) *nativeScreen {
	return &nativeScreen{nativeBuffer: nativeBuffer{screen: make([]nativeRow, rows), bottom: rows - 1}, tabCols: cols, cols: cols, rows: rows, length: 1, nativeModes: nativeModes{nextLink: 1}}
}

func (s *nativeScreen) limit() int { return min(5000, 512000/s.cols-s.rows) }

// Scrolled rows are private, immutable, and never decoded from external input.
// ASCII and blank cells use one byte. Styles change only at run boundaries.
const (
	styleChange = 128
	nonASCII    = 129
)

// Blocks hold complete TXR rows including their headers. An extra block
// lets us recycle a whole block only after its last row has expired, even
// when the scrollback limit is not a multiple of the block size.
const blockRows = 64

type historyBlock struct {
	extras  map[int]map[int]*cellExtra
	shared  bool // Published prefixes stay immutable through ring rollover.
	data    []byte
	offsets [blockRows + 1]uint32
}

func (s *nativeScreen) historyIndex(i int) int {
	return (s.first + i) % (((s.limit()+blockRows-1)/blockRows + 1) * blockRows)
}

func (s *nativeScreen) storeRow(i int, row nativeRow) {
	pos := s.historyIndex(i)
	if pos/blockRows == len(s.history) {
		s.history = append(s.history, historyBlock{})
	}
	block := &s.history[pos/blockRows]
	j := pos % blockRows
	if j == 0 {
		block.extras = nil
		if block.shared {
			block.data = nil
			block.shared = false
		} else {
			block.data = block.data[:0]
		}
	}
	for x, c := range row.cells {
		if c.extra != nil {
			if block.extras == nil {
				block.extras = make(map[int]map[int]*cellExtra)
			}
			if block.extras[j] == nil {
				block.extras[j] = make(map[int]*cellExtra)
			}
			block.extras[j][x] = c.extra
		}
	}
	block.data = appendPackedRow(block.data, row)
	block.offsets[j+1] = uint32(len(block.data))
	// Estimate from several actual rows rather than reserving the worst
	// case for every terminal or repeatedly growing dense blocks.
	if j == 3 && cap(block.data) < len(block.data)*blockRows/4 {
		grown := make([]byte, len(block.data), len(block.data)*blockRows/4)
		copy(grown, block.data)
		block.data = grown
	}
	if j+1 == blockRows && cap(block.data) > max(4096, 4*len(block.data)) {
		// Don't pin the high-water mark of old, heavily styled output.
		block.data = append([]byte(nil), block.data...)
	}
}

func appendPackedRow(out []byte, row nativeRow) []byte {
	at := len(out)
	out = append(out, 0, 0)
	if row.packed != nil {
		out = append(out, row.packed...)
	} else {
		out = appendCells(out, row.cells)
	}
	// At most 13 bytes per cell, 500 columns.
	length := uint16(len(out) - at - 2)
	if row.wrapped {
		length |= 0x8000
	}
	binary.LittleEndian.PutUint16(out[at:], length)
	return out
}

func appendCells(p []byte, cells []nativeCell) []byte {
	// Omit default padding only. Styled blanks are significant.
	for len(cells) > 0 && cells[len(cells)-1] == (nativeCell{}) {
		cells = cells[:len(cells)-1]
	}
	var style nativeStyle
	for _, c := range cells {
		if style != c.nativeStyle {
			style = c.nativeStyle
			p = append(p, styleChange)
			p = binary.LittleEndian.AppendUint32(p, style.fg)
			p = binary.LittleEndian.AppendUint32(p, style.bg)
		}
		if c.char < 128 {
			p = append(p, byte(c.char))
		} else {
			p = append(p, nonASCII)
			p = binary.AppendUvarint(p, uint64(c.char))
		}
	}
	return p
}

// PackedHistory pins immutable row prefixes for one TXR3 writer. Only the
// writer advances this cursor, never the session or the render ACK queue.
type PackedHistory struct {
	spans [][]byte
	bytes int
}

// AppendChunk fills a reusable transport buffer with whole rows.
func (h *PackedHistory) AppendChunk(dst []byte) (frame []byte, count int, done bool) {
	for len(h.spans) > 0 {
		data := h.spans[0]
		n := 2 + int(binary.LittleEndian.Uint16(data)&0x7fff)
		if len(dst)+n > cap(dst) {
			break
		}
		dst = append(dst, data[:n]...)
		count++
		h.spans[0] = data[n:]
		if n == len(data) {
			h.spans[0] = nil
			h.spans = h.spans[1:]
		}
	}
	return dst, count, len(h.spans) == 0
}

func (s *nativeScreen) packedSnapshot() (json.RawMessage, []byte, error) {
	return s.pack(nil)
}

func (s *nativeScreen) pack(history *PackedHistory) (json.RawMessage, []byte, error) {
	prefix, suffix, err := s.envelope(false)
	if err != nil {
		return nil, nil, err
	}
	meta := append(prefix, suffix...)
	// Encode the variable-size active rows first. Guessing one byte per cell
	// can force a second multi-MiB history allocation for styled viewports.
	visible := make([]byte, 0, (s.cols+2)*s.rows)
	for _, row := range s.screen {
		visible = appendPackedRow(visible, row)
	}
	size := 4 + len(visible) + len(meta) + 512
	if history != nil {
		history.spans = make([][]byte, 0, len(s.history))
		for i := 0; i < s.used; {
			data, n := s.historySpan(i)
			block := &s.history[s.historyIndex(i)/blockRows]
			block.shared = true
			history.bytes += cap(block.data) // Charge the entire allocation pinned by this view.
			history.spans = append(history.spans, data[:len(data):len(data)])
			i += n
		}
		out := make([]byte, 0, size)
		out = append(out, "TXR3"...)
		return meta, append(out, visible...), nil
	}
	for i := 0; i < s.used; {
		data, n := s.historySpan(i)
		size += len(data)
		i += n
	}
	out := make([]byte, 0, size)
	out = append(out, "TXR1"...)
	for i := 0; i < s.used; {
		data, n := s.historySpan(i)
		out = append(out, data...)
		i += n
	}
	out = append(out, visible...)
	return meta, out, nil
}

func (r nativeRow) unpack(dst []nativeCell) []nativeCell {
	if r.cells != nil {
		return r.cells
	}
	p := r.packed
	var style nativeStyle
	i := 0
	for len(p) > 0 {
		c := rune(p[0])
		p = p[1:]
		switch c {
		case styleChange:
			style = nativeStyle{binary.LittleEndian.Uint32(p), binary.LittleEndian.Uint32(p[4:])}
			p = p[8:]
			continue
		case nonASCII:
			v, n := binary.Uvarint(p)
			p = p[n:]
			c = rune(v)
		}
		dst[i] = nativeCell{c, style, nil}
		i++
	}
	clear(dst[i:])
	return dst
}

// historySpan returns the contiguous part of the block starting at row i.
func (s *nativeScreen) historySpan(i int) ([]byte, int) {
	pos := s.historyIndex(i)
	block := &s.history[pos/blockRows]
	j := pos % blockRows
	n := min(blockRows-j, s.used-i)
	return block.data[block.offsets[j]:block.offsets[j+n]], n
}

func (s *nativeScreen) row(i int) nativeRow {
	if i < s.used {
		data, _ := s.historySpan(i)
		header := binary.LittleEndian.Uint16(data)
		r := nativeRow{wrapped: header&0x8000 != 0, packed: data[2 : 2+int(header&0x7fff)]}
		pos := s.historyIndex(i)
		if extra := s.history[pos/blockRows].extras[pos%blockRows]; extra != nil {
			r.cells = r.unpack(make([]nativeCell, s.cols))
			r.packed = nil
			for x, v := range extra {
				r.cells[x].extra = v
			}
		}
		return r
	}
	return s.screen[i-s.used]
}

func (s *nativeScreen) down(wrap bool) {
	if s.y != s.bottom {
		if s.y+1 >= s.rows {
			return
		}
		s.y++
		s.screen[s.y].wrapped = wrap
		return
	}
	old := s.screen[s.top]
	if s.top == 0 && s.normal == nil {
		s.storeRow(s.used, old)
		if s.used < s.limit() {
			s.used++
		} else {
			s.first = s.historyIndex(1)
			s.trimMarkers(1)
		}
	}
	if s.normal != nil && s.top == 0 {
		s.trimMarkers(1)
	}
	copy(s.screen[s.top:s.bottom], s.screen[s.top+1:])
	s.erase = s.attr.bg & colorMask
	clear(old.cells)
	if s.erase != 0 {
		if old.cells == nil {
			old.cells = make([]nativeCell, s.cols)
		}
		for i := range old.cells {
			old.cells[i].bg = s.erase
		}
	}
	s.screen[s.y] = nativeRow{cells: old.cells, wrapped: wrap}
}

const wideTail = 0x110000

func (s *nativeScreen) print(c rune, width int) {
	if width == 0 {
		s.combine(c)
		return
	}
	if s.noWrap && s.x+width > s.cols {
		s.x = s.cols - 1
		if width == 2 {
			return
		}
	}
	row := &s.screen[s.y]
	if row.cells != nil && s.x > 0 && s.x < s.cols && row.cells[s.x].char == wideTail {
		row.cells[s.x-1] = nativeCell{nativeStyle: s.attr}
	}
	if s.x+width > s.cols {
		if s.x < s.cols {
			if row.cells == nil {
				row.cells = make([]nativeCell, s.cols)
			}
			row.cells[s.x] = nativeCell{nativeStyle: s.attr}
		}
		s.x = 0
		s.down(true)
		row = &s.screen[s.y]
	}
	if row.cells == nil {
		row.cells = make([]nativeCell, s.cols)
	}
	if s.insert {
		s.editChars('@', s.x, width)
	}
	var extra *cellExtra
	if s.attr.bg&(1<<28) != 0 {
		extra = &cellExtra{Ext: s.ext, URL: s.url}
		s.rich = true
	}
	if (s.attr.fg|s.attr.bg)>>28 != 0 {
		s.rich = true
	}
	row.cells[s.x] = nativeCell{c, s.attr, extra}
	s.x++
	if width == 2 {
		row.cells[s.x] = nativeCell{wideTail, s.attr, extra}
		s.x++
	}
	if s.x < s.cols && row.cells[s.x].char == wideTail {
		row.cells[s.x] = nativeCell{nativeStyle: s.attr}
	}
	s.preceding = width * 2
}

//go:embed native.json
var nativeJSON []byte

var nativeDefaults = func() (defaults struct {
	Template json.RawMessage
	Widths   [][2]int
}) {
	if err := json.Unmarshal(nativeJSON, &defaults); err != nil {
		panic(err)
	}
	return defaults
}()

var nativePalette = func() [259]uint32 {
	var seed struct {
		Display struct{ Palette struct{ Colors [259]uint32 } }
	}
	if err := json.Unmarshal(nativeDefaults.Template, &seed); err != nil {
		panic(err)
	}
	return seed.Display.Palette.Colors
}()

func nativeWidth(c rune) int {
	w := nativeDefaults.Widths
	i := sort.Search(len(w), func(i int) bool { return w[i][0] > int(c) })
	return w[i-1][1]
}

func (s *nativeScreen) background(bg, fg string) error {
	parse := func(v string) (uint32, bool) {
		if len(v) != 7 || v[0] != '#' {
			return 0, false
		}
		n, err := strconv.ParseUint(v[1:], 16, 24)
		return uint32(n)<<8 | 255, err == nil
	}
	var b, f uint32
	var ok bool
	if bg != "" {
		if b, ok = parse(bg); !ok {
			return i18n.New("engine.invalidTerminalBackground")
		}
	}
	if fg != "" {
		if f, ok = parse(fg); !ok {
			return i18n.New("engine.invalidTerminalForeground")
		}
		s.fg = f
	}
	s.bg = b
	if s.palette != nil {
		s.palette[257] = s.defaultColor(257)
		if fg != "" {
			s.palette[256] = s.fg
		}
	}
	return nil
}

func cellContent(cells []nativeCell, j int) uint32 {
	if cells[j].extra != nil && cells[j].extra.Text != "" {
		return uint32(1<<21 | nativeWidth(cells[j].char)<<22)
	}
	if cells[j].char == wideTail {
		return 0
	}
	content := 1<<22 + uint32(cells[j].char)
	if cells[j].char != 0 && j+1 < len(cells) && cells[j+1].char == wideTail {
		content += 1 << 22
	}
	return content
}

func (s *nativeScreen) snapshot(checkpoint bool) (json.RawMessage, error) {
	return s.appendSnapshot(nil, nil, checkpoint)
}

func (s *nativeScreen) appendSnapshot(w io.Writer, header []byte, checkpoint bool) (json.RawMessage, error) {
	s = s.primary()
	prefix, suffix, err := s.envelope(checkpoint)
	if err != nil {
		return nil, err
	}
	size := len(header) + len(prefix) + len(suffix) + 1 + (s.used+s.rows)*(s.cols*12+80)
	const chunk = 64 << 10
	if w != nil {
		// Reserve space for one more complete row of decimal cell triples.
		size = min(size, chunk+33*s.cols+128)
	}
	out := make([]byte, 0, size)
	written := 0
	out = append(out, header...)
	out = append(out, prefix...)
	scratch := make([]nativeCell, s.cols)
	for i := 0; i < s.used+s.rows; i++ {
		if w != nil && len(out) >= chunk {
			if _, err := w.Write(out); err != nil {
				return nil, err
			}
			written += len(out)
			out = out[:0]
		}
		if i != 0 {
			out = append(out, ',')
		}
		r := s.row(i)
		out = append(out, `{"wrapped":`...)
		out = strconv.AppendBool(out, r.wrapped)
		out = append(out, `,"length":`...)
		out = strconv.AppendInt(out, int64(s.cols), 10)
		out = append(out, `,"data":[`...)
		cells := r.unpack(scratch)
		for j, c := range cells {
			if j > 0 {
				out = append(out, ',')
			}
			out = strconv.AppendUint(out, uint64(cellContent(cells, j)), 10)
			if c.nativeStyle == (nativeStyle{}) {
				out = append(out, ",0,0"...)
			} else {
				out = append(out, ',')
				out = strconv.AppendUint(out, uint64(c.fg), 10)
				out = append(out, ',')
				out = strconv.AppendUint(out, uint64(c.bg), 10)
			}
		}
		out = appendExtras(out, cells)
	}
	if written+len(out)+len(suffix)-len(header) > MaxSnapshotBytes {
		return nil, i18n.New("backend.terminal.terminalSnapshotExceedsItsByteLimit")
	}
	return append(out, suffix...), nil
}

func (s *nativeScreen) archive() (string, error) {
	data, err := json.Marshal(map[string]any{"version": 2, "capturedAt": time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), "text": s.archiveText()})
	return string(data), err
}
