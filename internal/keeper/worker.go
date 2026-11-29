package keeper

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"tuxee/internal/files"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"

	"golang.org/x/sys/unix"
)

//go:embed keeper.bin
var native []byte

var executable = sync.OnceValues(func() (*os.File, error) {
	f, err := sealed(native)
	if err == nil {
		err = f.Chmod(0555)
	}
	if err != nil && f != nil {
		f.Close()
	}
	return f, err
})

type accessRequest struct {
	Operation, ID, Instance, Path string
	Create                        bool
}

// Worker performs user-path resolution without changing the shared server identity.
func Worker() error {
	unix.Umask(0077)
	var r accessRequest
	if err := json.NewDecoder(io.LimitReader(os.Stdin, 8192)).Decode(&r); err != nil {
		return err
	}
	var f *os.File
	var err error
	switch r.Operation {
	case "directory", "connect":
		if r.ID == "audio" {
			f, err = files.AudioDirectory(r.Instance, r.Create)
		} else {
			f, err = files.TerminalDirectory(r.ID, r.Instance, r.Create)
		}
		if err != nil {
			return phaseError(r.ID, "backend.keeper.metadata", err)
		}
		if r.Operation == "connect" {
			err = f.Chdir()
			f.Close()
			f = nil
			if err != nil {
				return phaseError(r.ID, "backend.keeper.metadata", err)
			}
			var fd int
			fd, err = unix.Socket(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
			if err == nil {
				f = os.NewFile(uintptr(fd), "keeper-control")
				err = unix.Connect(fd, &unix.SockaddrUnix{Name: "keeper.sock"})
				if err == nil {
					var peer *unix.Ucred
					peer, err = unix.GetsockoptUcred(fd, unix.SOL_SOCKET, unix.SO_PEERCRED)
					if err == nil && peer.Uid != uint32(os.Geteuid()) {
						err = os.ErrPermission
					}
				}
			}
			if err != nil {
				err = phaseError(r.ID, "backend.keeper.socket", err)
			}
		}
	case "path":
		if !filepath.IsAbs(r.Path) {
			return phaseError("", "backend.keeper.workingDirectory", i18n.New("backend.terminal.workingDirectoryMustBeAbsolute"))
		}
		f, err = os.OpenFile(r.Path, os.O_RDONLY|unix.O_DIRECTORY, 0)
		if err != nil {
			return phaseError("", "backend.keeper.workingDirectory", err)
		}
	default:
		return os.ErrInvalid
	}
	if f != nil {
		defer f.Close()
	}
	if err != nil {
		return err
	}
	_, err = unix.SendmsgN(3, []byte{0}, unix.UnixRights(int(f.Fd())), nil, 0)
	return err
}

func access(user identity.User, request accessRequest) (*os.File, error) {
	phase := "backend.keeper.metadata"
	switch request.Operation {
	case "path":
		phase = "backend.keeper.workingDirectory"
	case "connect":
		phase = "backend.keeper.socket"
	}
	fail := func(err error) (*os.File, error) { return nil, phaseError(request.ID, phase, err) }
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return fail(err)
	}
	parent, child := os.NewFile(uintptr(pair[0]), "keeper-access"), os.NewFile(uintptr(pair[1]), "keeper-access-child")
	defer parent.Close()
	defer child.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := user.Command(ctx, identity.Self, "__keeper")
	if user.UID == uint32(os.Geteuid()) {
		if state := os.Getenv("XDG_STATE_HOME"); filepath.IsAbs(state) {
			cmd.Env = append(cmd.Env, "XDG_STATE_HOME="+state)
		}
	}
	data, _ := json.Marshal(request)
	cmd.Stdin = bytes.NewReader(data)
	cmd.ExtraFiles = []*os.File{child}
	var diagnostic bytes.Buffer
	cmd.Stderr = &diagnostic
	if err = cmd.Run(); err != nil {
		var message i18n.Message
		if json.Unmarshal(diagnostic.Bytes(), &message) == nil && message.Key == "backend.keeper.failed" {
			return nil, withExitStatus(err, &message, cmd.ProcessState.ExitCode())
		}
		return fail(withDiagnostic(err, diagnostic.String()))
	}
	data = make([]byte, 1)
	control := make([]byte, unix.CmsgSpace(4))
	_, n, flags, _, err := unix.Recvmsg(pair[0], data, control, unix.MSG_CMSG_CLOEXEC|unix.MSG_DONTWAIT)
	if err != nil {
		return fail(err)
	}
	messages, err := unix.ParseSocketControlMessage(control[:n])
	if err != nil {
		return fail(err)
	}
	var descriptors []int
	for _, msg := range messages {
		fds, e := unix.ParseUnixRights(&msg)
		if e != nil {
			err = e
		}
		descriptors = append(descriptors, fds...)
	}
	if err != nil || len(descriptors) != 1 || flags&unix.MSG_CTRUNC != 0 {
		for _, fd := range descriptors {
			unix.Close(fd)
		}
		return fail(i18n.New("backend.keeper.invalidAccessResponse"))
	}
	return os.NewFile(uintptr(descriptors[0]), "keeper-access-result"), nil
}

