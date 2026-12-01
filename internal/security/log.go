package security

import (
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
	LogDayBytes  = 8 << 20
	logTruncated = "log.truncated daily size limit reached; later events of this day are not recorded"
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

// History bounds: how far back ReadLog looks, how much of each day it reads
// and how many events of one name it returns.
const (
	HistoryDays  = 7
	historyBytes = 1 << 20
	historyLimit = 100
)

// ReadLog returns the newest events with the given names from the last
// HistoryDays, newest first. Missing logs are an empty history.
func ReadLog(directory string, now time.Time, names ...string) ([]Event, error) {
	dir, err := os.OpenFile(directory, os.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW, 0)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	since := now.Add(-HistoryDays * 24 * time.Hour)
	counts := make(map[string]int, len(names))
	for _, name := range names {
		counts[name] = 0
	}
	var events []Event
	for day := 0; day <= HistoryDays; day++ {
		file, err := os.OpenFile(fmt.Sprintf("/proc/self/fd/%d/%s.log", dir.Fd(), now.AddDate(0, 0, -day).Format("2006-01-02")), os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
		if err != nil {
			continue
		}
		info, err := file.Stat()
		if err != nil || !info.Mode().IsRegular() {
			file.Close()
			continue
		}
		offset := max(0, info.Size()-historyBytes)
		data := make([]byte, info.Size()-offset)
		n, _ := file.ReadAt(data, offset)
		file.Close()
		lines := strings.Split(string(data[:n]), "\n")
		if offset > 0 {
			lines = lines[1:]
		}
		for index := len(lines) - 1; index >= 0; index-- {
			event, ok := parseEvent(lines[index])
			if count, wanted := counts[event.Name]; ok && wanted && count < historyLimit && !event.Time.Before(since) {
				counts[event.Name]++
				events = append(events, event)
			}
		}
	}
	return events, nil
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
