package server

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"tuxee/internal/files"
	"tuxee/internal/i18n"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"tuxee/internal/terminal"
)

type terminalAckRequest struct {
	sequence uint64
	done     chan error
}

func terminalOutput(ctx context.Context, connection *websocket.Conn, attachment *terminal.Attachment, rendered <-chan terminalAckRequest, rowsMode string, startPings chan<- struct{}) error {
	type sentEvent struct {
		event    terminal.Event
		sequence uint64
		deadline time.Time
	}
	var historyWritten <-chan error
	var chunks *terminal.PackedHistory
	var chunkFrame []byte
	var outstanding int
	var deadline time.Time
	var sent []sentEvent
	var next *terminal.Event
	var sequence, acknowledged, pingAfter uint64
	bytes := 0
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		// TXR3 limits queued history even when TCP can buffer the entire snapshot.
		// Live native bytes may pass; a resize or interpreter transition is a barrier.
		if chunks != nil && acknowledged > 0 && outstanding < 2 && len(sent) < 64 {
			frame, count, done := chunks.AppendChunk(chunkFrame)
			sequence++
			copy(frame, "TXH3")
			binary.BigEndian.PutUint64(frame[4:], sequence)
			binary.BigEndian.PutUint16(frame[12:], uint16(count))
			writeCtx, stop := context.WithDeadline(ctx, deadline)
			err := connection.Write(writeCtx, websocket.MessageBinary, frame)
			stop()
			if err != nil {
				return err
			}
			outstanding++
			sent = append(sent, sentEvent{sequence: sequence, deadline: deadline})
			if done {
				chunkFrame = nil
				chunks = nil
				attachment.SnapshotWritten()
			}
			continue
		}
		if next != nil && (chunks == nil || next.HistorySafe) && (len(sent) == 0 || len(sent) < 64 && bytes+next.Bytes() <= 256<<10) {
			sequence++
			var history []byte
			if next.History != nil {
				chunks = next.History
				next.History = nil
				chunkFrame = make([]byte, 14, 14+(12<<10))
				deadline = time.Now().Add(2 * time.Minute)
			} else if rowsMode == "2" && next.HistoryRows >= 256 {
				// The detached TXR1 backing array becomes the history message.
				// Only copy the viewport, never the (potentially much larger) prefix.
				rows := next.PackedRows
				end := 4
				for range next.HistoryRows {
					end += 2 + int(binary.LittleEndian.Uint16(rows[end:])&0x7fff)
				}
				history = rows[:end:end]
				copy(history, "TXH2")
				next.PackedRows = append([]byte("TXR2"), rows[end:]...)
			}
			// A native ping cannot overtake a single large WebSocket frame. Its
			// short control deadline would cancel a progressing recovery, even
			// after Write returns with megabytes still queued in TCP.
			if sequence == 1 {
				if len(history) > 0 {
					pingAfter = 2
				} else if len(next.Snapshot)+len(next.PackedRows) > 256<<10 {
					pingAfter = 1
				} else {
					close(startPings)
				}
			}
			timeout := 10 * time.Second
			if next.Type == "snapshot" {
				timeout = 2 * time.Minute
			}
			writeCtx, stop := context.WithTimeout(ctx, timeout)
			var err error
			if next.Type == "data" {
				frame := make([]byte, 8+len(next.Data))
				binary.BigEndian.PutUint64(frame, sequence)
				copy(frame[8:], next.Data)
				err = connection.Write(writeCtx, websocket.MessageBinary, frame)
			} else {
				// Safari requires a single compressed frame, including large recoveries.
				snapshot := next.Snapshot
				next.Snapshot = nil
				frame, marshalErr := json.Marshal(struct {
					terminal.Event
					Sequence uint64 `json:"sequence"`
				}{*next, sequence})
				if marshalErr != nil {
					stop()
					return marshalErr
				}
				if snapshot != nil {
					// Already validated and encoded. Avoid a second JSON scan and
					// escape pass over every cell in the scrollback.
					const key = `,"snapshot":`
					data := make([]byte, 0, len(frame)+len(key)+len(snapshot))
					data = append(data, frame[:len(frame)-1]...)
					data = append(data, key...)
					data = append(data, snapshot...)
					frame = append(data, '}')
				}
				kind := websocket.MessageText
				if next.PackedRows != nil {
					kind = websocket.MessageBinary
					n := len(frame)
					frame = append(next.PackedRows, frame...)
					frame = binary.LittleEndian.AppendUint32(frame, uint32(n))
					next.PackedRows = nil
				}
				err = connection.Write(writeCtx, kind, frame)
			}
			stop()
			if err != nil {
				return err
			}
			if next.Type == "snapshot" && history == nil && chunks == nil {
				attachment.SnapshotWritten()
			}
			bytes += next.Bytes()
			sent = append(sent, sentEvent{*next, sequence, time.Now().Add(timeout)})
			next = nil
			if history != nil {
				// Keep processing the visible ACK (and thus enabling stdin) even
				// when the history write is blocked by a slow receiver.
				sequence++
				sent = append(sent, sentEvent{sequence: sequence, deadline: time.Now().Add(timeout)})
				written := make(chan error, 1)
				historyWritten = written
				go func() {
					writeCtx, stop := context.WithTimeout(ctx, timeout)
					defer stop()
					written <- connection.Write(writeCtx, websocket.MessageBinary, history)
				}()
			}
			continue
		}
		var events <-chan terminal.Event
		if historyWritten == nil && next == nil && (sequence == 0 || acknowledged > 0) && len(sent) < 64 && bytes < 256<<10 {
			events = attachment.Events
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-historyWritten:
			if err != nil {
				return err
			}
			historyWritten = nil
			attachment.SnapshotWritten()
		case event, ok := <-events:
			if !ok {
				return nil
			}
			next = &event
		case ack := <-rendered:
			if ack.sequence <= acknowledged || ack.sequence > sequence || acknowledged == 0 && ack.sequence != 1 {
				ack.done <- i18n.New("backend.server.invalidTerminalRenderAcknowledgement")
				return i18n.New("backend.server.invalidTerminalRenderAcknowledgement")
			}
			acknowledged = ack.sequence
			if pingAfter != 0 && acknowledged >= pingAfter {
				close(startPings)
				pingAfter = 0
			}
			for len(sent) > 0 && sent[0].sequence <= acknowledged {
				if sent[0].event.Type != "" { // History shares the snapshot's charge.
					bytes -= sent[0].event.Bytes()
					attachment.Release(sent[0].event)
				} else if rowsMode == "3" {
					outstanding--
				}
				sent[0] = sentEvent{}
				sent = sent[1:]
			}
			ack.done <- nil
		case now := <-ticker.C:
			if chunks != nil && now.After(deadline) || len(sent) > 0 && now.After(sent[0].deadline) {
				return i18n.New("backend.server.terminalRendererTimedOut")
			}
		}
	}
}

