package keeper

import (
	"encoding/binary"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// hangupScope lists what a hanging-up guardian is still ending: its shell and
// foreground process groups (unless SIGHUP is ignored) and its owned sessions.
type hangupScope struct {
	groups, sessions []int
}

func parseHangupScope(p packet) *hangupScope {
	scope := &hangupScope{groups: []int{int(p.arg), int(p.aux)}}
	for i := 0; i+4 <= len(p.data); i += 4 {
		scope.sessions = append(scope.sessions, int(binary.BigEndian.Uint32(p.data[i:])))
	}
	return scope
}

// Elevated descendants can outlive their unprivileged parent. Only kernel peer
// identity and kernel-reported children authorize assistance, never protocol PIDs.
// A hangup scope only narrows that set to children the guardian is still ending.
func (c *Client) finishCleanup(scope *hangupScope) error {
	poll := []unix.PollFd{{Fd: int32(c.peer.Fd()), Events: unix.POLLIN}}
	if _, err := unix.Poll(poll, 0); err == nil && poll[0].Revents&unix.POLLIN != 0 {
		return nil
	}
	root, err := os.OpenRoot(fmt.Sprintf("/proc/%d", c.peerPID))
	if err != nil {
		return err
	}
	defer root.Close()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		poll := []unix.PollFd{{Fd: int32(c.peer.Fd()), Events: unix.POLLIN}}
		if _, err = unix.Poll(poll, 0); err != nil {
			return err
		}
		if poll[0].Revents&unix.POLLIN != 0 {
			return nil
		}
		data, err := root.ReadFile(fmt.Sprintf("task/%d/children", c.peerPID))
		if err != nil {
			return err
		}
		for _, id := range strings.Fields(string(data)) {
			pid, err := strconv.Atoi(id)
			if err != nil || pid <= 1 {
				continue
			}
			child, err := os.OpenRoot(fmt.Sprintf("/proc/%d", pid))
			if err != nil {
				continue
			}
			stat, e := child.ReadFile("stat")
			fields := strings.Fields(string(stat)[strings.LastIndexByte(string(stat), ')')+1:])
			// The proc directory pins the child even if it exits during this check.
			if e == nil && len(fields) > 2 && fields[1] == strconv.Itoa(c.peerPID) && (scope == nil || scope.includes(child, fields)) {
				poll[0].Revents = 0
				if _, e = unix.Poll(poll, 0); e != nil || poll[0].Revents != 0 {
					child.Close()
					if e != nil {
						return e
					}
					if poll[0].Revents&unix.POLLIN != 0 {
						return nil
					}
					return os.ErrClosed
				}
				proc, e := child.Open(".")
				if e == nil {
					_ = unix.PidfdSendSignal(int(proc.Fd()), unix.SIGKILL, nil, 0)
					proc.Close()
				}
			}
			child.Close()
		}
		time.Sleep(20 * time.Millisecond)
	}
	return fmt.Errorf("terminal processes have not finished stopping")
}

// includes reports whether a child (stat fields after the command name) is
// still being ended by a hangup.
func (scope *hangupScope) includes(child *os.Root, fields []string) bool {
	if len(fields) < 4 {
		return false
	}
	group, _ := strconv.Atoi(fields[2])
	session, _ := strconv.Atoi(fields[3])
	if session > 0 && slices.Contains(scope.sessions, session) {
		return true
	}
	if group <= 0 || !slices.Contains(scope.groups, group) {
		return false
	}
	status, err := child.ReadFile("status")
	if err != nil {
		return false
	}
	for line := range strings.SplitSeq(string(status), "\n") {
		if mask, ok := strings.CutPrefix(line, "SigIgn:"); ok {
			bits, err := strconv.ParseUint(strings.TrimSpace(mask), 16, 64)
			return err == nil && bits&1 == 0
		}
	}
	return true
}
