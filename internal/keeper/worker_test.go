package keeper

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
	"tuxee/internal/i18n"
	"tuxee/internal/identity"
)

func TestHelperReadiness(t *testing.T) {
	for _, test := range []struct {
		name, script, diagnostic, french string
		exitCode                         int
	}{
		{"silent exit", "exit 7", "exit status 7", "code de sortie 7", 7},
		{"clean exit", "exit 0", "without signaling readiness (exit status 0)", "code de sortie 0", 0},
		{"early diagnostic", "echo 'publish socket failed' >&2; exit 3", "publish socket failed: helper exited without signaling readiness (exit status 3)", "publish socket failed : le processus auxiliaire s’est arrêté sans signaler qu’il était prêt (code de sortie 3)", 3},
		{"timeout", "echo 'setup in progress' >&2; exec sleep 60", "setup in progress: helper readiness timed out", "setup in progress : délai d’attente du signal de disponibilité dépassé", -1},
		{"ready", "echo TUXEE_KEEPER_READY >&2; exec 2>&-; exec sleep 60", "", "", 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			cmd := exec.Command("/bin/sh", "-c", test.script)
			stop, err := startHelper(cmd)
			if stop != nil {
				defer stop()
			}
			if test.diagnostic == "" {
				if err != nil || stop == nil {
					t.Fatalf("helper didn't signal readiness: %v", err)
				}
				return
			}
			if stop != nil || err == nil || !strings.Contains(err.Error(), test.diagnostic) {
				t.Fatalf("startup error %v, want %q", err, test.diagnostic)
			}
			assertFrenchDiagnostic(t, phaseError("audio", "backend.keeper.startup", err), "tuxee-keeper/audio (démarrage)", test.french)
			if test.exitCode == -1 {
				if !errors.Is(err, os.ErrDeadlineExceeded) {
					t.Fatalf("timeout cause lost: %v", err)
				}
				deadline := time.Now().Add(time.Second)
				for !errors.Is(cmd.Process.Signal(syscall.Signal(0)), os.ErrProcessDone) {
					if time.Now().After(deadline) {
						t.Fatal("timed-out helper is still running")
					}
					time.Sleep(10 * time.Millisecond)
				}
			} else if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != test.exitCode {
				t.Fatalf("helper wasn't reaped with the expected status: %v", cmd.ProcessState)
			}
		})
	}
}

func TestStartWithStaleKeeperSockets(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("credential worker")
	}
	state := t.TempDir()
	t.Setenv("XDG_STATE_HOME", state)
	user, err := identity.Lookup("root")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := OpenDirectory(user, filepath.Join(state, "missing")); err != nil {
		assertFrenchDiagnostic(t, err, "répertoire de travail", "code de sortie 1", "missing")
	} else {
		t.Fatal("opened missing working directory")
	}
	for _, id := range []string{"012345678901234567890123", "audio"} {
		t.Run(id, func(t *testing.T) {
			const instance = "stale-socket"
			if _, err := Connect(user, id, instance); err != nil {
				assertFrenchDiagnostic(t, err, "répertoire de métadonnées", "code de sortie 1")
			} else {
				t.Fatal("connected without metadata")
			}
			dir, err := access(user, accessRequest{Operation: "directory", ID: id, Instance: instance, Create: true})
			if err != nil {
				t.Fatal(err)
			}
			defer dir.Close()
			// Use a short socket path even when the test directory name is long.
			folder := "/proc/self/fd/" + strconv.FormatUint(uint64(dir.Fd()), 10)
			for _, name := range []string{"keeper.sock", "keeper.sock.new"} {
				addr := &net.UnixAddr{Net: "unixpacket", Name: filepath.Join(folder, name)}
				socket, err := net.ListenUnix(addr.Net, addr)
				if err != nil {
					t.Fatal(err)
				}
				socket.SetUnlinkOnClose(false)
				socket.Close()
			}
			if _, err := Connect(user, id, instance); err != nil {
				assertFrenchDiagnostic(t, err, "connexion au socket", "code de sortie 1")
			} else {
				t.Fatal("connected to stale socket")
			}
			history := filepath.Join(folder, "output.txt")
			if err := os.WriteFile(history, []byte("retained history"), 0600); err != nil {
				t.Fatal(err)
			}
			client, err := Start(user, id, instance)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			defer client.Stop()
			if err := client.Save(1, []byte("live keeper")); err != nil {
				t.Fatal(err)
			}
			unexpected, err := Start(user, id, instance)
			if unexpected != nil {
				unexpected.Stop()
				unexpected.Close()
			}
			if err == nil || !strings.Contains(err.Error(), "directory already owned") {
				t.Fatalf("second start didn't report the live owner's lock: %v", err)
			}
			if data, err := client.Load(1, 32); err != nil || string(data) != "live keeper" {
				t.Fatalf("failed launch disturbed the live helper: %q (%v)", data, err)
			}
			if data, err := os.ReadFile(history); err != nil || string(data) != "retained history" {
				t.Fatalf("history changed: %q (%v)", data, err)
			}
		})
	}
}

func assertFrenchDiagnostic(t *testing.T, err error, want ...string) {
	t.Helper()
	data, jsonErr := json.Marshal(i18n.Describe(err))
	if jsonErr != nil {
		t.Fatal(jsonErr)
	}
	var message i18n.Message
	if err := json.Unmarshal(data, &message); err != nil {
		t.Fatal(err)
	}
	catalog := i18n.Catalog{Texts: i18n.NewStore(t.TempDir()).Bundle("fr", "").Texts}
	text := catalog.Text(message)
	for _, part := range want {
		if !strings.Contains(text, part) {
			t.Errorf("French diagnostic %q, missing %q", text, part)
		}
	}
}
