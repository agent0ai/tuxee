package desktop

import (
	"bufio"
	"context"
	"crypto/rand"
	_ "embed"
	"math/big"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"tuxee/internal/i18n"
	"tuxee/internal/keeper"

	"golang.org/x/sys/unix"
	"tuxee/internal/identity"
)

//go:embed session.sh
var startup string

type process struct {
	address string
	cmd     *exec.Cmd
	done    chan struct{}
	mu      sync.Mutex
	exited  bool
	job     *keeper.Job
}

func start(ctx context.Context, user identity.User, dir, password string) (*process, error) {
	return startOwned(ctx, user, dir, password, nil)
}

// Skip occupied paths, including sockets left by a killed X server. This is
// only a hint: Xvnc still owns locking and rejects concurrent collisions.
func displayNumber(tmp string, first int) (string, error) {
	for i := range 64 {
		number := strconv.Itoa(1000 + (first+i)%20000)
		if _, err := os.Lstat(tmp + "/.X11-unix/X" + number); !os.IsNotExist(err) {
			if err != nil {
				return "", err
			}
			continue
		}
		if _, err := os.Lstat(tmp + "/.X" + number + "-lock"); os.IsNotExist(err) {
			return ":" + number, nil
		} else if err != nil {
			return "", err
		}
	}
	return "", i18n.New("backend.desktop.guiSessionFailedToStartCheckTheServerLog")
}

func startOwned(ctx context.Context, user identity.User, dir, password string, owner *keeper.Client) (*process, error) {
	if owner != nil {
		if job, exited, err := owner.Job(2); err == nil && !exited {
			address, err := owner.Load(4, 4096)
			if err != nil {
				return nil, err
			}
			return retainedProcess(job, string(address)), nil
		}
	}
	for _, tool := range []string{"tuxee-Xvnc", "tuxee-vncpasswd", "matchbox-window-manager", "dbus-daemon"} {
		if _, err := exec.LookPath(tool); err != nil {
			return nil, i18n.New("backend.desktop.missingRuntimeTool", i18n.Vars{"tool": tool})
		}
	}
	number, err := rand.Int(rand.Reader, big.NewInt(20000))
	if err != nil {
		return nil, err
	}
	display, err := displayNumber("/tmp", int(number.Int64()))
	if err != nil {
		return nil, err
	}
	cmd := user.Command(context.Background(), "/bin/sh", "-c", startup, "tuxee-display", dir)
	cmd.Dir = user.Home
	cmd.Env = append(cmd.Env, "DISPLAY="+display, "XAUTHORITY="+dir+"/Xauthority", "XDG_RUNTIME_DIR="+dir+"/xdg", "XDG_SESSION_TYPE=x11")
	cmd.Stdin = strings.NewReader(password + "\n")
	cmd.Stderr = os.Stderr
	cmd.SysProcAttr.Setpgid = true
	if owner != nil {
		return startRetained(ctx, user, cmd, owner, display, password)
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		output.Close()
		return nil, err
	}
	s := &process{address: "/tmp/.X11-unix/X" + strings.TrimPrefix(display, ":"), cmd: cmd, done: make(chan struct{})}
	go func() {
		// Keep the leader's PID allocated until group cleanup and reaping are serialized.
		var status unix.Siginfo
		for unix.Waitid(unix.P_PID, cmd.Process.Pid, &status, unix.WEXITED|unix.WNOWAIT, nil) == unix.EINTR {
		}
		s.mu.Lock()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Wait()
		s.exited = true
		s.mu.Unlock()
		close(s.done)
	}()
	ready := make(chan bool, 1)
	go func() {
		line, err := bufio.NewReader(output).ReadString('\n')
		ready <- err == nil && line == "ready\n"
	}()
	timer := time.NewTimer(10 * time.Second)
	defer timer.Stop()
	select {
	case ok := <-ready:
		if ok {
			return s, nil
		}
	case <-ctx.Done():
	case <-timer.C:
	}
	s.close()
	return nil, i18n.New("backend.desktop.guiSessionFailedToStartCheckTheServerLog")
}

func (s *process) signal(signal syscall.Signal) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.exited {
		if s.job != nil {
			_ = s.job.Signal(unix.Signal(signal))
			return
		}
		_ = syscall.Kill(-s.cmd.Process.Pid, signal)
	}
}

func (s *process) close() {
	s.signal(syscall.SIGTERM)
	select {
	case <-s.done:
	case <-time.After(time.Second):
		s.signal(syscall.SIGKILL)
		<-s.done
	}
}
