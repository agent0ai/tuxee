Parent DOX: [keeper](../AGENTS.md).

# Purpose

Small native process/descriptor guardian, without a Go runtime or product-specific parsers.

# Ownership

Own the C executable and build recipe. Go owns policy, terminal interpretation and persisted snapshot schemas.

# Local Contracts

Use Linux credential checks, close-on-exec descriptors, bounded messages and stable child identity. The guardian survives loss of its controller. Explicit closure must report permission failures instead of abandoning live children. Keep process spawning, FD storage, journals and relays generic; do not parse frontend, GUI or audio state here.

Protocol 2 uses a 32-byte big-endian header: magic `0x54584b32`, operation, payload length, errno, argument and auxiliary. Reply operations set bit 31. Payloads are at most 65,536 bytes with at most four SCM_RIGHTS descriptors. Operations 0–14 are HELLO, GET, PUT, SPAWN, STATUS, SIGNAL, RELAY, READ, COMMIT, INPUT, EVENT, PTY, CLOSE, TRACK and ACCEPT. Keep their numeric assignments stable. Store at most 32 FD slots, 8 job slots, 128 byte relays and 64 lifetime references. Slot 0 is the sealed checkpoint. Journal records use big-endian kind/length followed by opaque bytes; native kinds 1/2/3 are output/end/resize. COMMIT validates record boundaries before swapping cursor and checkpoint atomically.

Jobs start with default signal dispositions: reset the guardian's ignored SIGPIPE before exec. Keep exited job leaders unreaped until replacement/cleanup to pin process groups. Act as a subreaper. CLOSE with argument 0 kills and reaps all descendants before acknowledging. Argument 1 hangs up: record job 1's process group and the PTY foreground group (`tcgetpgrp`), send them SIGHUP and SIGCONT, close the master, SIGKILL every process in the sessions of jobs 2–7, then after one monotonic second SIGKILL the foreground group's members whose `SigIgn` lacks SIGHUP. A shell blocked waiting for that job handles its pending SIGHUP (hanging up its own jobs) only once the job ends, so after up to one more second SIGKILL the remaining members of both groups. Stop matching the foreground group once it has no members, so a recycled ID is never targeted. Signal through pidfds after rechecking membership, never reap job leaders during the grace period, reap dead job leaders before acknowledging, and do not wait for released processes, which reparent to init. Kill failures reply with the errno, both groups in argument/auxiliary and the owned session IDs as big-endian 32-bit payload values for root assistance. Older helpers ignore the argument and keep full cleanup, so the controller needs no version check. With `/proc` mounted `hidepid`, other-UID targets are invisible to the guardian and are released rather than reported. Avoid stdio formatting in procfs parsing to keep the static binary small. Release directory ownership before the success acknowledgement. ACCEPT retains a pending connection until relay commit or rejection, surviving a controller crash between those operations. Job-owned descriptors close on leader exit; TRACK's last EOF triggers cleanup.

Use a procfs PID scan when the kernel omits `/proc/thread-self/children`. Verify direct child identity with non-reaping `waitid` before signalling, including adopted descendants in separate process groups.

# Work Guidance

Poll a relay endpoint only while it can read or has buffered bytes to write; a hung-up descriptor still wakes poll with zero requested events. Handle hangup even without writable readiness. Propagate read EOF after its buffered bytes drain. If a destination stops accepting writes, stop reading its source; continue forwarding buffered and unread bytes in the reverse direction until it also ends.

Use libc/Linux APIs and hardened static PIE builds. Keep stdout/stderr startup diagnostics separate from the control protocol. Retain every deployed protocol version needed by live sessions, with compatibility checks before changing it.

# Verification

Use the parent package's real-system checks plus compiler warnings, ASan/UBSan and Docker footprint measurements.

Build a throwaway helper with `CPPFLAGS` setting `CHILDREN_PATH` to a missing procfs path. Run `TestCleanupReapsSeparateSession` as root with `TUXEE_KEEPER_TEST_BINARY` pointing to that helper to exercise the path used without CONFIG_PROC_CHILDREN.

# Child DOX Index

No children.
