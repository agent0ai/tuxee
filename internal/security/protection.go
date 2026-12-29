package security

import "tuxee/internal/i18n"

// LoginProtection belongs to the instance, not a Linux account or network rule.
type LoginProtection struct {
	PasswordAttempts  int  `json:"passwordAttempts"`
	ChallengeAttempts int  `json:"challengeAttempts"`
	ChallengeMinutes  int  `json:"challengeMinutes"`
	FactorFailures    int  `json:"factorFailures"`
	CooldownMinutes   int  `json:"cooldownMinutes"`
	DummyChallenges   bool `json:"dummyChallenges"`
	ShowTimeouts      bool `json:"showTimeouts"`
}

func DefaultProtection() LoginProtection {
	return LoginProtection{PasswordAttempts: 30, ChallengeAttempts: 3, ChallengeMinutes: 2, FactorFailures: 3, CooldownMinutes: 5, DummyChallenges: true}
}

func ProtectionMaxima() LoginProtection {
	return LoginProtection{PasswordAttempts: 300, ChallengeAttempts: 10, ChallengeMinutes: 15, FactorFailures: 10, CooldownMinutes: 60}
}

func (p LoginProtection) Validate() error {
	m := ProtectionMaxima()
	if p.PasswordAttempts < 1 || p.PasswordAttempts > m.PasswordAttempts ||
		p.ChallengeAttempts < 1 || p.ChallengeAttempts > m.ChallengeAttempts ||
		p.ChallengeMinutes < 1 || p.ChallengeMinutes > m.ChallengeMinutes ||
		p.FactorFailures < 1 || p.FactorFailures > m.FactorFailures ||
		p.CooldownMinutes < 1 || p.CooldownMinutes > m.CooldownMinutes {
		return i18n.New("validation.invalid")
	}
	return nil
}

func (s *NetworkStore) LoadProtection() (LoginProtection, error) {
	p := DefaultProtection()
	if err := s.readPolicy("login-protection.json", &p); err != nil {
		return p, err
	}
	return p, p.Validate()
}

func (s *NetworkStore) SaveProtection(p LoginProtection) error {
	if err := p.Validate(); err != nil {
		return err
	}
	return s.writePolicy("login-protection.json", p)
}
