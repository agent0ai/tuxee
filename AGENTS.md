Framework source: [agent0ai/dox](https://github.com/agent0ai/dox/blob/765ae4ac02cc884eefcd41a3d0f71941721adb89/AGENTS.md).

# DOX framework

- DOX is highly performant AGENTS.md hierarchy installed here
- Agent must follow DOX instructions across any edits

## Core Contract

- AGENTS.md files are binding work contracts for their subtrees
- Work products, source materials, instructions, records, assets, and durable docs must stay understandable from the nearest applicable AGENTS.md plus every parent AGENTS.md above it

## Read Before Editing

1. Read the root AGENTS.md
2. Identify every file or folder you expect to touch
3. Walk from the repository root to each target path
4. Read every AGENTS.md found along each route
5. If a parent AGENTS.md lists a child AGENTS.md whose scope contains the path, read that child and continue from there
6. Use the nearest AGENTS.md as the local contract and parent docs for repo-wide rules
7. If docs conflict, the closer doc controls local work details, but no child doc may weaken DOX

Do not rely on memory. Re-read the applicable DOX chain in the current session before editing.

## Update After Editing

Every meaningful change requires a DOX pass before the task is done.

Update the closest owning AGENTS.md when a change affects:

- purpose, scope, ownership, or responsibilities
- durable structure, contracts, workflows, or operating rules
- required inputs, outputs, permissions, constraints, side effects, or artifacts
- user preferences about behavior, communication, process, organization, or quality
- AGENTS.md creation, deletion, move, rename, or index contents

Update parent docs when parent-level structure, ownership, workflow, or child index changes. Update child docs when parent changes alter local rules. Remove stale or contradictory text immediately. Small edits that do not change behavior or contracts may leave docs unchanged, but the DOX pass still must happen.

## Hierarchy

- Root AGENTS.md is the DOX rail: project-wide instructions, global preferences, durable workflow rules, and the top-level Child DOX Index
- Child AGENTS.md files own domain-specific instructions and their own Child DOX Index
- Each parent explains what its direct children cover and what stays owned by the parent
- The closer a doc is to the work, the more specific and practical it must be

## Child Doc Shape

- Create a child AGENTS.md when a folder becomes a durable boundary with its own purpose, rules, responsibilities, workflow, materials, or quality standards
- Work Guidance must reflect the current standards of the project or user instructions; if there are no specific standards or instructions yet, leave it empty
- Verification must reflect an existing check; if no verification framework exists yet, leave it empty and update it when one exists

Default section order:
- Purpose
- Ownership
- Local Contracts
- Work Guidance
- Verification
- Child DOX Index

## Style

- Keep docs concise, current, and operational
- Document stable contracts, not diary entries
- Put broad rules in parent docs and concrete details in child docs
- Prefer direct bullets with explicit names
- Do not duplicate rules across many files unless each scope needs a local version
- Delete stale notes instead of explaining history
- Trim obvious statements, repeated rules, misplaced detail, and warnings for risks that no longer exist
- Give exceptions a concrete requirement or compatibility rationale; do not turn incidental implementation choices into permanent rules.

## Closeout

1. Re-check changed paths against the DOX chain
2. Update nearest owning docs and any affected parents or children
3. Refresh every affected Child DOX Index
4. Remove stale or contradictory text
5. Run existing verification when relevant
6. Report any docs intentionally left unchanged and why

## User Preferences

- All translatable Tuxee-owned browser text and backend notices use the unified JSON catalogs in `internal/i18n/locales/`, with the built-in languages listed in the i18n contract. Follow [the i18n contract](internal/i18n/AGENTS.md); keep all built-in languages complete and run `npm run check:i18n` after every UI/text/backend-notice change. Text keys must name their domain and meaning; named variables carry changing limits and values from the code that enforces them.
- Choose language only on login, defaulting to English. Remember it in the browser-managed, instance-prefixed language cookie and freeze the language/catalog for the authenticated session. No Settings/terminal UI language control. New terminals inherit the login language through `LANGUAGE` and an available UTF-8 `LC_MESSAGES`; preserve `LANG=C.UTF-8` and numeric/date formats. Retained terminals keep their creation environment; do not install locale packages or modify host configuration. Use built-ins plus system overrides in `/etc/tuxee/i18n`; no per-user overrides.
- Frontend behavior and element lookup use references, IDs, classes or stable data attributes, never translated titles or labels. Translate in context, with count-neutral wording where grammar requires it (for example Czech `Soubory: {count}`); ordinary English singular/plural is fine. Keep translations near the English rendered length where natural, especially short controls; shorter is fine. Use compact desktop/space names for workspace tabs and review the i18n checker's advisory expansion report as described in the shared i18n contract.

When the user requests a durable behavior change, record it here or in the relevant child AGENTS.md

- Security lives in the Tuxee menu with User and Global tabs. Reopening it within five minutes of closing skips the password prompt; an open Security modal returns to the password prompt after 15 minutes. User security owns authenticator-app 2FA and one-use recovery codes in the account's private Tuxee configuration; ordinary settings reset preserves authentication. Global security is visible and writable only after the existing credential-dropped Linux signal-permission check against Tuxee. Use an instance-wide IP/CIDR allowlist (empty permits all), explicit trusted proxies and CLI recovery for both network lockouts and a selected user's 2FA. When the browser reaches Tuxee through what looks like a public domain or IP and the account has no 2FA, show a warning icon on the Tuxee menu Security item and a dismissible banner in the User tab; dismissal is saved per user and cancels the warning. Keep this inside the Go binary without host PAM changes or additional runtime services. [The security primitives](internal/security/AGENTS.md), [server admission](internal/server/AGENTS.md) and [user storage](internal/files/AGENTS.md) own the details.

- Record security events in daily text logs, kept for 30 days and capped per day: an instance log in the state directory's `security-logs/` and each account's own log in `$XDG_STATE_HOME/tuxee/security-logs/`. Failed attempts go to both when the named account exists and already uses Tuxee; anonymous requests never create files in other accounts. Security's Global and User tabs each have a button opening their log folder in a file browser. The User tab also has an `Active logins: N` button opening a modal with the account's active logins (sign-in time, client IP, browser, Log out for other logins), its sign-ins no longer active and failed attempts of the last seven days read from the account's log, and a warning when there are failed attempts; the count and lists refresh live while visible. Security tabs use titled sections separated by lines, and the Global network filter edits in its own dialog opened from a button showing whether the filter is enabled. Headings (`h3`) must read as more prominent than body text; no external lookups, so no location. Failed logins and failed 2FA codes each keep one cumulative inbox notice per account (count and last attempt time, rendered from a catalog message in the session language); dismissing it deletes it and restarts the count. Notifications may carry a catalog message with variables instead of text, and can be fetched by their replacement value. Notification Markdown keeps its formatting, but scripts, styles, forms, frames and other active HTML never reach the page. File names pasted or dragged into terminals are quoted so control characters cannot act as input, and uploaded names replace control characters. [Server admission](internal/server/AGENTS.md), [the security primitives](internal/security/AGENTS.md) and [user storage](internal/files/AGENTS.md) own the details.

- Keep anonymous login responses stable across releases from this change onward: no system hostname, executable version, application bundle, full catalogs, dependency metadata or application CSP hashes before authentication. Freeze the small login page, public branding and API response contract; enforce its checked-in response baseline. Preserve authenticated titles, color markers, About/system information and terminal behavior. See [the login contract](web/login/AGENTS.md) and [server admission](internal/server/AGENTS.md). This reduces release fingerprinting, not HTTP/TLS or behavioral identification.

- Terminal-survival experiments use a separate worktree and disposable Docker containers. Minimize native helper disk size and private/PSS memory without removing lifecycle or permission checks. Prefer only process/PTY ownership and a Unix socket inside each existing terminal metadata directory, discovered without a separate catalog; keep I/O, buffering and resizing in Tuxee when feasible. Measure crash recovery, backpressure and responsiveness before changing the production lifecycle contract. [The keeper experiment](experiments/terminal-keeper/AGENTS.md) owns the prototype and its measured limitations.
- The persistent terminal runtime must preserve terminals and GUI/audio applications across Tuxee crashes, updates and runtime restarts, while retaining existing rendering, keyboard/mouse and latency behavior. Keep the native helper generic and its protocol compatible with workers from older Tuxee versions; prefer evolving Go code over replacing running helpers. Explicit terminal/workspace closure and natural shell exit hangs up the terminal like a dropped SSH session: the shell's process group and the foreground job receive SIGHUP (Bash forwards it to its jobs) and, after a one-second grace period, SIGKILL unless they ignore SIGHUP; display runtimes always end; processes detached with `nohup`, `setsid`, `disown`, tmux/screen, `(cmd &)` or daemon forks keep running under init. Guardians started by older Tuxee versions keep terminating every descendant. A Linux/container restart still ends processes. [The keeper contract](internal/keeper/AGENTS.md) owns the persistent-runtime boundary.

- Work on `main`; do not create or push other branches unless the user requests one.
- Root `LICENSE` uses Agent Zero's MIT license with Tuxee's repository URL (`https://github.com/agent0ai/tuxee`); preserve separate third-party licenses and reuse notices.
- Tuxee is developed in-house. `CONTRIBUTING.md` politely asks others not to open pull requests; critical security fixes are the only accepted external contributions.
- Keep supplied originals (artwork, screenshots and other source media) in `assets/`, which the frontend build, Docker context and Go embed never read. The runtime binary and image contain only optimized derivatives that code actually references, sized for about twice their largest rendered CSS size; never copy originals, unused files or documentation media into `web/dist`, embedded files or the final Docker stage. [assets/AGENTS.md](assets/AGENTS.md) owns the export rules.
- The frontend ships all dependencies locally. Production embeds application JavaScript and CSS in one index file, with separate source modules/styles for editing. Serve images and larger binary resources as separate local assets fetched only when needed; keep small interface SVGs inline and the required download worker separate. Microphone capture uses one local content-hashed AudioWorklet asset because the browser loads it in a separate audio thread; keep the application CSP intact. Use content-hashed asset URLs for cache busting across versions and keep the personalized index private/no-store and revalidate other unversioned resources.
- The panel has a visuals button (monitor icon) instead of a theme switcher. Its popover holds only two labeled switches: Sunlight mode (the light theme, presented as a utility rather than an aesthetic choice) and Fast mode, which turns off animations, blur, shadows and see-through moving surfaces for slow hardware and streamed screens. [web/AGENTS.md](web/AGENTS.md) owns the details.
- Call the menu opened by the Tuxee logo the Tuxee menu (`app.tuxeeMenu`) in UI text, docs and tests, never the Start menu.
- Compact mode depends only on the viewport. Use click-position/anchored context menus, local component notifications, and three-dot tab overflow. File browsers have no embedded command terminal.
- Keep the UI free of promotional/descriptive microcopy except the About tagline, the Default directory field subtitle, the empty command-shortcuts subtitle, the empty Archived desktops message and the How to guide. Panel edits preserve neighboring views; workspaces slide as full layouts. Closing a terminal panel terminates its process; workspace closure confirms and terminates every terminal in that workspace in the background. Archiving a desktop (directly above Close in its menu) confirms, terminates its terminals and GUI apps the same way and keeps its layout and settings for restoration from Archived desktops, directly below Retained terminals in the Tuxee menu.
- Use the exact tagline `Tuxee - the most convenient Linux for servers and agents.` in the README title, CLI help banner and English About subtitle below the logo; other UI languages translate the About tagline. Capitalize Linux in prose and translations, including inflected names; preserve required lowercase platform identifiers, filenames and paths.
- Keep the root README ordered as the centered video preview, project title, short container/standalone introduction, Highlights, Quick start, Resources links, then Agent Zero credits/community links. Quick start recommends zero-configuration Docker first, with port mapping matching the image and `ROOT_PASSWORD` directly in the first command, followed by only a brief `ROOT_PASSWORD_FILE` alternative; keep login/password details in the guide, then show native installation and the manual-install link. Highlights uses an alternating image/text HTML table with descriptive titles and thumbnails linking to full images with `target="_blank"`, starting with the lightweight metrics infographic, then login. Use WebP for screenshots, infographics and their thumbnails. Keep their optimized images and thumbnails in `.github/resources/screenshots/` and supplied originals in `assets/readme/`. Keep original logo artwork and How to screenshot originals in `assets/`, detailed documentation in `docs/` and Docker support files in `docker/`. Keep build outputs, dependencies, local state and editor/OS clutter out of Git.

- The README hero uses the supplied video artwork in `.github/resources/tuxee-video-preview.webp`, with subtly rounded transparent corners, linked to `https://youtu.be/RdexB39ISjg` at a wide responsive size. Use the exact project tagline for alt/title text and include `target="_blank"` and `rel="noopener noreferrer"` in the source; GitHub sanitization removes the target attribute.
- Stable version tags publish Linux amd64/arm64 binaries and matching Docker Hub images, with version-named GitHub releases and commit-based notes. Use a checksum-verified installer. CLI `tuxee update` leaves restart explicit; the About Update action installs and immediately restarts Tuxee after success. About checks versions and offers Update only to Linux users with installation and runtime-restart permissions, using the same verified installer as the CLI without elevation. Keep an icon-only check beside Update, inline manual-command guidance for permitted users and administrator guidance otherwise, with availability warnings on About. A scheduled check finding a newer release posts a dismissible availability notice only when automatic updates are off; when on, it installs and then notifies all users of the completed update or the failure reason. Update notices use the generic notification `replacement` field so availability and update results each keep one notice. The browser checks unsaved edits and saves settings before Update, then uses the disconnected loader and reloads to login after automatic re-exec; terminals keep running. Startup and Check now only check. Authorized users configure instance-wide automatic updates in one compact About line. Default to 04:00 system-local, enabled in official Tuxee containers (including pinned images) and disabled in manual installations. Omit this feature in 0.0.0 builds. With automatic updates off, keep the 00:01 local daily check. At the selected hour, install a newer stable release and restart Tuxee even with active users. Keep availability warnings and manual errors; automated failures stay out of About and go to the notification inbox. Unattended installation fails only on real installation errors, never on ownership or permission preconditions of the installation path.
- Rebuild the latest published stable release's Docker images daily for Debian updates. Refresh only its existing `latest`, `vMAJOR.MINOR.PATCH` and `MAJOR.MINOR.PATCH` tags after both architectures pass checks. Keep the application version and published GitHub assets intact; pinned dependency updates remain manual. Create no extra image tags or releases, and never restart deployed containers automatically.
- Go and Docker builds default to version `0.0.0` when no version is injected; release builds use their Git tag.
- The install script also upgrades existing default installations, including releases without `tuxee update`. Use the downloaded binary's installer, preserve configuration/state, and leave restarts explicit.
- `tuxee upgrade` is an alias for `tuxee update`, using the same handler and options. Before applying an update, print `In progress...` immediately after the `Installation:` line; omit it for `--check`.
- `tuxee status` shows the selected running instance’s health, version, PID, runtime uptime, actual HTTP/HTTPS listeners, distinct signed-in Linux users and live terminals. Reuse restart discovery and `--name`/`--state` selection; never infer live ports from saved configuration. Probe every enabled listener locally with a four-second timeout: all pass = Healthy, some = Degraded, none = Unresponsive. Keep public health responses unchanged. Activity counts use a root-only local socket; unavailable counts are never zero. Include detached terminals, exclude post-mortem archives, and describe login counts as signed-in users rather than connected browsers.
- `tuxee restart` noninteractively requests the same runtime cleanup/re-exec as the UI, under the caller's Linux signal permissions. All systemd lifecycle commands live under `tuxee service start|stop|restart|status|logs`. Identify running installations with root-owned, atomic records in `/run/tuxee`, published only while restart is available; validate boot and process-start identity and signal through a pinned proc descriptor. Match the executable installation path across binary replacement; `--name` selects a managed installation and `--state` disambiguates multiple matching instances. Never guess or signal an older server without a record. Remove records before cleanup and ignore late restart signals across re-exec.
- Update notices and CLI restart hints use `tuxee` only when PATH lookup and symlink resolution match the target installation path; otherwise shell-quote the full executable path. CLI update results have a blank line, green success or red failure, another blank line, the restart/session disclaimer, then `Restart using:` with the command in yellow. Failures remain nonzero; CLI updates never trigger restart. Omit ANSI colors outside a terminal, with `NO_COLOR`, or with `TERM=dumb`.
- Authorize runtime administration, including CLI notification publication, using the caller’s Linux permission to signal the selected Tuxee process. Reuse restart’s validated runtime discovery and pinned signal-zero probe in CLI commands. Browser checks run under the signed-in account’s credentials. Do not substitute a UID-0 check or infer authorization from a command usually being run as root. Report the failed operation and OS error. Preserve independent installation, credential-switching and filesystem permissions.
- Every signed-in account has Restart Tuxee immediately before Log out. Authorize through a credential-dropped Linux signal-permission check against the running Tuxee process; show failures without disrupting the runtime. Do not hardcode root-only access or elevate through sudo. Confirm that it ends login sessions while terminals, GUI apps, Linux and unrelated services remain running; explain Linux `reboot` versus container restart/PID 1 according to deployment. Preserve unsaved-edit checks and settings. Reuse the disconnected loader, reloading the full page to fetch the current frontend and show login after readiness confirms the old session ended. The CLI drains HTTP and checkpoints/detaches terminal controllers, then executes the currently installed binary with the original arguments/environment and the same PID (pinning an initially ephemeral bind port); standalone, systemd and Docker need no separate restart mechanism, and Docker init hooks do not rerun. A shutdown signal during cleanup cancels the pending restart.
- Container upgrades run a separately tracked, embedded `internal/update/update.sh` on the next server start, with a completion marker outside data volumes. New images bake their version into that marker and skip setup. Record success only after completion; failures retry on the next start. Setup ensures the minimal audio runtime and Bash key binding, and removes the obsolete global Tuxee prompt profiles in existing Docker containers, without automatic restarts or native-host changes.
- Resource monitor process discovery and signalling run under the signed-in Linux user's credentials and verify stable process identity before signalling to prevent PID-reuse mistakes. Load processes only on request, with Refresh and server-side RAM/CPU sorting; RAM is the default. No background process polling; refresh once 500 ms after a kill attempt.
- Display a tree with `CPU (own)` and `RAM (own)`: the main value includes descendants; parentheses show only that process. Use inexpensive CPU counters and proportional anonymous/shared memory (PSS) for process RAM, prefixing aggregate RAM with `~`. Keep file-backed PSS separate in tooltips; fall back to explicitly marked anonymous/shared RSS estimates when proportional counters are unavailable, propagating estimates through totals. Keep the widget's existing non-reclaimable calculation; process totals need not equal it. Return at most 1,000 rows, with total-process footer information. Under a parent with more than 100 live children, show the top 99 and group the rest into one record. Zombies use count-only summary rows with no expansion or kill action.
- Process selection cascades to descendants, including grouped PIDs; deselecting a child deselects its ancestors recursively. Use an unchecked-by-default `Allow killing core` checkbox beside Refresh to opt into selecting/signalling PID 1, Tuxee and its ancestors while retaining Linux permissions and stable process identity checks. Reset the opt-in when the process view closes. Use one toolbar Kill button with an icon and a popup offering SIGTERM or Force kill, with deduplicated target/child counts and snapshot CPU/RAM totals. There is no children switch or per-row kill button. Do not promise reclaimed resources. Keep controls/copy minimal and use ordinary bounded rendering, including on phones and in container hierarchies.

- Authenticated `/reset` is the per-user recovery page for broken Tuxee configuration. It must stay independent of the application bundle, WebSockets and saved settings, confirm what happens, then back up `~/.config/tuxee` and the Tuxee state folder into `~/tuxee-backups/<timestamp>/`, terminate the account's terminals and GUI apps, restore defaults, show progress and reload. Never touch user files or uploads. Settings ends with a Reset section whose Factory reset button (subtitle `Reset Tuxee settings and state to factory state for this user.`) opens that page. Document it in [the guide](docs/guide.md#recovery-reset) and at the end of How to Tips so people and AI agents can find and restore backups.
- Terminal names are manual session labels. New unnamed terminals use localized `Terminal 1`, `Terminal 2`, etc., taking the first unused number among that Linux user’s live and unclosed retained terminals across desktops; existing/explicit names and reset names stay intact. Shell/application titles never rename sessions. Put the Rename terminal pencil in the terminal footer immediately before Browse shell folder and Reconnect, with no header pencil. Retain the Rename menu action and Reset-to-Terminal dialog.
- Only file browsers and terminals are components. Terminals lazily start their own X display when an application connects; the terminal icon/name is the first header button, followed only while GUI windows exist by a pipe and window buttons. Show the selected item’s name, collapse other items to icons and put excess windows in the existing three-dot overflow menu. When the optional audio runtime is available, audio is on by default. Use one browser-local audio volume control beside the visuals button, with a compact vertical slider and mute/unmute; GUI window menus contain only window actions. The active GUI window has a chevron menu with Close; right-click opens the same menu and preserves application save/cancel prompts. Release empty display runtimes, return to the plain terminal header and restart lazily on the next GUI command. Preserve the shell and GUI across navigation/logout, and terminate both on explicit terminal closure. Remove the separate GUI launcher/component/API. Use Debian Trixie slim, minimal TigerVNC/Matchbox and locally bundled noVNC; keep Dockerfile builds usable and verify memory, real inputs and screenshots.
- Share one private PulseAudio runtime per Linux user across every terminal and GUI app, independent of X11 lifetime. Start it on the first audio connection. Use one shared capture per user and one mixed stream per browser, including retained terminals outside mounted workspaces. Omit only digital silence while preserving timing and first/quiet samples. UI mute/zero volume disconnects that browser; the last listener stops capture. Keep other users isolated and end the runtime after the last terminal ends. Minimize audio's Docker footprint through measured runtime builds; verify real playback and lifecycle before accepting a smaller dependency set.

## Tuxee purpose and requested scope

- Build a Linux management helper delivered as a Go binary serving HTTP/HTTPS and an embedded web UI with a file manager, terminals, and user configuration.
- The user has authorized local builds, dedicated Linux test users, browser testing, and isolated service lifecycle checks.
- Preserve the upstream reuse and provenance recorded in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for automatic certificates, retained terminals and frontend dependencies.
- Authenticate with real Linux usernames/passwords. Terminals and file operations must run with that user's UID, GID, and supplementary groups so Linux enforces permissions.
- Each server has a persistent random 128-bit ID in its state directory's `instance-id`, generated atomically under the CLI's state lock before serving. Reuse it across restarts/upgrades and reject unreadable or malformed existing IDs. Session cookie names include this ID so separate instances on one browser hostname can stay logged in independently; hostname and port are not instance identities. Keep the ID when restoring an installation; remove it from a stopped clone intended to become a separate instance. Login sessions themselves remain in memory.
- Keep named terminal tabs and their running processes across navigation, disconnect, and web logout. Never expire terminals because of inactivity or detachment; logout revokes browser access independently. Warn on the Retained terminals entry in the Tuxee menu about running sessions absent from every workspace, with explicit reattach/terminate actions.
- Optimize phones and small screens, including terminal input and file management. Provide smooth interactions, drag-and-drop uploads, downloads, transfer progress, and light/dark themes.
- Native mode manages the host. Docker mode manages its container environment; no implicit privileged host access.
- Docker initializes root from runtime `ROOT_PASSWORD` or `ROOT_PASSWORD_FILE` on each new container's first start. If neither supplies a password, generate a secure random password and print it once in a yellow startup warning separated by blank lines, asking the user to change it after login. Do not create a tuxee account. Restarts preserve password changes; recreation initializes the new account database again. This applies only to the image, never the host root account. Persist the container root home.
- Ctrl+C remains terminal input; Ctrl+Shift+C copies terminal selection on non-Macs, with native Command+C on Macs. GUI clipboard bridging must forward repeated shortcuts even while copying and silently abandon gestures that produce no clipboard change, including interrupts in nested terminals.
- Settings has a per-user Shell command text field (default `bash`) and a default-on Use Tuxee shell prompt switch. Apply both only to new terminals, for native and container users. Bundle Bash, Zsh and Fish prompt scripts in `internal/terminal`; never modify user startup files or install global prompt profiles. Disabled prompts use ordinary shell startup. Keep the adaptive bold path/environment/branch prompt: one line below 25 visible characters, otherwise a leading blank line and `❯` on the second line; no runtimes, tags or commit counts. Shell support must use small text scripts and native hooks, with no extra libraries or automatically installed shells. Upgrades retire the old Tuxee-owned system profiles.
- Container Bash maps Shift+Enter to an inserted newline through `/etc/bash.bashrc`, in fresh images and upgrade setup. Keep ordinary Enter and application key input unchanged; preserve user startup files and native-host configuration.
- Docker launches `/init/*.sh` independently in parallel on every container start through a separate background runner alongside Tuxee, with automatic restart disabled. No execution order is guaranteed. Scripts may run indefinitely; a blocked or failed script must not stop Tuxee or sibling scripts. Run each through Bash as container root in its own process group, log failures, wait for active scripts, and terminate their groups on shutdown. Scripts may implement restart loops. Ship `/init/README.md` and persist `/init` in Compose. Native installations never run these hooks.
- Keep Docker lightweight: a Bash loop restarts Tuxee one second after any exit, without rerunning init hooks; stop restarting on shutdown. Tini runs as PID 1 for signal forwarding and orphan reaping. The final Debian 13 Trixie slim stage contains runtime dependencies and a stripped executable only; keep Node/npm, compiler/frontend dependencies in build stages and remove installation caches in the same layer. Retain the Bookworm Go builder so the shared CGO/PAM executable and exported native binaries preserve the Debian 12 compatibility baseline.
- Container deployment must work with built-in defaults, directly or behind a TLS-terminating proxy forwarding to HTTP 80. Require no per-domain origin, proxy-mode flags, ACME changes or host-mounted config. Default Compose keeps only data volumes; custom JSON and listener settings are advanced options. Preserve cross-site request protection and Secure cookies for public HTTPS.
- Minimize image size while retaining the current runtime packages and normal Debian package management. Remove install logs and generated package-database backups in the installation layer; preserve active package metadata, licenses and runtime data. Upgrade Debian packages in that same step and flatten the runtime OS into one `FROM scratch` layer so files replaced by updates never ship twice.
- New container images enable Debian `main`, `contrib` and `non-free` repositories before package installation and include `7zip` with `7zip-rar` for RAR extraction. Preserve the other bundled packages; do not automatically migrate repository configuration in existing containers.
- Exclude tests, GitHub resources/automation, AGENTS.md files, documentation and original artwork from the Docker build context; retain all build inputs, runtime assets and third-party notices.
- Do not bundle or automatically install `sudo`, aliases or compatibility wrappers. Container root runs commands directly; users may install real sudo themselves.
- Independent listeners use `TUXEE_HTTP_PORT` (80) and `TUXEE_HTTPS_PORT` (443); zero disables that protocol. Flags override environment, which overrides JSON and defaults. Both zero refuses startup before state/TLS work. Each enabled listener serves the application directly; only plaintext HTTP sent to the HTTPS port redirects to HTTPS on that same host and port. Plain HTTP is for trusted networks/protected proxies. Preserve legacy single-listener `--bind`/`--http` but reject mixing with independent settings. The CLI owns parsing, all-or-nothing listener startup and the image healthcheck. See docs/guide.md for mapping, precedence and zero-configuration proxy deployment.
- `tuxee ports [--http-port N] [--https-port N]` shows or atomically updates the existing `/etc/tuxee/config.json`; `--config` selects another installation. Preserve other settings, ownership and permissions. Edit saved JSON independently of shell environment overrides, validate through the shared CLI configuration contract, reject disabling both listeners, and leave restart explicit. Show saved settings without claiming they reflect a running process; startup flags/environment still take precedence. Do not silently migrate legacy interface-specific listeners.
- Certificate automation discovers public domains from TLS SNI without requiring configured hosts, independent of the local listening port. Optional hosts enable startup issuance and select the no-SNI identity. Private IPs and localhost use local certificates; local CA certificates require client trust installation.
- Terminal access is through the web UI only. Use local PTYs; do not expose or retain an SSH attachment service or Docker SSH port.

## Storage locations

Choose a location by who owns the information and what it represents.

| Location | Purpose | Examples |
| --- | --- | --- |
| `~/.config/tuxee/` | Choices saved for one Linux account | Settings, workspace layouts, favorites |
| `$XDG_STATE_HOME/tuxee/` (default `~/.local/state/tuxee/`) | Per-account records that survive logout or restart | Notification inbox and dismissal markers, terminal history, editor recovery, the account's security logs |
| `/etc/tuxee/` | Administrator-supplied installation configuration | Listener configuration and translation overrides |
| Instance state directory (default `/var/lib/tuxee/`) | Persistent records owned by one server instance | Instance ID, TLS material and the instance security logs |
| `/run/tuxee/` | System runtime discovery and control for live instances | Restart discovery records and status sockets |

When a feature has both preferences and generated records, store each according to its purpose. Broadcast eligibility checks for the account’s Tuxee config folder, while delivery writes to the account’s state directory. Follow [the filesystem contract](internal/files/AGENTS.md) for worker credentials and path resolution.

## Root-cause changes

- Treat the component where an error surfaces as evidence, not automatically as the fix scope. Establish ownership from the contract and full data flow before changing code.
- Trace failures across their full ownership boundary before editing a caller. When several callers can encounter the same defect, fix the shared contract or implementation at its owning layer.
- Do not add caller-specific coercions, retries, fallbacks, compatibility shims, or duplicated logic merely to hide a defect in a shared subsystem.
- Change a caller only when it violates an already-correct shared contract. Add a regression test at the root cause and verify the affected end-to-end path.
- If the shared layer cannot solve a case without ambiguity or disproportionate complexity, explain that limitation before introducing an explicit special case.

## GitHub authentication

- Follow inherited workspace instructions for GitHub credential discovery and precedence. Check applicable repository and enclosing workspace `.env` files before reporting that credentials are unavailable; import only `GITHUB_TOKEN` for the authorized operation.
- Treat `.env` files and token values as secrets. Never display, print, log, quote, diff, commit, or otherwise expose their contents or values in tool output.
- Never put `GITHUB_TOKEN` in a remote URL, a command-line argument, or persistent Git configuration. Keep it scoped to the authenticated operation and use a non-persistent credential mechanism.
- Do not modify the `.env` file while loading the token.

## Work guidance

- Prefer the smallest complete solution, existing patterns, and standard libraries. Avoid speculative abstractions and dependencies.
- Report findings and tradeoffs concisely; distinguish code inspection from checks actually run.

## Verification

- Go 1.26.10 or newer and PAM development headers are required. Use the workspace toolchain at `.tools/go/bin/go` for local checks. Use a process-local `umask 022` for builds and cross-user test fixtures so generated executables and shared fixtures are readable/executable by credential-dropped workers; do not change host configuration.
- Build the embedded frontend and terminal engine with `npm run build`, then the native guardian with `make -C internal/keeper/native` (musl-tools required); build the executable with `.tools/go/bin/go build -o bin/tuxee ./cmd/tuxee`.
- `web/dist/`, `internal/terminal/engine.js` and `internal/keeper/keeper.bin` are generated and ignored by Git. Run the frontend and guardian builds before Go builds or tests on a fresh checkout; keep vendored frontend source and dependency licenses in Git.
- Run `TUXEE_SYSTEM_TEST=1 GOMAXPROCS=2 .tools/go/bin/go test -p 2 ./internal/... ./cmd/... ./tests` for backend/system checks. Use `npm run test:gui`, `npm run test:gui-clipboard`, `npm run test:layout`, `npm run test:dividers`, `npm run test:browser`, `npm run test:clipboard`, `npm run test:uploads`, `npm run test:tabs`, `npm run test:mobile`, `npm run test:mobile-files`, `npm run test:features`, `npm run test:monitoring` and `npm run test:processes` for frontend checks; run browser suites sequentially.
- Run `npm run test:audio` with the optional audio wrappers on PATH for real GUI-to-browser sound; see docs/audio.md for setup and the insecure HTTP variant.
- Run `npm run test:docker-init` for parallel Docker startup scripts and failure isolation. With Tini on PATH, also verify continuous hooks alongside the framework, clean/crash restarts and shutdown through the production entrypoint without a Docker engine.


Distribution verification: run `npm run test:installer`, `npm run test:updates`, `go test ./internal/update`, `python3 tests/setup.py` as root (see tests/AGENTS.md for the versioned server fixture), and `python3 .github/release-notes.py --self-test`. The update browser suite starts an isolated server and restores user settings. Use actionlint for `.github/workflows/release.yml`; actual Docker/registry publication requires CI.

Report verification against the tested commit and environment, including skips. Use the actual Actions run for release/publication evidence. Local fixtures do not establish live systemd behavior, public Internet ACME validation, physical-device behavior or production readiness. Workspace-specific facilities belong in inherited workspace instructions.

## Runtime contracts

- Prefer public TLS-ALPN-01 through public port 443 on any local listener, with persistent local-CA fallback when no valid public certificate exists. Keep retrying public renewal; do not default HSTS on.
- Native process credentials enforce Linux permissions. Passwords are transient authentication input only.
- Explicit panel/workspace closure terminates its terminals in the background, including pending creation. Keep at most eight visited workspaces warm, including the active workspace, in first-visited FIFO order; revisiting does not reorder them. Switching within the cache keeps terminal connections attached. Eviction, browser closure and logout detach without terminating; terminals have no idle timeout, regardless of output. Only explicit termination, process exit, unrecoverable terminal failure or Linux/container shutdown ends them. Tuxee shutdown detaches guardians.
- Every workspace has exactly eight grid cells: 4x2 landscape (including ultrawide and square screens), 2x4 portrait, with at most eight visible panels and 32 total panels per workspace; minimized panels retain bounded saved rectangles without occupying cells. Desktop maximize is a saved presentation selection, separate from grid geometry and minimized membership. Orientation changes transpose existing geometry without changing component identities/counts; same-orientation resizes only change cell pixels. New small/mobile/portrait workspaces start one file browser and one terminal; notebook landscapes use two stacked file browsers left and one terminal right; larger landscapes use two of each. Compact mode shows one component at a time. Convert legacy eight-column layouts without losing panels or terminal sessions; overflow goes to another workspace.
- Running processes survive Tuxee crashes, updates and service restarts through native guardians. Preserve workspace terminal IDs and reconnect the existing processes; show post-mortem output only after actual process loss. Store bounded post-mortem output as searchable UTF-8 text, without compression or colors; match the terminal text view’s background and single text color, preserving fixed columns with horizontal and vertical scrolling. Keep one chronological `output.txt`: shell output, the last useful fullscreen frame from each application visit, then subsequent shell output. Do not offer separate shell/application buffers or pad shell output with unused screen rows. The English footer status is `Post mortem` in the semantic warning color, immediately before the highlighted Restart action. Archive header clicks must not reveal the live renderer or loader. Preview archives must contain captured command/application output, never explanatory placeholder text. Explicit Close and terminal Restart start closed-history retention (default 168 hours); natural exit, kills and Linux/container shutdown leave unclosed archives. Restart creates a new terminal and preserves the old archive when used. Explicit closure discards new terminals that never accepted user input or a creation command; preserve legacy archives with unknown usage and every unclosed archive.
- Test with dedicated users, ports, and services; do not alter host SSH or unrelated repositories.

## Child DOX Index

- [experiments/AGENTS.md](experiments/AGENTS.md): Isolated prototypes and reproducible measurements before production integration.

- [.github/AGENTS.md](.github/AGENTS.md): Version-tag releases, daily stable-image rebuilds, commit notes, GitHub/Docker Hub publication, sponsorship configuration and README resources.

- [internal/AGENTS.md](internal/AGENTS.md): Linux identity, file operations, terminal lifecycle, transport, TLS, and service implementation.
- [web/AGENTS.md](web/AGENTS.md): Embedded frontend and browser dependency builds.
- [tests/AGENTS.md](tests/AGENTS.md): Real-system/browser fixture isolation, prerequisites and suite selection.
- [third_party/AGENTS.md](third_party/AGENTS.md): Verbatim bundled dependency licenses.
- [docker/AGENTS.md](docker/AGENTS.md): Docker runtime files, example configuration and startup-folder documentation.
- [docs/AGENTS.md](docs/AGENTS.md): Installation, releases and user/developer documentation.
- [assets/AGENTS.md](assets/AGENTS.md): Unbundled originals (logo artwork, How to and README screenshots) and their optimization rules.
- Root owns README.md, LICENSE, CONTRIBUTING.md, install.sh, build/package configuration, CLI entrypoint, Dockerfile, compose.yaml and third-party notices.
