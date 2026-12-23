Parent DOX: [internal](../AGENTS.md).

# Purpose

Lazy X11 displays owned by retained terminals.

# Ownership

Prepare private display endpoints and credentials, start/stop the runtime, proxy local X connections, and report, activate and close native windows. Terminal owns endpoint lifetime and browser events; server owns admission and VNC transport. The sibling audio package owns speaker playback and microphone forwarding independently of displays.

# Local Contracts

Display state retains structured i18n `text` alongside diagnostic `error`; lifecycle callbacks preserve typed errors. Window/application titles and native clipboard data remain unchanged.

- Prepare allocates credentials and filesystem/abstract Unix listeners only. For a new private X runtime, skip existing socket and lock paths without following or removing them. Xvnc still arbitrates concurrent claims; never renumber an adopted runtime. Start one `tuxee-Xvnc`, Matchbox and session D-Bus on the first connection; concurrent clients share startup. Use separate `ready` and `bus-ready` FIFOs for Xvnc and D-Bus readiness so one writer's close cannot end the other readiness read. Native installations without `tuxee-Xvnc` retain ordinary terminals.
- Give each terminal a stable DISPLAY, XAUTHORITY, XDG_RUNTIME_DIR and D-Bus address before its shell starts. Check SO_PEERCRED before allocating the runtime. Keep files owner-only, drop UID/GID/groups and use independent random X cookies and VNC passwords. No TCP listeners.
- Keep the private display directory root-owned 0700 until all privileged child creation/writes/chowns and keeper retention finish; hand it to the terminal user last. Open `/tmp/.X11-unix` without following symlinks and require a root-owned sticky directory; existing directories must be 01777. Only a newly created, validated directory gets its mode completed through its descriptor. The trusted sticky parent protects the root-owned socket until its final chown. Reject unsafe existing directories without changing them or their targets.
- Stop the runtime two seconds after the last shown window disappears; cancel that grace period when a window appears. Shown windows are Matchbox-managed windows plus viewable override-redirect root children (launchers such as rofi), tracked through root substructure events; only managed windows are reported to the browser. A new X connection with no shown windows gets 30 seconds to create its first window. Windowless/background X clients are disconnected at reclamation. Keep the public endpoint/cookie and shell environment for lazy relaunch; remove transient runtime sockets/FIFOs/password file, and clear XGB/process/window references. Serialize start/connect/stop and invalidate stale idle callbacks and window watchers. Terminal exit/closure closes sockets, kills the runtime group and deletes credentials. Tuxee shutdown detaches Go observers while the guardian preserves the runtime and relays. Serialize group signals with reaping; never signal a reused PID. Logout/detach preserves displays that still have windows.
- Use Matchbox's constrained dialog sizing. Disable MIT-SHM because the X proxy forwards bytes, not ancillary file descriptors; GLX/DRI are absent from the minimal build.
- Keep TigerVNC clipboard exchange enabled, with `SendPrimary=0` and `SetPrimary=0`. Selecting text must not export PRIMARY or race an incoming paste. The native clipboard bridge shares the existing XGB connection; no new process or runtime package.
- clipboard.go owns XFixes CLIPBOARD ownership notifications and bounded TARGETS/TIMESTAMP/MULTIPLE/INCR selection transfers. Keep one incoming clipboard payload per active display, 16 MiB PNG/16 megapixels, 256 KiB text/path bytes, at most 1,000 local absolute file paths, 16 viewers and 16 outgoing incremental transfers. Use versioned reads with ten-second cancellation and fresh requestor windows; release transfers/subscriptions when the display ends. Reject remote file URIs and malformed paths; never read file contents in the server identity. Publish file references as copy, including GNOME and URI-list formats; never implement DELETE or propagate file-cut deletion.
- Publish the latest external CLIPBOARD ownership change to the terminal session without storing clipboard contents. Versions advance across lazy X runtime restarts. Terminal reads request text formats only.
- drop.go owns bounded XDND Copy negotiation at a validated window/coordinate, including proxy validation and rejection/timeout feedback. Preserve source files and let the target app decide open/import behavior. Serve drop selections while negotiating; no polling, shell commands or automatic path-paste fallback.
- Watch EWMH property events through XGB; no polling process. Bound window lists, names and icon properties; convert icons to 32-pixel PNGs. Activate/close only a window in this display's current list. Close sends EWMH `_NET_CLOSE_WINDOW` through Matchbox, preserving the application's normal save/cancel prompts.
- No desktop environment, command launcher, GPU support, automatic application crash restart; a new client connection may retry startup. Displays separate windows, not filesystem/process permissions.

Persistent displays use guardian job 2; slots 1–4 hold the opaque manifest, filesystem/abstract listener descriptors and backend address. Accepted streams stay owned by the guardian until relay commit/rejection. Restore XGB/window/clipboard observers without killing existing applications if observer attachment fails. Validate upstream peer UID before handshake and delegate restored user-path deletion to the credential-dropped file worker.

# Work Guidance

Use existing terminal lifetime, HTTP authentication and XGB dependency. Keep the image small: clipboard/drop support must not add runtime libraries, packages or helper processes. Keep ordinary terminals free of GUI processes and polling.

- The display directory belongs to the terminal user, so every root-side connection into it must verify the peer. `Display.DialVNC` is the only way the server reaches the VNC socket: it accepts a peer running as the terminal's UID and refuses anything else the path may have been replaced with.

# Verification

`go test ./internal/desktop -run 'TestXDirectoryTrust|TestDisplayPreparationResistsSymlinks'` as root checks unsafe X directory rejection and 100 preparations against a UID-65534 Xauthority/xdg symlink racer using disposable sentinels. The racer requires Python but no running GUI applications; non-root runs skip explicitly.

`TUXEE_SYSTEM_TEST=1 go test -race ./internal/desktop ./internal/terminal ./internal/server` checks lazy startup, UID isolation, lifecycle, repeated idle release/relaunch and stale-timer cancellation, override-redirect window retention, icon bounds and admission. `TestDisplayNumberSkipsOccupiedPaths` covers stale paths and range wrap. `TestRepeatedDisplayStartup` exercises 50 real runtime startups and cleanups to catch readiness races; idle-release checks verify both FIFOs are removed before relaunch. `TestIdleDisplayMemory` measures live Go allocations for 32 unused displays. Clipboard tests cover real xclip incremental PNG send/receive, file-URI round trips, stale versions, malformed/oversized data and display-close cleanup. `npm run test:gui-clipboard` checks native GTK/Chromium clipboard/drop behavior. `npm run test:gui` checks real terminal/GTK/xterm inputs, windows, dialogs, persistence and screenshots.

# Child DOX Index

No children.
