package keeper

import (
	"bufio"
	"context"
	"fmt"
	"golang.org/x/sys/unix"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"tuxee/internal/identity"
)

func TestElevatedDescendantCleanup(t *testing.T) {
	if os.Geteuid() != 0 || os.Getenv("TUXEE_SYSTEM_TEST") != "1" {
		t.Skip("root and marked test user required")
	}
	user, err := identity.Lookup("tuxee-poc-desktop")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err = os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	// t.TempDir's parent must also be traversable by the dedicated account.
	if err = os.Chmod(filepath.Dir(dir), 0755); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(dir, "child.c")
	binary := filepath.Join(dir, "child")
	if err = os.WriteFile(source, []byte("#include <unistd.h>\nint main(void){if(setuid(0))return 1;write(1,\"ready\",5);for(;;)pause();}"), 0644); err != nil {
		t.Fatal(err)
	}
	if output, e := exec.Command("gcc", source, "-o", binary).CombinedOutput(); e != nil {
		t.Fatalf("build fixture: %s %v", output, e)
	}
	if err = os.Chmod(binary, os.ModeSetuid|0755); err != nil {
		t.Fatal(err)
	}
	for name, stop := range map[string]func(*Client) error{"stop": (*Client).Stop, "hangup": (*Client).Hangup} {
		t.Run(name, func(t *testing.T) {
			home := filepath.Join(dir, "home")
			os.Mkdir(home, 0700)
			os.Chown(home, int(user.UID), int(user.GID))
			user.Home = home
			c, err := Start(user, "012345678901234567890125", "elevated-test")
			if err != nil {
				t.Fatal(err)
			}
			defer c.Close()
			defer c.Stop()
			if c.peer == nil {
				t.Skip("kernel SO_PEERPIDFD required for privileged cleanup assistance")
			}
			cwd, err := OpenDirectory(user, home)
			if err != nil {
				t.Fatal(err)
			}
			defer cwd.Close()
			null, err := os.OpenFile("/dev/null", os.O_RDWR, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer null.Close()
			r, w, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer r.Close()
			defer w.Close()
			// A sibling in its own session is released by hangup, even while root
			// assistance ends the elevated process, and killed by Stop.
			cmd := user.Command(context.Background(), "/bin/sh", "-c", "setsid sleep 306 >/dev/null 2>&1 & echo $! > released; exec "+binary)
			job, err := c.Spawn(1, cmd.Args, cmd.Env, cwd, null, w, null, false)
			if err != nil {
				t.Fatal(err)
			}
			r.SetReadDeadline(time.Now().Add(5 * time.Second))
			b := make([]byte, 5)
			if _, err = r.Read(b); err != nil || string(b) != "ready" {
				t.Fatalf("setuid fixture failed: %q %v", b, err)
			}
			data, err := os.ReadFile(filepath.Join(home, "released"))
			if err != nil {
				t.Fatal(err)
			}
			released, err := strconv.Atoi(strings.TrimSpace(string(data)))
			if err != nil {
				t.Fatal(err)
			}
			handle, err := unix.PidfdOpen(released, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer unix.Close(handle)
			defer unix.PidfdSendSignal(handle, unix.SIGKILL, nil, 0)
			for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
				if session, _ := unix.Getsid(released); session == released {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("sibling did not start its own session")
				}
			}
			if err = stop(c); err != nil {
				t.Fatal(err)
			}
			if err = unix.Kill(job.PID, 0); err != unix.ESRCH {
				t.Fatal("elevated process survived", err)
			}
			poll := []unix.PollFd{{Fd: int32(handle), Events: unix.POLLIN}}
			if _, err = unix.Poll(poll, 0); err != nil {
				t.Fatal(err)
			}
			if survived := poll[0].Revents == 0; survived != (name == "hangup") {
				t.Fatalf("released sibling survived=%v after %s", survived, name)
			}
		})
	}
}

// Hangup follows a dropped SSH session: hung-up processes end, deliberately
// detached ones are released to init.
func TestHangupReleasesDetachedProcesses(t *testing.T) {
	c, job, _, _ := fixture(t, `sleep 304 & echo P $!
set -m
nohup sleep 301 >/dev/null 2>&1 & echo N $!
setsid sh -c 'echo S $$; exec sleep 302' &
sleep 0.2
sleep 303 & echo B $!
sh -c 'trap ":" HUP; echo F $$; while :; do sleep 0.05; done'`)
	pids := map[string]int{}
	var output string
	for offset := c.Head; len(pids) < 5; {
		record := next(t, c, offset)
		offset = record.Offset
		output += string(record.Data)
		for line := range strings.SplitSeq(output, "\n") {
			if fields := strings.Fields(line); len(fields) == 2 {
				if pid, err := strconv.Atoi(fields[1]); err == nil {
					pids[fields[0]] = pid
				}
			}
		}
	}
	pids["shell"] = job.PID
	// A non-terminal job (like a display runtime) and its descendants in other
	// process groups always end with the terminal.
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	null, err := os.OpenFile("/dev/null", os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	cwd, err := os.Open("/")
	if err != nil {
		t.Fatal(err)
	}
	defer cwd.Close()
	display, err := c.Spawn(2, []string{"/bin/sh", "-c", "python3 -c 'import os, time; os.setpgid(0, 0); print(os.getpid(), flush=True); time.sleep(305)' & wait"}, os.Environ(), cwd, null, w, null, false)
	w.Close()
	if err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(r).ReadString('\n')
	if pids["X"], err = strconv.Atoi(strings.TrimSpace(line)); err != nil {
		t.Fatal(line, err)
	}
	if group, _ := unix.Getpgid(pids["X"]); group == display.PID {
		t.Fatal("display descendant must use its own process group")
	}
	// Pidfds pin identities, so a recycled PID cannot look like a survivor.
	handles := map[string]int{}
	for name, pid := range pids {
		fd, err := unix.PidfdOpen(pid, 0)
		if err != nil {
			t.Fatal(name, err)
		}
		handles[name] = fd
	}
	t.Cleanup(func() {
		for _, fd := range handles {
			unix.PidfdSendSignal(fd, unix.SIGKILL, nil, 0)
			unix.Close(fd)
		}
	})
	started := time.Now()
	if err := c.Hangup(); err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed > 3*time.Second {
		t.Fatal("hangup grace took", elapsed)
	}
	for name, want := range map[string]bool{"shell": false, "X": false, "P": false, "F": false, "N": true, "S": true, "B": true} {
		// A pidfd becomes readable when its process exits.
		poll := []unix.PollFd{{Fd: int32(handles[name]), Events: unix.POLLIN}}
		if _, err := unix.Poll(poll, 0); err != nil {
			t.Fatal(err)
		}
		if alive := poll[0].Revents == 0; alive != want {
			t.Errorf("%s (%d): alive=%v, want %v\n%s", name, pids[name], alive, want, output)
		}
	}
	// Released processes belong to init once the acknowledged guardian exits.
	for deadline := time.Now().Add(2 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pids["S"]))
		if err != nil {
			t.Fatal(err)
		}
		fields := strings.Fields(string(data)[strings.LastIndexByte(string(data), ')')+1:])
		if parent, _ := strconv.Atoi(fields[1]); parent != c.peerPID {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("released process still belongs to the guardian")
		}
	}
}

// Jobs start with default signal dispositions even though the guardian ignores SIGPIPE.
func TestJobsStartWithDefaultSIGPIPE(t *testing.T) {
	c, _, _, _ := fixture(t, "grep '^SigIgn' /proc/self/status")
	// PTY read boundaries need not match grep's output line.
	var status strings.Builder
	for offset := c.Head; !strings.Contains(status.String(), "\n"); {
		record := next(t, c, offset)
		if record.Kind != Output || status.Len()+len(record.Data) > 256 {
			t.Fatal("incomplete or oversized signal status")
		}
		status.Write(record.Data)
		offset = record.Offset
	}
	fields := strings.Fields(status.String())
	if len(fields) != 2 {
		t.Fatalf("unexpected status %q", status.String())
	}
	mask, err := strconv.ParseUint(fields[1], 16, 64)
	if err != nil || mask&(1<<(unix.SIGPIPE-1)) != 0 {
		t.Fatalf("job inherited ignored SIGPIPE: %q %v", status.String(), err)
	}
}