func phaseError(id, phase string, err error) error {
	helper := "tuxee-keeper"
	switch id {
	case "audio":
		helper += "/audio"
	case "":
	default:
		helper += "/terminal"
	}
	return i18n.Wrap("backend.keeper.failed", err, i18n.Vars{"helper": helper, "phase": i18n.Message{Key: phase}, "detail": i18n.Describe(err)})
}

func withExitStatus(err error, detail *i18n.Message, status int) error {
	return i18n.Wrap("backend.keeper.exitStatus", err, i18n.Vars{"detail": detail, "status": status})
}

func withDiagnostic(err error, diagnostic string) error {
	if detail := strings.TrimSpace(diagnostic); detail != "" {
		return i18n.Wrap("backend.keeper.diagnostic", err, i18n.Vars{"detail": i18n.Describe(err), "diagnostic": detail})
	}
	return err
}

func OpenDirectory(user identity.User, path string) (*os.File, error) {
	return access(user, accessRequest{Operation: "path", Path: path})
}

func Connect(user identity.User, id, instance string) (*Client, error) {
	f, err := access(user, accessRequest{Operation: "connect", ID: id, Instance: instance})
	if err != nil {
		return nil, err
	}
	defer f.Close()
	c, err := attach(f)
	if err != nil {
		return nil, phaseError(id, "backend.keeper.hello", err)
	}
	return c, nil
}

func Start(user identity.User, id, instance string) (*Client, error) {
	dir, err := access(user, accessRequest{Operation: "directory", ID: id, Instance: instance, Create: true})
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	binary, err := executable()
	if err != nil {
		return nil, phaseError(id, "backend.keeper.loadHelper", err)
	}
	cmd := user.Command(context.Background(), "/proc/self/fd/4")
	cmd.Args[0] = "tuxee-keeper"
	cmd.SysProcAttr.Pdeathsig = 0
	cmd.SysProcAttr.Setsid = true
	cmd.ExtraFiles = []*os.File{dir, binary}
	stop, err := startHelper(cmd)
	if err != nil {
		return nil, phaseError(id, "backend.keeper.startup", err)
	}
	c, err := Connect(user, id, instance)
	if err != nil {
		stop()
	}
	return c, err
}

func startHelper(cmd *exec.Cmd) (func(), error) {
	const marker = "TUXEE_KEEPER_READY\n"
	const maxDiagnostic = 4096
	// Wait must leave the startup reader open even when the child exits first.
	reader, writer, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	defer writer.Close()
	deadline := time.Now().Add(5 * time.Second)
	if err := reader.SetReadDeadline(deadline); err != nil {
		return nil, err
	}
	cmd.Stderr = writer
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	writer.Close()
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	// Reap asynchronously so a stuck child cannot extend the startup deadline.
	stop := func() { cmd.Process.Kill() }
	output, err := io.ReadAll(io.LimitReader(reader, maxDiagnostic+1))
	if err == nil && string(output) == marker {
		return stop, nil
	}
	switch {
	case err != nil:
		stop()
	case len(output) > maxDiagnostic:
		stop()
		output = output[:maxDiagnostic]
		err = i18n.New("backend.keeper.diagnosticLimit", i18n.Vars{"maxBytes": maxDiagnostic})
	default:
		timer := time.NewTimer(time.Until(deadline))
		defer timer.Stop()
		select {
		case err = <-exited:
			failure := i18n.Wrap("backend.keeper.noReadiness", err, nil)
			if status := cmd.ProcessState.ExitCode(); status >= 0 {
				err = withExitStatus(err, &failure.Message, status)
			} else {
				err = withDiagnostic(failure, err.Error())
			}
		case <-timer.C:
			stop()
			err = os.ErrDeadlineExceeded
		}
	}
	if errors.Is(err, os.ErrDeadlineExceeded) {
		err = i18n.Wrap("backend.keeper.readinessTimeout", err, nil)
	}
	return nil, withDiagnostic(err, string(output))
}
