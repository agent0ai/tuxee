package security

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	// LogDirectory names the daily log folder inside its owning state directory.
	LogDirectory = "security-logs"
	// LogRetentionDays bounds how many daily files stay beside the current one.
	LogRetentionDays = 30
	// LogDayBytes caps one day so a login flood cannot fill the disk.
	LogDayBytes      = 8 << 20
	logTruncatedName = "log.truncated"
	logTruncated     = logTruncatedName + " daily size limit reached; later events of this day are not recorded"
)

var logName = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}\.log$`)

// Event is one line of a security log. User and Detail may hold text typed by
// an anonymous client; String bounds and quotes them.
type Event struct {
	Time   time.Time `json:"time"`
	Name   string    `json:"name"`
	User   string    `json:"user,omitempty"`
	IP     string    `json:"ip,omitempty"`
	Agent  string    `json:"agent,omitempty"`
	Detail string    `json:"detail,omitempty"`
}

func quoted(value string) string {
	value = strings.ToValidUTF8(value, "�")
	for len(value) > 128 {
		_, size := utf8.DecodeLastRuneInString(value)
		value = value[:len(value)-size]
	}
	return strconv.QuoteToGraphic(value)
}

// String renders `time event user="…" ip=… detail="…"` on a single line.
func (e Event) String() string {
	line := e.Time.Format(time.RFC3339) + " " + e.Name
	if e.User != "" {
		line += " user=" + quoted(e.User)
	}
	if e.IP != "" {
		line += " ip=" + quoted(e.IP)
	}
	if e.Detail != "" {
		line += " detail=" + quoted(e.Detail)
	}
	if e.Agent != "" {
		line += " agent=" + quoted(e.Agent)
	}
	return line + "\n"
}

func parseEvent(line string) (Event, bool) {
	var e Event
	stamp, rest, _ := strings.Cut(line, " ")
	moment, err := time.Parse(time.RFC3339, stamp)
	if err != nil {
		return e, false
	}
	e.Time = moment
	e.Name, rest, _ = strings.Cut(rest, " ")
	for rest != "" {
		key, value, ok := strings.Cut(rest, "=")
		if !ok {
			break
		}
		text, err := strconv.QuotedPrefix(value)
		if err != nil {
			break
		}
		rest = strings.TrimPrefix(value[len(text):], " ")
		text, _ = strconv.Unquote(text)
		switch key {
		case "user":
			e.User = text
		case "ip":
			e.IP = text
		case "agent":
			e.Agent = text
		case "detail":
			e.Detail = text
		}
	}
	return e, e.Name != ""
}

// History bounds: how far back ReadLog looks and how many events of one kind
// (name and detail) it returns. Each day file is read whole: AppendLog caps it.
const (
	HistoryDays  = 7
	historyLimit = 100
)

// History is the recent part of a security log: the newest events of each
// kind, newest first, and how many events of each name the period holds.
// Kinds include the detail so a flood of one cause cannot hide another.
// Truncated reports a day that reached its size limit, so totals are a
// lower bound. Version changes whenever the read result may change; Unchanged
// means it matched the caller's version and nothing else was read.
type History struct {
	Events    []Event        `json:"events,omitempty"`
	Totals    map[string]int `json:"totals,omitempty"`
	Truncated bool           `json:"truncated,omitempty"`
	Version   string         `json:"version"`
	Unchanged bool           `json:"unchanged,omitempty"`
}

// ReadLog returns the history of the given event names over the last
// HistoryDays. Missing logs are an empty history.
func ReadLog(directory string, now time.Time, version string, names ...string) (History, error) {
	history := History{Totals: make(map[string]int, len(names))}
	dir, err := os.OpenFile(directory, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if errors.Is(err, os.ErrNotExist) {
		return history, nil
	}
	if err != nil {
		return History{}, err
	}
	defer dir.Close()
	// Old events leave the window as time passes, so the hour is part of the version.
	signature := sha256.New()
	fmt.Fprintln(signature, now.Format("2006-01-02T15"), names)
	var files []*os.File
	defer func() {
		for _, file := range files {
			file.Close()
		}
	}()
	for day := 0; day <= HistoryDays; day++ {
		name := now.AddDate(0, 0, -day).Format("2006-01-02") + ".log"
		file, err := os.OpenFile(fmt.Sprintf("/proc/self/fd/%d/%s", dir.Fd(), name), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			files = append(files, nil)
			continue
		}
		files = append(files, file)
		if info, err := file.Stat(); err == nil && info.Mode().IsRegular() {
			fmt.Fprintln(signature, name, info.Size(), info.ModTime().UnixNano())
		}
	}
	history.Version = hex.EncodeToString(signature.Sum(nil)[:12])
	if version == history.Version {
		return History{Version: version, Unchanged: true}, nil
	}
	wanted := make(map[string]bool, len(names))
	for _, name := range names {
		wanted[name] = true
	}
	since := now.Add(-HistoryDays * 24 * time.Hour)
	kept := map[[2]string]int{}
	for day, file := range files {
		if file == nil {
			continue
		}
		info, err := file.Stat()
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		// A file grown past the cap by other means is read from its newest part.
		offset := max(0, info.Size()-LogDayBytes)
		data := make([]byte, info.Size()-offset)
		n, _ := file.ReadAt(data, offset)
		lines := strings.Split(string(data[:n]), "\n")
		if offset > 0 {
			lines = lines[1:]
		}
		for index := len(lines) - 1; index >= 0; index-- {
			line := lines[index]
			_, rest, _ := strings.Cut(line, " ")
			name, _, _ := strings.Cut(rest, " ")
			if name == logTruncatedName {
				history.Truncated = true
			}
			if !wanted[name] {
				continue
			}
			event, ok := parseEvent(line)
			// Only the oldest day can hold events outside the window.
			if !ok || day == HistoryDays && event.Time.Before(since) {
				continue
			}
			history.Totals[name]++
			if kind := [2]string{name, event.Detail}; kept[kind] < historyLimit {
				kept[kind]++
				history.Events = append(history.Events, event)
			}
		}
	}
	return history, nil
}

// AppendLog adds one line to the local day's file in a private directory owned
// by the caller. A new day removes files past the retention period.
func AppendLog(directory string, now time.Time, line string) error {
	if err := os.MkdirAll(directory, 0700); err != nil {
		return err
	}
	dir, err := os.OpenFile(directory, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer dir.Close()
	info, err := dir.Stat()
	if err != nil {
		return err
	}
	if info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) || info.Mode().Perm()&0022 != 0 {
		return os.ErrPermission
	}
	if line == "" {
		return nil
	}
	base := fmt.Sprintf("/proc/self/fd/%d/", dir.Fd())
	name := now.Format("2006-01-02") + ".log"
	file, err := os.OpenFile(base+name, os.O_WRONLY|os.O_APPEND|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		file, err = os.OpenFile(base+name, os.O_WRONLY|os.O_APPEND|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0600)
		if err == nil {
			prune(dir, base, now)
		}
	}
	if err != nil {
		return err
	}
	defer file.Close()
	info, err = file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return os.ErrPermission
	}
	if info.Size() >= LogDayBytes {
		return nil
	}
	marker := now.Format(time.RFC3339) + " " + logTruncated
	if remaining := int(LogDayBytes - info.Size()); len(line) > remaining-len(marker) {
		// Pad to the limit so the marker is written once.
		line = marker + strings.Repeat(" ", max(0, remaining-len(marker)-1)) + "\n"
	}
	_, err = file.WriteString(line)
	return err
}

func prune(dir *os.File, base string, now time.Time) {
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return
	}
	oldest := now.AddDate(0, 0, -LogRetentionDays).Format("2006-01-02") + ".log"
	for _, name := range names {
		if logName.MatchString(name) && name < oldest {
			_ = os.Remove(base + name)
		}
	}
}
