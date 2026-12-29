Parent DOX: [internal](../AGENTS.md).

# Purpose

Linux account lookup, isolated PAM authentication, and child-process identity.

# Ownership

Own the authentication helper and the sole process-credential constructor used by files, terminals, process controls and browser-requested updates.

# Local Contracts

Passwords travel only through transient stdin to a short-lived PAM helper. Perform both PAM authentication and account checks. Never change the shared server's identity. Child environments contain a fixed safe PATH and the account's HOME/USER/LOGNAME/SHELL, not server environment secrets. Keep `LANG=C.UTF-8` for authentication/file/process workers; the terminal package adds creation-specific message preferences only to shell launches. Include supplementary groups. PAM policy defaults to the host's login service.

`identity.Self` is `/proc/self/exe`. Authentication, file, process and update-worker launches use this running inode, never the mutable installation pathname, so binary updates cannot mix helper versions before restart.

# Work Guidance

Use libc/NSS and PAM instead of parsing password hashes. Reject non-login shells when admitting a session. Notification delivery resolves file-worker credentials even for existing accounts with login disabled. The shared gate permits four concurrent PAM calls and tracks up to 1,024 resolved peers. Within a fixed minute per peer admit the instance-configured number of password submissions (default 30) across all usernames without a separate username limit, including Security unlocks. Never lock a username across peers. The auth helper reports account-policy denial separately for private auditing; keep the public error generic.

# Verification

Run `TUXEE_SYSTEM_TEST=1 go test ./internal/identity -v` as root. It creates only marked `tuxee-poc-a`/`tuxee-poc-b` accounts, generates a password in memory, checks PAM success/failure, cross-user file denial and supplementary-group permissions. The first account joins the second account's test group. Tests refuse unrelated existing accounts.

# Child DOX Index

No children.