func terminalArchiveFailure(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	var message *i18n.Error
	if errors.As(err, &message) && message.Key == "backend.terminal.terminalNotFound" {
		status = http.StatusNotFound
	} else if message != nil && message.Key == "backend.terminal.archiveMustBeClosed" {
		status = http.StatusConflict
	}
	failure(w, status, err)
}

func (s *Server) terminalRoute(w http.ResponseWriter, r *http.Request, session *login) {
	path := strings.TrimPrefix(r.URL.Path, "/api/terminals/")
	id, action, _ := strings.Cut(path, "/")
	if action == "input-draft" {
		var input *files.TerminalDraft
		switch r.Method {
		case "GET":
		case "PUT":
			if err := decode(w, r, &input, files.MaxInputDraftJSON); err != nil || input == nil {
				failure(w, 400, i18n.New("backend.server.invalidRequestBody"))
				return
			}
		default:
			failure(w, 405, i18n.New("backend.server.methodNotAllowed"))
			return
		}
		draft, err := s.Terminals.InputDraft(r.Context(), session.user, id, input)
		if err != nil {
			var message *i18n.Error
			if errors.As(err, &message) && message.Key == "term.inputDraftChanged" {
				failure(w, 409, err)
			} else if message != nil && message.Key == "backend.terminal.inputIsTooLarge" {
				failure(w, 400, err)
			} else {
				terminalArchiveFailure(w, err)
			}
			return
		}
		jsonResponse(w, 200, draft)
		return
	}
	if action == "archive" && r.Method == "GET" {
		archive, err := s.Terminals.Archive(r.Context(), session.user, id)
		if err != nil {
			terminalArchiveFailure(w, err)
			return
		}
		// tail=N returns only the last N lines, for previews that need not move the whole text.
		if value := r.URL.Query().Get("tail"); value != "" {
			lines, err := strconv.Atoi(value)
			if err != nil || lines < 1 || lines > 100000 {
				failure(w, 400, i18n.New("backend.server.invalidRequestBody"))
				return
			}
			var text files.TerminalArchive
			if string(archive) != "null" && json.Unmarshal(archive, &text) == nil {
				text.Text = tailLines(text.Text, lines)
				jsonResponse(w, 200, text)
				return
			}
		}
		jsonResponse(w, 200, archive)
		return
	}
	if action == "archive" && r.Method == "DELETE" {
		if err := s.Terminals.DeleteArchive(r.Context(), session.user, id); err != nil {
			terminalArchiveFailure(w, err)
			return
		}
		jsonResponse(w, 200, map[string]bool{"ok": true})
		return
	}
	value, err := s.Terminals.Get(session.user, id)
	if err != nil {
		if action == "" && r.Method == "GET" {
			values, listErr := s.Terminals.ArchiveInventory(r.Context(), session.user)
			if listErr != nil {
				failure(w, 500, listErr)
				return
			}
			for _, info := range values {
				if info.ID == id {
					jsonResponse(w, 200, info)
					return
				}
			}
		}
		if action == "" && r.Method == "DELETE" {
			if closeErr := s.Terminals.CloseArchive(r.Context(), session.user, id); closeErr != nil {
				terminalArchiveFailure(w, closeErr)
				return
			}
			s.Terminals.PruneHistory(session.user)
			jsonResponse(w, 200, map[string]bool{"ok": true})
			return
		}
		failure(w, 404, err)
		return
	}
	if action == "display" || strings.HasPrefix(action, "display/") {
		s.terminalDisplay(w, r, value, action)
		return
	}
	if action == "cwd" && r.Method == "GET" {
		directory, err := value.WorkingDirectory(r.Context())
		if err != nil {
			failure(w, 400, err)
			return
		}
		jsonResponse(w, 200, map[string]string{"path": directory})
		return
	}
	if action == "input-history" {
		var input struct {
			Text string `json:"text"`
		}
		switch r.Method {
		case "GET":
		case "POST":
			if err := decode(w, r, &input); err != nil {
				failure(w, 400, err)
				return
			}
		default:
			failure(w, 405, i18n.New("backend.server.methodNotAllowed"))
			return
		}
		history, err := value.InputHistory(r.Context(), input.Text)
		if err != nil {
			failure(w, 400, err)
			return
		}
		jsonResponse(w, 200, history)
		return
	}
	if action == "ws" && r.Method == "GET" {
		if r.Header.Get("Origin") == "" {
			failure(w, 403, i18n.New("backend.server.websocketOriginIsRequired"))
			return
		}
		viewer := r.URL.Query().Get("viewer")
		if viewer != "" && (len(viewer) != 32 || strings.Trim(viewer, "0123456789abcdef") != "") {
			failure(w, 400, i18n.New("backend.server.invalidRequestBody"))
			return
		}
		connection, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			InsecureSkipVerify: true, CompressionMode: websocket.CompressionNoContextTakeover, CompressionThreshold: 1024,
		})
		if err != nil {
			return
		}
		var attachment *terminal.Attachment
		defer func() {
			connection.CloseNow()
			if attachment != nil {
				attachment.Close()
			}
		}()
		connection.SetReadLimit(65536)
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		recovery, finishRecovery := context.WithTimeout(ctx, 2*time.Minute)
		rows := r.URL.Query().Get("rows")
		attachment, err = value.AttachDisplay(recovery, viewer, rows)
		finishRecovery()
		if err != nil {
			connection.Close(websocket.StatusTryAgainLater, err.Error())
			return
		}
		go func() {
			select {
			case <-attachment.Done:
				cancel()
			case <-ctx.Done():
			}
		}()
		startPings := make(chan struct{})
		go func() {
			select {
			case <-ctx.Done():
				return
			case <-startPings:
			}
			ticker := time.NewTicker(20 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					pingCtx, stop := context.WithTimeout(ctx, 8*time.Second)
					err := connection.Ping(pingCtx)
					stop()
					if err != nil {
						cancel()
						return
					}
				}
			}
		}()
		rendered := make(chan terminalAckRequest)
		go func() { defer cancel(); _ = terminalOutput(ctx, connection, attachment, rendered, rows, startPings) }()
		type mutation struct {
			data          []byte
			control       string
			columns, rows int
		}
		// Reserve separate control slots: a resize is legal even with a full input window.
		const window = 64
		inputQueue := make(chan mutation, 2*window)
		var inputFrames, inputBytes, controls atomic.Int64
		ready := false
		notice := func(err error) {
			data, _ := json.Marshal(terminal.Event{Type: "error", Message: err.Error(), Text: i18n.Describe(err)})
			writeCtx, stop := context.WithTimeout(ctx, time.Second)
			defer stop()
			_ = connection.Write(writeCtx, websocket.MessageText, data)
		}
		// One writer preserves input order without blocking render acknowledgements or heartbeats.
		go func() {
			defer cancel()
			for {
				select {
				case <-ctx.Done():
					return
				case op := <-inputQueue:
					if ctx.Err() != nil {
						return
					}
					var err error
					var reply string
					switch op.control {
					case "take-control":
						err = attachment.TakeControl()
						controls.Add(-1)
					case "resize":
						err = attachment.Resize(op.columns, op.rows)
						controls.Add(-1)
						reply = `{"type":"resize-ack"}`
					default:
						err = attachment.Write(ctx, op.data)
						inputBytes.Add(-int64(len(op.data)))
						inputFrames.Add(-1)
						reply = `{"type":"ack"}`
					}
					if err != nil {
						notice(err)
						return
					}
					if reply == "" {
						continue
					}
					writeCtx, stop := context.WithTimeout(ctx, 10*time.Second)
					err = connection.Write(writeCtx, websocket.MessageText, []byte(reply))
					stop()
					if err != nil {
						return
					}
				}
			}
		}()
		for {
			kind, data, err := connection.Read(ctx)
			if err != nil {
				return
			}
			if kind == websocket.MessageBinary {
				if !ready || len(data) == 0 || inputFrames.Add(1) > window || inputBytes.Add(int64(len(data))) > 65536 {
					notice(i18n.New("backend.server.terminalInputWindowIsUnavailable"))
					return
				}
				select {
				case inputQueue <- mutation{data: data}:
				case <-ctx.Done():
					return
				}
				continue
			}
			var input struct {
				Type     string `json:"type"`
				Nonce    string `json:"nonce"`
				Columns  int    `json:"columns"`
				Rows     int    `json:"rows"`
				Sequence uint64 `json:"sequence"`
			}
			if len(data) > 4096 || json.Unmarshal(data, &input) != nil {
				notice(i18n.New("backend.server.invalidTerminalControlMessage"))
				return
			}
			switch input.Type {
			case "ping":
				if len(input.Nonce) != 32 || strings.Trim(input.Nonce, "0123456789abcdef") != "" {
					err = i18n.New("backend.server.invalidTerminalControlMessage")
				} else {
					writeCtx, stop := context.WithTimeout(ctx, 10*time.Second)
					err = wsjson.Write(writeCtx, connection, struct {
						Type  string `json:"type"`
						Nonce string `json:"nonce"`
					}{"pong", input.Nonce})
					stop()
				}
			case "rendered":
				ack := terminalAckRequest{sequence: input.Sequence, done: make(chan error, 1)}
				select {
				case rendered <- ack:
				case <-ctx.Done():
					return
				}
				select {
				case err = <-ack.done:
				case <-ctx.Done():
					return
				}
				if err == nil && input.Sequence == 1 {
					ready = true
				}
			case "resize", "take-control":
				if input.Type == "resize" {
					if !ready {
						err = i18n.New("backend.server.terminalIsRecovering")
						break
					}
					if err = terminal.ValidateSize(input.Columns, input.Rows); err != nil {
						break
					}
				}
				if controls.Add(1) > window {
					err = i18n.New("backend.server.terminalInputWindowIsUnavailable")
				} else {
					inputQueue <- mutation{control: input.Type, columns: input.Columns, rows: input.Rows}
				}
			default:
				err = i18n.New("backend.server.unknownTerminalControlMessage")
			}
			if err != nil {
				notice(err)
				return
			}
		}
	}
	if action != "" {
		failure(w, 404, i18n.New("backend.server.terminalEndpointNotFound"))
		return
	}
	switch r.Method {
	case "GET":
		jsonResponse(w, 200, value.Info())
	case "DELETE":
		if err = value.Close(); err != nil {
			failure(w, 500, err)
			return
		}
		jsonResponse(w, 200, map[string]bool{"ok": true})
	case "PATCH":
		var input struct {
			Name string `json:"name"`
		}
		if err = decode(w, r, &input); err == nil {
			err = value.Rename(input.Name)
		}
		if err != nil {
			failure(w, 400, err)
			return
		}
		jsonResponse(w, 200, value.Info())
	default:
		failure(w, 405, i18n.New("backend.server.methodNotAllowed"))
	}
}

// tailLines returns the last count lines of text.
func tailLines(text string, count int) string {
	end := len(text)
	for ; count > 0; count-- {
		index := strings.LastIndexByte(text[:end], '\n')
		if index < 0 {
			return text
		}
		end = index
	}
	return text[end+1:]
}
