package files

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"tuxee/internal/i18n"
	"tuxee/internal/security"
)

func TestFactorEnrollmentRecoveryAndReset(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	ctx := context.Background()
	secret := security.NewSecret()
	code := security.Code(secret, time.Now().Unix()/30)
	result, err := securityOperation(ctx, Request{Operation: "security-enable", Content: secret, Version: code})
	if err != nil {
		t.Fatal(err)
	}
	if !result.Security.Enabled || len(result.Security.RecoveryCodes) != 8 {
		t.Fatal("incomplete enrollment")
	}
	codes := result.Security.RecoveryCodes
	if _, err = securityOperation(ctx, Request{Operation: "security-verify", Content: code}); err == nil {
		t.Fatal("enrollment code replayed")
	}
	var successes atomic.Int32
	var workers sync.WaitGroup
	for range 8 {
		workers.Go(func() {
			if _, err := securityOperation(ctx, Request{Operation: "security-verify", Content: codes[0]}); err == nil {
				successes.Add(1)
			}
		})
	}
	workers.Wait()
	if successes.Load() != 1 {
		t.Fatal("recovery code was not single-use")
	}
	// Recover from the intentionally triggered guess limit using the administrator path.
	path := filepath.Join(home, ".config/tuxee/security/two-factor.json")
	if err = os.WriteFile(filepath.Join(home, ".config/tuxee/settings.json"), []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(filepath.Join(home, ".config/tuxee"), 0755); err != nil {
		t.Fatal(err)
	}
	if _, err = resetConfiguration(ctx); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(filepath.Join(home, ".config/tuxee")); err != nil || info.Mode().Perm() != 0700 {
		t.Fatal("reset left a public configuration directory", err)
	}
	if _, err = os.Stat(path); err != nil {
		t.Fatal("settings reset removed 2FA", err)
	}
	if err = os.WriteFile(path, []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = securityOperation(ctx, Request{Operation: "security-status"}); err == nil {
		t.Fatal("corrupt factor bypassed")
	}
	if _, err = securityOperation(ctx, Request{Operation: "security-clear"}); err != nil {
		t.Fatal(err)
	}
	result, err = securityOperation(ctx, Request{Operation: "security-status"})
	if err != nil || result.Security.Enabled {
		t.Fatal("CLI recovery failed", err)
	}
}

func TestFactorThrottlingAndDisable(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	ctx := context.Background()
	secret := security.NewSecret()
	result, err := securityOperation(ctx, Request{Operation: "security-enable", Content: secret, Version: security.Code(secret, time.Now().Unix()/30)})
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if _, err = securityOperation(ctx, Request{Operation: "security-verify", Content: "bad"}); err == nil {
			t.Fatal("bad code accepted")
		}
	}
	verify := Request{Operation: "security-verify", Content: result.Security.RecoveryCodes[0], Mode: "required"}
	if _, err = securityOperation(ctx, verify); err == nil || i18n.Describe(err).Key != "backend.identity.loginAttemptLimit" {
		t.Fatal("guess limit bypassed")
	}
	path := filepath.Join(os.Getenv("HOME"), ".config/tuxee/security/two-factor.json")
	data, err := os.ReadFile(path)
	var factor security.Factor
	if err != nil || json.Unmarshal(data, &factor) != nil {
		t.Fatal("missing factor")
	}
	if remaining := factor.RetryAfter - time.Now().Unix(); remaining < 299 || remaining > 300 {
		t.Fatal("wrong cooldown", remaining)
	}
	factor.RetryAfter = time.Now().Unix() - 1
	data, err = json.Marshal(factor)
	if err != nil || os.WriteFile(path, data, 0600) != nil {
		t.Fatal("expire fixture cooldown")
	}
	if _, err = securityOperation(ctx, verify); err != nil {
		t.Fatal("cooldown did not expire", err)
	}
	if _, err = securityOperation(ctx, Request{Operation: "security-clear"}); err != nil {
		t.Fatal(err)
	}
	result, err = securityOperation(ctx, Request{Operation: "security-enable", Content: secret, Version: security.Code(secret, time.Now().Unix()/30)})
	if err != nil {
		t.Fatal(err)
	}
	result, err = securityOperation(ctx, Request{Operation: "security-clear"})
	if err != nil || result.Security.Enabled {
		t.Fatal("disable failed", err)
	}
}

func TestFactorStatusCreatesNoConfiguration(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	for _, request := range []Request{{Operation: "security-status"}, {Operation: "security-clear"}, {Operation: "security-verify"}} {
		result, err := securityOperation(t.Context(), request)
		if err != nil || result.Security == nil || result.Security.Enabled {
			t.Fatal(request.Operation, result, err)
		}
	}
	if _, err := securityOperation(t.Context(), Request{Operation: "security-verify", Mode: "required", Content: "000000"}); err == nil {
		t.Fatal("a required code passed without an enrolled factor")
	}
	if entries, _ := os.ReadDir(home); len(entries) != 0 {
		t.Fatal("reading the factor created account configuration")
	}
}

func TestCustomFactorProtection(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	policy := security.DefaultProtection()
	policy.FactorFailures = 1
	policy.CooldownMinutes = 7
	secret := security.NewSecret()
	enrollment, err := securityOperation(t.Context(), Request{Operation: "security-enable", Content: secret, Version: security.Code(secret, time.Now().Unix()/30)})
	if err != nil {
		t.Fatal(err)
	}
	req := Request{Operation: "security-verify", Mode: "authenticator", Content: "bad", Protection: &policy}
	if _, err := securityOperation(t.Context(), req); err == nil || i18n.Describe(err).Key != "security.invalidCode" {
		t.Fatal(err)
	}
	req.Mode = "required"
	req.Content = enrollment.Security.RecoveryCodes[0]
	_, err = securityOperation(t.Context(), req)
	if err == nil || i18n.Describe(err).Key != "backend.identity.loginAttemptLimit" {
		t.Fatal("cooldown bypassed")
	}
	if seconds := i18n.Describe(err).Vars["seconds"].(int64); seconds < 419 || seconds > 420 {
		t.Fatal(seconds)
	}
}
