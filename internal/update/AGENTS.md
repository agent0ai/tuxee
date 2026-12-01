Parent DOX: [internal](../AGENTS.md).

# Purpose

GitHub release discovery, safe executable replacement, container setup and shared update notices.

# Ownership

Own release validation, downloads, installation, embedded `update.sh` and the daily check. CLI owns
commands/restart guidance; server and browser expose checks and explicit installation through the credential-dropped `__update` worker.

`Command(executable)` is shared by the update API, restart permission guidance and CLI restart hints. Return `tuxee` only when PATH lookup resolves through symlinks to the target installation path; otherwise return the shell-quoted absolute path. Compare paths rather than the running inode so atomic replacement keeps the short command valid. This checks the calling process's PATH, not customized user shell or sudo settings.

# Local Contracts

- `worker.go` probes installation permissions and runs the same `Client.Latest`/`Client.Apply` path as the CLI under the signed-in UID/GID/supplementary groups. Launch through `identity.Self`; never elevate, accept browser-supplied paths/releases or change shared server credentials. Permission probes cover directory access, executable access, sticky-directory ownership, mount boundaries/immutable attributes where statx supports them, and existing lock access; the installer enforces permissions again. Probe kernel signal permission against the parent server and require it before a browser installation. The server immediately re-execs after successful installation; the standalone CLI keeps restart explicit. Read installed versions separately from the running version to recognize manual CLI replacement. Bound worker execution to three minutes; graceful cancellation removes staging files and preserves atomic replacement.

Shared update status carries structured i18n `text` alongside diagnostic `error`; keep cached status language-independent and clear both on success. Release-check messages are translatable; standalone CLI install/update output remains outside UI localization.

- Stable releases use `vMAJOR.MINOR.PATCH`; compare semantic versions.
- Fetch only the official repository over HTTPS, with bounded responses/timeouts.
  Resolve a release once and verify its SHA-256 before executing staged code.
- Lock the destination directory, stage beside the target, verify the version,
  sync and rename atomically. Failures before rename preserve the executable.
  Never restart services or silently downgrade; executable replacement preserves configuration and user state.
- Run the separately tracked, embedded `update.sh` on stable-version server startup in Tuxee containers only, after locking state and binding listeners, before accepting requests. Native installs, CLI helpers, checks and development builds do not run it. Keep this release focused on the supplied Debian container; do not add a general migration framework.
- `/usr/local/lib/tuxee/update-version` records successful setup outside persisted volumes. Bake the image version there so new containers skip setup, including with reused data volumes. Run only for a newer binary or a legacy image without the marker; replace the marker only after success. Bound execution to five minutes and cancel its process group on shutdown. Failures log and allow serving, remaining eligible on the next start.
- The script is idempotent: check the private audio wrappers and remap-source module, install only missing prerequisites after a successful `apt-get update`, then fetch the target tag's `tuxee-audio-linux-{amd64,arm64}.tar.gz`. Require one matching SHA-256 entry in `checksums.txt`, verify before extraction, and probe the staged runtime before installing. Replace library inodes instead of overwriting files mapped by retained audio processes. Keep private audio libraries separate from Debian libraries; no compilers or full audio packages in the container.
- `ensure_bash_keys` appends the Bash Shift+Enter newline binding to `/etc/bash.bashrc` once, preserving existing contents and user startup files. Keep it identical to the fresh-image Dockerfile binding; satisfied audio setup must still reach this step.
- `ensure_terminal_prompt` first removes the obsolete Tuxee-owned `/etc/profile.d/zz-tuxee-root.sh` and `/etc/profile.d/tuxee.sh`, even if a later audio download fails. Preserve all user startup files and other profiles. `internal/terminal` owns the embedded, per-terminal prompt scripts; setup must not install prompts.
- Default installation is `/usr/local/lib/tuxee/tuxee`, exposed through a symlink
  in `/usr/local/bin`. Named managed services retain their own installation.
  Bootstrap replaces recognized Tuxee binaries at either default path, including
  pre-updater builds, without invoking the old executable's installation commands.
- Check on startup. With automatic updates disabled, check at 00:01 server-local. Otherwise check and install at the configured hour (00–23) in the configured IANA timezone or `Local`. Skip nonexistent DST hours and run once for repeated hours. Recalculate on save; startup and manual checks never trigger installation. Install only after a successful scheduled check; an already-installed release or install error never requests a scheduled restart.
- Keep the instance policy in a private, atomically replaced `auto-update.json` in the state directory. Absent policy defaults to 04:00 local, on when the image entrypoint exists and off elsewhere. Ignore the policy on development builds; an invalid saved policy disables unattended installation. The unattended installer runs as the service through the same `Client.Apply` as the CLI; it needs only the access that replacement itself requires. Do not add ownership or permission preconditions that are not real installation failures.
- Coalesce checks
  and allow one attempt per clock minute across all sessions, including failures;
  the limit resets at the next minute boundary. Preserve the last successful
  release on failure and timestamp completed attempts. GitHub failures must not
  interrupt Tuxee.

After a successful scheduled check for a newer release in a versioned build, `Checker.Run` calls the install callback when automatic updates are enabled and the availability-notice callback otherwise; never both. Startup and manual checks only refresh cached availability. The CLI delivers notices through the same broadcast as `tuxee notify --users-all`: availability when disabled; after an attempted unattended installation, an installed notice (before the restart) or a failure notice with the installer's diagnostic. Each carries the notification `replacement` value owned by [files](../files/AGENTS.md), so newer notices replace older ones. Skipped attempts (installation already running, shutdown, release already installed) post nothing. Delivery failures are logged and never block installation or restart.

# Work Guidance

Use the standard library and the existing x/mod semantic-version package.
Maintain one cumulative `update.sh`, with its maintenance rules at the top and
one idempotent `ensure_*` function per requirement, called directly from `main`.
Retain checks needed for skipped releases; inspect current state and required
component versions instead of replaying release history. Ready checks stay local
and cheap, avoiding package queries, apt, network and temporary files. Return from
satisfied checks without skipping later steps; isolate variables, working
directories and cleanup traps in subshell functions. Preserve error propagation.

# Verification

`go test ./internal/update` covers release validation, failure preservation,
checksums, replacement, scheduling, clock-minute boundaries and check concurrency
without public requests. `internal/server` covers scheduled install reporting, success with a foreign-owned installation directory and restart. Server worker fixtures cover root installation, restart denial for writable non-root/supplementary-group installations, permission loss, sticky directories, lock permissions/symlinks/contention, checksum failure, no-op and cancellation without public downloads. Setup tests cover fresh-image skips, legacy upgrades, completion markers, failure retries and child-process cancellation. `tests/setup.py` exercises the real script in disposable chroots; with `TUXEE_SETUP_TEST_BINARY` pointing to a 0.2.1 build it also checks the embedded script through real server startup. No host installation or public downloads.
With bin/tuxee built, also verify native bootstrap/reinstallation in temporary paths.
Verify that writable command directories are rejected before installation and
that securing their permissions allows installation and reinstallation.
Cover replacement of regular Tuxee binaries at both legacy default locations
and the resulting PATH symlink to the new executable.

# Child DOX Index

No children.
