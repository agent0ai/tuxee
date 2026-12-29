Parent DOX: [internal](../AGENTS.md).

# Purpose

Small authentication primitives and instance network policy.

# Ownership

Own TOTP, recovery-code hashing, IP/CIDR parsing, trusted-proxy resolution, atomic network-policy storage and the security-log line format and daily files. Files owns per-user persistence; server owns admission and enrollment.

# Local Contracts

- Empty allowed networks permits all; otherwise require an exact IP or IPv4/IPv6 CIDR match. No wildcard, DNS or implicit loopback exemption. Trust X-Forwarded-For only through explicitly trusted proxy networks, walking from the immediate peer toward the first untrusted address.
- `LoginProtection` owns the defaults and bounds for login limits and switches. Store it separately in `login-protection.json` using the same private, atomic policy I/O. Missing files use defaults; invalid policies fail closed. Network changes and CLI network recovery never change login protection.
- Store instance network policy in `security.json` in the protected instance state directory. Read changes without restart; malformed/unreadable policy fails closed. Atomic writes preserve a complete policy.
- `log.go` renders one event per line as `RFC 3339 time, event name, user="…" ip="…" detail="…"`, quoting and bounding client-supplied values so they cannot add lines or terminal escapes. `AppendLog` writes `security-logs/YYYY-MM-DD.log` by system-local day in a private directory owned by the caller, refuses symlinks and directories others can modify, removes daily files older than 30 days when a new day starts, and stops at 8 MiB per day with one `log.truncated` marker. The server appends the instance log; the files worker appends each account's log under that account's credentials. An optional `agent="…"` field carries the client's user agent. `ReadLog` parses the same format back over the last seven days, reading each capped day whole: the newest 100 events per requested name and detail (so wrong passwords cannot push out wrong 2FA codes), newest first, total counts per name, whether a day was truncated (totals are then a lower bound), and a version derived from the day files and the hour; a matching caller version returns only that version without reading. Never log passwords, codes or secrets.
- TOTP uses six digits, HMAC-SHA1, 30-second steps and a one-step clock tolerance. Persist the last accepted step and consume recovery-code hashes once. Never log secrets or codes.

# Work Guidance

Use standard-library cryptography and networking; QR encoding is the only additional dependency.

# Verification

`go test ./internal/security` checks RFC TOTP vectors, replay, recovery codes, IP parsing, proxy spoofing, policy persistence, and log quoting, daily grouping, retention, the size limit and unsafe log paths.

# Child DOX Index

No children.
