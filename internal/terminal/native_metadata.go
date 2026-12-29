package terminal

import (
	"encoding/json"
	"maps"
	"slices"
	"strconv"
	"sync"
)

// Compile the generated xterm template once. Only static JSON is shared;
// each capture appends its own values without modifying the template.
type metadataField func(*nativeScreen) any
type metadataPart struct {
	literal []byte
	value   metadataField
}
type metadataTemplate []metadataPart

func (m *metadataTemplate) compile(v any) {
	literal := func(p ...byte) {
		i := len(*m) - 1
		(*m)[i].literal = append((*m)[i].literal, p...)
	}
	switch v := v.(type) {
	case metadataField:
		(*m)[len(*m)-1].value = v
		*m = append(*m, metadataPart{})
	case map[string]any:
		literal('{')
		for i, key := range slices.Sorted(maps.Keys(v)) {
			if i != 0 {
				literal(',')
			}
			m.compile(key)
			literal(':')
			m.compile(v[key])
		}
		literal('}')
	case []any:
		literal('[')
		for i, item := range v {
			if i != 0 {
				literal(',')
			}
			m.compile(item)
		}
		literal(']')
	default:
		data, err := json.Marshal(v)
		if err != nil {
			panic(err)
		}
		literal(data...)
	}
}

// Credential workers also start this executable. Build the encoder only in
// processes that actually capture or restore terminal state.
var nativeMetadata = sync.OnceValues(func() (metadataTemplate, [2][]byte) {
	// Preserve JSON's lexicographic map key order across viewport shrinks.
	var tabs [(500 + 7) / 8]json.RawMessage
	stops := map[int]bool{}
	for i := range tabs {
		stops[i*8] = true
		tabs[i], _ = json.Marshal(stops)
	}
	type obj = map[string]any
	var saved obj
	if err := json.Unmarshal(nativeDefaults.Template, &saved); err != nil {
		panic(err)
	}
	d := saved["display"].(obj)
	normal := d["normal"].(obj)
	delete(d, "normal")
	delete(normal, "lines")
	d["cols"] = metadataField(func(s *nativeScreen) any { return s.cols })
	d["rows"] = metadataField(func(s *nativeScreen) any { return s.rows })
	d["scrollback"] = metadataField(func(s *nativeScreen) any { return s.limit() })
	d["hidden"] = metadataField(func(s *nativeScreen) any { return s.hidden })
	d["title"] = metadataField(func(s *nativeScreen) any { return s.title })
	d["icon"] = metadataField(func(s *nativeScreen) any { return s.icon })
	d["utf8Interim"] = metadataField(func(s *nativeScreen) any { return s.interim })
	d["charset"] = metadataField((*nativeScreen).charset)
	d["active"] = metadataField(func(s *nativeScreen) any {
		if s.alt != nil {
			return "alternate"
		}
		return "normal"
	})
	d["initialized"] = metadataField(func(s *nativeScreen) any { return s.initialized })
	d["alternate"].(obj)["lines"] = metadataField((*nativeScreen).altRows)
	d["modes"].(obj)["insertMode"] = metadataField(func(s *nativeScreen) any { return s.insert })
	d["decModes"] = metadataField(func(s *nativeScreen) any {
		m := obj{"applicationCursorKeys": s.cursorKeys, "applicationKeypad": s.keypad, "bracketedPasteMode": s.paste, "origin": s.origin, "reverseWraparound": s.reverseWrap, "sendFocus": s.focus, "synchronizedOutput": s.syncOutput, "wraparound": !s.noWrap}
		if s.cursor != "" {
			m["cursorStyle"] = s.cursor
			m["cursorBlink"] = s.blink
		}
		return m
	})
	d["mouse"] = metadataField(func(s *nativeScreen) any {
		p, e := s.mouse, s.encoding
		if p == "" {
			p = "NONE"
		}
		if e == "" {
			e = "DEFAULT"
		}
		return obj{"protocol": p, "encoding": e}
	})
	d["attr"] = metadataField(func(s *nativeScreen) any { return wireAttr{int32(s.attr.fg), int32(s.attr.bg), s.ext, s.url} })
	d["links"] = metadataField(func(s *nativeScreen) any {
		if s.links == nil {
			return []nativeLink{}
		}
		return s.links
	})
	d["nextLinkId"] = metadataField(func(s *nativeScreen) any { return s.nextLink })
	d["erase"].(obj)["bg"] = metadataField(func(s *nativeScreen) any { return s.erase })
	parser := d["parser"].(obj)
	parser["osc"] = metadataField((*nativeScreen).oscState)
	parser["preceding"] = metadataField(func(s *nativeScreen) any { return s.preceding })
	parser["state"] = metadataField(func(s *nativeScreen) any { return s.state })
	parser["collect"] = metadataField(func(s *nativeScreen) any { return s.collect })
	parser["params"] = metadataField((*nativeScreen).parameters)
	parser["dcs"] = metadataField((*nativeScreen).dcsState)
	defaults := d["palette"].(obj)["defaults"].([]any)
	defaults[256] = metadataField(func(s *nativeScreen) any { return s.defaultColor(256) })
	defaults[257] = metadataField(func(s *nativeScreen) any { return s.defaultColor(257) })
	d["palette"].(obj)["colors"] = metadataField(func(s *nativeScreen) any {
		if s.palette != nil {
			return s.palette
		}
		p := nativePalette
		p[256] = s.defaultColor(256)
		p[257] = s.defaultColor(257)
		return p
	})
	for i, buf := range []obj{normal, d["alternate"].(obj)} {
		buf["tabs"] = metadataField(func(s *nativeScreen) any { return tabs[(s.tabCols-1)/8] })
		buf["geometry"] = metadataField(func(s *nativeScreen) any { return s.geometry(i == 1) })
		buf["savedAttrs"] = metadataField(func(s *nativeScreen) any {
			b := &s.nativeBuffer
			if i == 1 {
				b = s.alt
			}
			if b == nil {
				return wireAttr{}
			}
			return wireAttr{Fg: int32(b.saved.fg), Bg: int32(b.saved.bg)}
		})
	}
	m := metadataTemplate{{}}
	m.compile(d)
	// The normal lines are streamed last, independently of metadata.
	last := &m[len(m)-1]
	last.literal = append(last.literal[:len(last.literal)-1], `,"normal":`...)
	m.compile(normal)
	last = &m[len(m)-1]
	last.literal = append(last.literal[:len(last.literal)-1], `,"lines":[`...)
	var archives [2][]byte
	for i := range archives {
		saved["archive"].(obj)["hiddenCursor"] = i != 0
		a, err := json.Marshal(saved["archive"])
		if err != nil {
			panic(err)
		}
		archives[i] = append(append([]byte(`]}},"archive":`), a...), '}')
	}
	return m, archives
})

func (s *nativeScreen) envelope(checkpoint bool) (prefix, suffix []byte, err error) {
	parts, archives := nativeMetadata()
	out := make([]byte, 0, len(nativeDefaults.Template)+2048+len(s.title)+len(s.icon))
	if checkpoint {
		out = append(out, `{"version":1,"display":`...)
		suffix = archives[0]
		if s.hidden {
			suffix = archives[1]
		}
		if s.Full || s.Leaving || s.Boundary != nil || s.Column != 0 || len(s.History)+len(s.Alternate) != 0 {
			suffix = s.archiveSuffix()
		}
	} else {
		suffix = []byte(`]}}`)
	}
	for _, part := range parts {
		out = append(out, part.literal...)
		if part.value == nil {
			break
		}
		switch v := part.value(s).(type) {
		case int:
			out = strconv.AppendInt(out, int64(v), 10)
		case uint32:
			out = strconv.AppendUint(out, uint64(v), 10)
		case bool:
			out = strconv.AppendBool(out, v)
		case json.RawMessage:
			out = append(out, v...)
		default:
			data, err := json.Marshal(v)
			if err != nil {
				return nil, nil, err
			}
			out = append(out, data...)
		}
	}
	return out, suffix, nil
}
