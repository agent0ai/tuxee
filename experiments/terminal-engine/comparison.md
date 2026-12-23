# Terminal candidate measurements

`a75e333`, Linux amd64, EPYC 9354P, Docker 2 CPUs / 512 MiB. Synthetic 80×24, 5,000 CRLF rows, 8 KiB chunks. ASCII: 405,000 bytes. Styled: 170,000 bytes, true color, wide character, short prompt, reset. Values are per pass, not interactive latencies. See [runner](AGENTS.md) for reproduction. No PTY, transport, browser, guardian or archive I/O in these measurements.

| Candidate | ASCII | Styled | Memory observation |
| --- | ---: | ---: | --- |
| Goja/xterm (3 passes) | 2,301 ms | not measured | 2.75 MB idle Go heap per instance, 157 MB allocated per ASCII pass |
| Custom Go screen (50) | 0.94 ms | unsupported | 407 KB fixed ring, no allocations during apply |
| libvterm 0.3.3 (50) | 29.0 ms | 16.5 ms | 151 KB startup requests plus 16 MB uncompressed full-cell history; no additional library allocator requests |
| CVT 1.1.0 (50) | 17.7 ms | 5.61 ms | 4.48 MB initial live heap delta; additional 47.1 MB after ASCII or 5.1 MB after short styled lines |
| 64 KiB deferred Goja journal (3) | 2,181 ms | not measured | 174 MB allocated per pass including startup and final cursor query |

- Goja VM execution accounted for 87% cumulative CPU samples and 96% cumulative allocated space in the mixed baseline profile, **not** a production CPU breakdown. At 80 columns, full capture took 129 ms, cache read 6.36 ms, checkpoint 148 ms, and open/restore/close 1,694 ms. Native line encoding alone took 7.02 ms, still allocating 5.23 MB. Do not compare this as a complete snapshot.
- The journal admits 64,800 bytes in 0.105 ms without interpreting them. Including a cursor query forcing interpretation costs 351 ms versus 356 ms direct. The apparent speedup moves work to the next query, attachment or mandatory checkpoint. The probe verifies split CSI, UTF-8, resize, synchronized output, alternate screen and DCS continuation through the reference engine. Forwarding blindly before interpretation cannot enforce reply ordering, synchronization or parser limits.
- libvterm and CVT both passed a simple cursor report, but both differed on device attributes, default color queries, last-column pending wrap representation and a base plus nine combining marks split bytewise. CVT also returned column 10 instead of 7 for the mixed emoji cursor report. These are default integrations, not proofs that every difference is unfixable. libvterm's public cell has only six codepoints. Neither probe found an exported complete xterm-compatible parser checkpoint. Copying their public screens would not recover that state. Standalone stripped probes were 88,656 and 3,154,082 bytes respectively, not incremental server binary sizes.
- [libghostty-vt snapshot API](https://github.com/ghostty-org/ghostty/blob/main/include/ghostty/vt/snapshot.h) supports incremental restoration and optional incomplete sequence tracking. Its format is outside the ABI stability promise; it is not an xterm checkpoint reader. Inspected development source 1.4.1-dev requires Zig 0.17.0, absent here. No performance claim.
- Fixed ASCII row storage only: in-memory append/read 202/10 µs versus buffered file 344/50 µs, no sync, warm cache, 395 KB of row data. This does not measure durable writes or cold reads. The file candidate saves Go heap but consumes page cache and adds a failure boundary.

## Integrated candidate

The Go screen with a validating xterm handoff avoids the library mismatches and the journal query stall for supported workloads. An interpreter is still necessary when the native parser cannot project exact state. The same 3-pass container benchmark on the integrated candidate (uncommitted tree over `a75e333`) gave 4.82 ms apply, 12.10 ms capture, 10.06 ms checkpoint, 5.40 ms cached capture and 38.98 ms open/restore/close at 80 columns. Restore allocated 804 KB cumulatively, capture 5.31 MB. These numbers include the original JSON representation, not browser or guardian transport. The empty engine allocated 1,936 bytes on open/close; small post-GC deltas across 16 engines were noisy. Neither figure measures process PSS.

On the workspace host, `TestNativeBashPTY` (same PTY workload overlaid on baseline without the native assertions) measured 3 trials with 2 Go threads. Median creation to the prompt event was 76.3 ms baseline vs 65.6 ms candidate; input through the marker after `seq 5000` was 531.4 ms vs 18.1 ms. These are attachment events, not browser paint. The candidate stayed native. Standalone unstripped Go binaries: 36,678,520 vs 36,752,024 bytes. Compatibility handoff after long histories, richer native state, progressive recovery and concurrent browser costs require separate verification.

## Real upgrade fixture

Linux amd64 Docker, two CPUs, 512 MiB, two synthetic PAM accounts. The baseline `a75e333` started Bash terminals with 5,000 numbered rows and an alternate-screen job. After graceful upgrade the candidate added two terminals (including a partial CSI), then underwent SIGKILL, recovery, graceful rollback and a CLI re-exec into the candidate. The original guardians, socket inodes, PTYs, Bash PIDs/start times, foreground jobs and background sleeps survived. The probe checked scrollback, cursor replies and one input per stage. A development run had a connection reset during initial baseline history generation; subsequent full runs passed. This is not a GUI/audio or interrupted-commit test.

One run after native v1 key-order migration and direct retained encoding (unstripped candidate 36,762,600 bytes): restart including executable copy and two logins 1.44 s candidate after SIGKILL versus 3.36 s baseline after graceful rollback. These different recovery conditions are not a controlled speed ratio. After the four attachments server PSS was 87,564 vs 166,169 KiB. Four guardians totaled 296 KiB PSS, 200 KiB private, 16,384 KiB mapped journal capacity and about 5,148 KiB sealed file sizes. The full JSON snapshot still exceeded 5.1 MB decompressed; transfer plus client decoding took 214–534 ms on candidate runs. Browser painting is not included.

## Scaling observations (before compact transport)

- Candidate: 4 CPUs, 1 GiB, four UIDs, 128 real 80×24 Bash terminals, no synthetic history, up to 8 simultaneous WebSockets. At 1/4/8/16/32/64/128 sessions server PSS was 53,382/52,858/52,853/43,746/45,467/46,894/57,755 KiB. At 128, guardians totaled 4,864 KiB PSS plus 524,288 KiB mapped journal capacity and 4,030 KiB sealed file sizes. First attachment median/p95 42.9/149.7 ms, echo 66.2/202.1 ms. Graceful detach took **26.76 s**; restart and four logins took 8.09 s, then all restored clients received replies. Archive publication and account worker costs need profiling. PSS excludes Bash and clients; samples are not peak or steady-state guarantees.
- 2 CPUs, 512 MiB, four UIDs, 8 terminals each with 5,000 numbered rows (80 columns). Baseline cold round 13.57 s, then EOF during repeated attachment; candidate 1.19 s, repeated 0.76 s, after graceful restart 0.80 s. Cold snapshot JSON totaled 41,146,448 bytes in both. Candidate server PSS went from 49,596 KiB before the first round to 140,392 KiB afterward. The baseline did not finish and parts of these trials overlapped other checks; repeat without contention before drawing comparative conclusions.

## Negotiated compact recovery

Same candidate, serial Docker runs, 2 CPUs, 512 MiB, four accounts, eight 80×24 Bash terminals with 5,000 numbered rows apiece. One cold round each. Network bytes include the WebSocket handshake. Times include the Go client (checking packed row boundaries vs JSON raw rows, not equivalent to xterm render).

| Initial recovery | Original JSON | TXR1 |
|---|---:|---:|
| Total decompressed snapshot bytes | 41,146,448 | 458,256 |
| Network bytes through snapshots | 457,528 | 117,504 |
| Median attachment | 844 ms | 15.6 ms |
| Eight attachments through echoes | 913 ms | 86.6 ms |
| Server PSS before → after, KiB | 40,779 → 116,631 | 49,417 → 49,775 |

On the host with two Go threads, ten capture iterations with dense ASCII at 80×5,000 took 12.91 ms / 5.29 MB allocated JSON vs 0.815 ms / 490 KB TXR1. At 240×2,000: 15.60 ms / 6.02 MB vs 1.06 ms / 572 KB. These exclude transport. The packed format removes repeated zero attributes and trailing default blanks, not meaningful styled blanks. Rich interpreter states still use JSON. The retained format is deliberately unchanged for downgrade compatibility.

### Visible-first recovery and live handoff

`PACKED=2 SCALE=8 HISTORY_ROWS=5000` (2 CPUs, 512 MiB) passed with 458,288 decompressed bytes, 110,696 socket bytes through recovery, 28.6 ms median first viewport and 129 ms through all eight echoes. This sample overlapped browser testing; it is not a controlled comparison with TXR1. Chromium accepted and acknowledged real input with the 5,000-row styled wide-character history withheld at the proxy, then displayed the history and ordered echo. This shows early readiness, not early echo on a saturated link. TXH2 still goes before echo and resize. Legacy JSON upgrade, crash adoption, rollback and CLI re-exec passed in the independent binary fixture. An initial four-UID 128-session run with bounded concurrent account detach took 19.0 s to detach and 8.06 s to restart and log in; all 128 passed. Archive workers remain expensive, and this run was not isolated from other tests.

`go test ./internal/terminal -run '^$' -bench BenchmarkNativeHandoff -benchtime=3x` compares live handoff of 5,000 rows of 79 ASCII characters plus CR/LF at 80×24, including interpreter startup and shutdown. Early two-iteration JSON result: 2.75 s, 293 MB and 11.9M allocations per handoff. Filling typed rows in place and skipping the redundant interpreter blank-cell loop: 207 ms, 41.7 MB and 602k allocations (three iterations, host, two Go threads, overlapping work). The interpreter still owns a full screen after transition. This is not a restore benchmark for untrusted or legacy state.

### Multi-user lifecycle and interactive checks

Linux amd64, independent `a75e333` and candidate binaries, `SCALE=128 CPUS=4 RAM=1024m PACKED=2` (old ignores negotiation). Four UIDs, idle Bash at 80×24. Each run passed the initial, repeated and post-restart input rounds. The samples overlapped browser testing; they are not isolated latency distributions. PSS is the server process immediately after creation, excluding clients, shell processes, guardian processes and sealed checkpoint storage.

| 128 terminals | Baseline | Candidate |
| --- | ---: | ---: |
| Server PSS, KiB | 562,174 | 58,694 |
| Guardian PSS total, KiB | 4,836 | 4,860 |
| Sealed checkpoints, KiB | 4,030 | 4,030 |
| First / repeated echo rounds, s | 2.05 / 6.67 | 1.52 / 1.91 |
| Detach, s | 19.76 | 7.79 |
| Restart plus logins, s | 21.69 | 4.57 |
| Restored echo round, s | 2.43 | 0.52 |

At 2 CPUs / 512 MiB with eight 80-column sessions and 5,000 numbered rows each, the old server completed the first round in 6.76 s (469,169 KiB PSS afterwards), then closed a repeated attachment with `StatusTryAgainLater` / `terminal display operation timed out`. This explains this run, not the earlier unexplained EOF. Candidate first/repeated/restored rounds: 62/30/126 ms. Additional candidate restart/input passes: four 160-column sessions at 1 CPU / 256 MiB, eight 240-column at 2 CPUs / 512 MiB (both 5,000 source rows), sixteen 500-column at 4 CPUs / 1 GiB (1,200 source rows). Retention is cell-limited; source rows are not all retained. The independent migration, crash, rollback and re-exec fixture passed again.

`tests/terminal-latency.mjs` with each worktree's own frontend, 24 keys per action. Median keydown-to-render callback ms, typing / held Backspace: at 0 ms simulated RTT 24/28 old vs 59/32 new; 100 ms 142/127 vs 128/129; 200 ms 229/230 vs 249/236; 400 ms 436/452 vs 428/437. All candidate final echoes met RTT + 250 ms. This small, contended sample does not establish a local typing speedup. It delays messages, not bandwidth, and does not measure first paint on reconnect.

### Resource counters during real multi-user restart

Linux amd64, four UIDs, 4 CPUs / 1 GiB, `VERSION=new HISTORY_ROWS=1000 COLS=80 PACKED=2`. One run per size before the archive-retry and label fixes. Rounds include all echoes. PSS sampled two seconds after the restored round; cgroup high water through the subsequent five seconds includes jobs, driver, worker processes and file cache. Sealed memfds contribute to shmem, not additional to group totals.

| PTYs | Cold / repeat / restored ms | Detach / restart + logins s | Server PSS KiB | Sealed KiB | Group peak KiB |
|---:|---:|---:|---:|---:|---:|
| 32 | 139 / 148 / 313 | 1.09 / 2.64 | 58,994 | 32,495 | 164,232 |
| 64 | 628 / 438 / 804 | 3.05 / 4.68 | 68,742 | 64,990 | 258,464 |
| 128 | 770 / 1,071 / 2,168 | 6.60 / 13.81 | 90,589 | 129,980 | 426,828 |

All passed without observed cgroup OOM kills. Host work overlapped some runs. At 128 PTYs the group consumed another 1.77 CPU seconds during the last interval, including dirty archive publication; this is not a quiescent idle CPU estimate.

With eight 5,000-row PTYs on 2 CPUs / 512 MiB the candidate completed all rounds (41 / 51 / 25 ms), group peak 190,220 KiB. Baseline pre-attachment group usage reached 398,760 KiB versus 96,344 KiB candidate; the baseline then returned EOF on the first round. Pre-attachment counters alone cannot diagnose that disconnect.

A subsequent baseline repeat with failure sampling recorded **one cgroup OOM kill** and 524,292 KiB peak at cold-round EOF. This confirms pressure in that run, not the cause of earlier timeouts. With the retry/label fixes and 128 × 5,000 source rows, four UIDs, 4 CPUs / 1 GiB, the candidate passed cold/repeat/restored rounds in 696/612/461 ms, detached in 10.83 s and restarted with logins in 7.78 s. Server PSS after settling was 167,960 KiB; sealed checkpoints were 643,480 KiB. No observed OOM kills, but the group reached the memory ceiling (1,048,584 KiB high water). This is not safe operating headroom. The compatible v1 sealed checkpoint dominates memory after detach despite compact live state.

### Bounded journal detach

Reuse a v1 sealed base and the existing ordered journal when a native history has at least 32 Ki cells and the consumed delta is at most 512 KiB. No new checkpoint schema or helper. This cannot shrink an already large sealed base; a rename, query reply, interpreter transition or sustained output may still require a full checkpoint. The regular one-MiB rotation remains. Current readers fence first attachment at the adoption watermark, never the moving live tail.

Repeating 128 × 5,000 numbered rows (4 CPUs / 1 GiB) reduced sealed bytes from 643,480 to 4,030 KiB, cgroup peak through restored idle from 1,048,584 to 540,288 KiB, restored settled server PSS from 167,960 to 159,439 KiB. No OOM kills. Cold/repeated/restored rounds 6,985/1,900/777 ms, detach 12.18 s, restart plus logins 10.30 s. The cold outlier precedes detach; host tests overlapped this run. This demonstrates reduced memory, **not** lower latency. Eight 5,000-row sessions (2 CPUs / 512 MiB) also passed, sealed 251 KiB, group peak 123,784 KiB, detach 7.29 s. Replayed output also dirties archival state; restored idle includes publication costs.

Separately, `BenchmarkCheckpointLoad` (two Go threads, ten repeated 5 MiB reads) measured 13.44 ms, 11,080,396 B and 40 allocations per read before exact sealed-size allocation versus 3.37 ms, 5,251,083 B and 11 allocations afterward. Includes local descriptor transfer, excludes emulation and restore.

After exact-size reads the next 128 × 5,000 run passed at 438/588/441 ms cold/repeated/restored, 4.12 s detach, 4.12 s restart plus logins, peak 545,996 KiB, sealed 4,030 KiB. These similar peaks but widely different timings make single-run latency conclusions unsafe. The extended binary migration test passed: a candidate-created 5,000-row journal survived SIGKILL, candidate adoption, downgrade to the independently built original reader and re-exec into the candidate, including original PTY, jobs and marker checks. The unstripped executable was 36,789,560 bytes versus 36,678,520 baseline.

`INTERRUPT=1` observed and killed the candidate during the original checkpoint import; restart, subsequent crash, downgrade and re-exec all passed the migration checks. At 4 CPUs / **512 MiB** the same candidate completed 128 × 5,000 numbered rows (561/1,075/1,548 ms; detach 9.07 s, restart plus logins 9.69 s). Group peak 524,292 KiB reached the limit with no observed OOM kills. Restored settled server PSS/private 166,370/163,220 KiB, guardians 12,084/12,084 KiB, sealed 4,030 KiB. No headroom claim at this size.


### Native prompt and progress updates

`go test ./internal/terminal -run '^$' -bench '^BenchmarkNativePrompt$' -benchtime=1000x` (linux/amd64, GOMAXPROCS=2) applies a 71-byte title, hide/show, erase, styled progress and foreground-process color/cursor query workload. Native took 568 ns, 65 B and 3 allocations per update versus 1.231 ms, 107,951 B and 2,384 allocations through the pinned interpreter. This measures a complete small read, not PTY or network latency. A split OSC payload still hands off; all split boundaries in `TestNativePromptContinuation` round-trip via checkpoints and continue through fullscreen redraw against the interpreter. Independent interrupted migration, subsequent crash, downgrade and re-exec passed with the updated parser. The unstripped executable was 36,799,064 bytes versus 36,678,520 baseline.

### Rotation and late idle with native prompt modes

Single candidate runs, Linux amd64, four UIDs, 4 CPUs, 1 GiB, 80×24, 5,000 source rows, PACKED=2. Dense repeats the green 79-digit workload eight times per PTY; the other two print short numbered rows once. All three passed restart, viewport and echo checks without cgroup OOM kills.

| PTYs | Cold / repeated / restored round ms | Detach / restart + login s | Restored viewport p50/p95/p99 ms | Restored echo p50/p95/p99 ms | Settled server PSS / sealed / group peak KiB | Late group CPU ms |
|---|---|---|---|---|---|---|
| 4 dense | 65 / 41 / 15 | 6.39 / 1.47 | 2.7 / 10.9 / 10.9 | 6.2 / 11.3 / 11.3 | 62014 / 31036 / 166144 | 12.4 |
| 32 | 136 / 149 / 120 | 5.95 / 2.39 | 8.5 / 20.4 / 30.9 | 10.9 / 20.4 / 33.2 | 73501 / 1007 / 193760 | 50.6 |
| 64 | 754 / 879 / 212 | 2.60 / 2.66 | 6.5 / 16.5 / 24.3 | 12.9 / 25.4 / 37.4 | 103433 / 2015 / 312024 | 89.8 |

Nearest-rank p99 equals max at these counts. From restored-idle to restored-late (5 s), server CPU increased by 2/5/9 ticks respectively, with no increase in waited-child ticks or write_bytes. This excludes the earlier dirty archive flush. Detach times vary even out of order by session count. Dense rotations leave about 7.6 MiB sealed per PTY despite short-delta detach. The restored dense workload transferred 1,836,752 decompressed bytes in 69,912 network bytes: zero padding compresses well, not a high-entropy network test.

### Replay faults, backpressure and audio controls

Real guardian tests on Linux amd64: truncated retained data and a valid envelope containing malformed engine state both refused adoption; restoring the saved base recovered the same Bash job PID. Another detached job emitted a cursor query, waited for a second trigger, wrote a marker and exited. The guardian returned EPIPE for a late reply; adoption still archived the later marker. These and the replay wait, manager recovery, short journal, prompt continuation and differential checks passed together under `-race`. Independent interrupted import, crash, rollback and re-exec passed again. `TestTerminalBlockedHistoryInput` and progressive recovery passed twice: with 4 KiB server send and 8 KiB client receive buffer requests, an uncompressed >350 KB TXH2, and nonzero TCP_INFO notsent bytes before and after, Bash wrote the early input to the fixture directory before the client read history. This verifies input, not delivery of its ACK or echo while the socket is blocked.

HTTPS diagnostic variants, Chromium on the four-CPU host under isolated D-Bus. Temporary instrumentation counted integer source positions, partial silence (>240 consecutive zero left samples), wall-clock arrivals and scheduled starts, not PCM. Single observations with different host contention; the controls do not replace the original animated test.

| Remote application | Frames observed | Longest browser silence ms | Position discontinuities | Partial-silence packets | No scheduled start | Largest arrival gap ms |
|---|---:|---:|---:|---:|---:|---:|
| Animated Chromium oscillator | 2832000 | 140 | 27 | 68 | 66 | 430 |
| Animated display, independent 48 kHz raw player with 200 ms latency | 2880000 | 0.021 | 0 | 0 | 35 | 353 |
| Static Chromium oscillator, canvas animation removed | 2880000 | 0.021 | 0 | 0 | 0 | 39 |

Static completed the remaining checks. Raw passed continuity but the later mute check counted the additional playback pacat process as capture. The unmodified animation/source combination failed continuity. Full CPU pressure (10-second average) at the end of those runs was 2.55%, 1.95% and 20.16% respectively. The long source gaps occur before browser scheduling; browser stalls and dropped starts also occur independently. These runs do not isolate a unique cause or establish that a real-time guarantee holds under contention.

The blocked-write and progressive tests also passed under `-race`. A subsequent animated HTTPS run without packet tracing still failed the unchanged 20 ms continuity limit (46.42 ms over 2,880,000 frames).

### Server GC during real multi-user recovery

Four UIDs, one 80×24 Bash PTY each with 5,000 numbered rows, 2 CPUs, 1 GiB, PACKED=2, GC_PROBE=1. Both independently instrumented builds passed. Differences from initial-late through warm include two full attach/echo rounds, the intermediate memory sample, HTTP work and any intervening background activity. Server process only; no forced collections. Host race tests overlapped, so these are resource observations rather than controlled latency estimates.

| Metric | a75e333 | Native candidate |
|---|---:|---:|
| Allocated bytes across both rounds | 561,200,384 | 4,777,696 |
| Allocated objects | 2,765,877 | 10,472 |
| Completed GC cycles / estimated GC CPU ms | 3 / 295.11 | 0 / 0 |
| Worst GC pause upper bound since launch to warm, ms | 2.622 | 1.311 |
| Post-restart allocation through four logins, MB | 1,602.4 | 161.1 |
| Restored late heap objects, MB (includes garbage) | 371.1 | 14.0 |
| Last GC live heap at restored late, MB | 235.9 | 12.3 |

Startup plus initial logins alone allocated about 155 MB on either version. Heap measurements exclude guardian shmem, filesystem cache and non-Go memory; pause histograms are cumulative, not per round. A short interval without GC does not guarantee no pauses during larger storms.

### Bandwidth-limited, high-entropy history

One real 80×24 Bash PTY, ENTROPY=1, HISTORY_ROWS=5000, DOWN_KIB=128, 2 CPUs, 1 GiB. Separate single runs (race checks also active on host). Incoming stream paced after TCP reads; excludes browser rendering, not a network emulator. Attach ends at the first snapshot; fresh input follows immediately. Echo is additional time from input until the client sees its marker.

| Cold round | Attach ms | Echo ms | Total ms | Snapshot / network bytes |
|---|---:|---:|---:|---:|
| a75e333 JSON | 5963 | 13 | 5977 | 5144333 / 738168 |
| Native TXR1 | 2613 | 2 | 2615 | 412294 / 342105 |
| Native TXR2 | 71 | 2540 | 2612 | 412298 / 341746 |

All repeated and after-restart rounds passed. TXR2 viewport times were 39 and 38 ms; echoes took another 2557 and 2555 ms. Visible-first delivery alone does not give responsive feedback on slow links: live bytes still wait behind history.

### Chromium fresh-view recovery

Five sequential new Chromium pages per version on the host after race tests finished, two Go threads, one loopback PAM session and real Bash PTY seeded with 5,000 numbered rows (100×24 after fitting). The real TerminalView was mounted after loading its bundle, CSS and test panel, not the entire workspace. Median / maximum ms from mount unless noted. Both versions echoed every fresh command; the marker was sent immediately after the first render ACK. The full terminal, server and keeper race packages passed on this candidate.

| Observation | a75e333 | Native |
|---|---:|---:|
| First socket message | 441 / 747 | 129 / 173 |
| Ready and ACK sent | 569 / 881 | 192 / 245 |
| History row present at ACK | 569 / 881 | 222 / 291 |
| Echo in DOM (possibly behind loader) | 706 / 967 | 261 / 313 |
| Marker in DOM without loader | 654 / 958 | 316 / 369 |
| Next animation frame | 665 / 967 | 332 / 385 |
| CDP task duration delta | 389 / 701 | 233 / 267 |
| CDP script duration delta | 51 / 69 | 29 / 40 |
| JS heap delta MB before forced GC | 10.15 / 10.31 | 3.04 / 3.25 |
| JS heap delta MB after forced GC | 2.41 / 2.41 | 2.44 / 2.45 |

Not a physical display timestamp. The 200 ms minimum loader remains independent of input readiness. JS heap excludes external typed-array storage and renderer process overhead; results suggest lower temporary heap, not lower settled browser memory. Small samples and baseline variability preclude tail estimates.

### Archive write faults (Linux amd64, 2 CPUs, 512 MiB)

In one candidate run, filling the verified disposable 16 MiB home tmpfs produced an actual archive write ENOSPC. Removing directory write permission then produced EACCES on archive creation. The previous transcript stayed byte-identical across each 6.5 s fault. PTY echo took 1.13 / 1.24 ms respectively; after restoring writes, the new marker appeared without further input after 3.45 / 3.53 s (100 ms polling). The same shell answered after graceful restart and the final transcript contained its echo. This is not a read-only mount or a slow device. The interrupted migration and four-user 5,000-row TXR2 scale controls also passed.

### Bounded interleaving under bandwidth limits

Same candidate, serial Docker runs, one real Bash PTY, 2 CPUs / 1 GiB, `ENTROPY=1 HISTORY_ROWS=5000 DOWN_KIB=128 SCALE=1 VERSION=new`. Client measures from sending input to the returned PTY marker, but drains all history and checks contiguous sequence numbers before ending each round. No imposed RTT. Chromium transport verification overlapped part of the experiment.

| Protocol | Cold viewport | Echo after input cold / repeated / restored | Cold round | Cold received bytes |
| --- | ---: | ---: | ---: | ---: |
| TXR2 | 72 ms | 2538 / 2555 / 2554 ms | 2612 ms | 341746 |
| TXR3 | 53 ms | 155 / 154 / 156 ms | 2615 ms | 342274 |

TXR3 bounded the history queued ahead of native echo to two 12 KiB payloads, reducing the cold echo wait about 16× without speeding up total transfer. Received bytes include upgrade and, for TXR3, interleaved live traffic. Resize and interpreter handoff still wait for history; the small window can limit throughput at high RTT. These are client receive times, not browser paint times.

Fresh Chromium views with the same 5,000 numbered rows, 128 KiB/s per downstream TCP connection, pipelined 100/200 ms RTT relay on loopback. `RTT_MS=100 DOWN_KIB=128 VERSION=new dbus-run-session -- python3 experiments/terminal-engine/browser.py`, repeat at 200 and with `VERSION=old`. Five pages each, serial; medians in ms since mount except the final column, which is the median paired difference. The relay also delays WebSocket setup and other requests. The near-bottom sample is an ACK where seeded text ten rows above the viewport is populated, not necessarily every row.

| RTT / build | Ready | Visible without loader | Near-bottom sample | DOM echo | Ready → DOM echo |
| --- | ---: | ---: | ---: | ---: | ---: |
| 100 / a75e333 | 1339 | 1392 | 1340 | 1488 | 143 |
| 100 / TXR3 | 585 | 611 | 951 | 749 | 170 |
| 200 / a75e333 | 1708 | 1769 | 1708 | 1954 | 239 |
| 200 / TXR3 | 986 | 996 | 1679 | 1283 | 267 |

Early input produced a DOM echo before the late history sample in the TXR3 medians. Time from mount to echo improved by 739 / 671 ms, although the interval after readiness increased by 27 / 28 ms. Do not equate earlier readiness with lower steady typing latency. At 200 ms RTT the late history sample was only 29 ms earlier than baseline.

### Animated HTTPS audio: source buffering control

Same candidate, real animated remote Chromium Web Audio, no competing task benchmarks, isolated D-Bus. Alternate the normal source and `chromium --audio-buffer-size=4096` **only in the disposable remote tone generator**. The receiving Chromium, PulseAudio runtime, animation, timing assertions and production app were unchanged. Measure 2,880,000 frames per run. Counts are incoming packet position holes and packets with >240 consecutive zero left-channel samples, before browser scheduling.

| Source, run order | Longest browser silence ms | Holes | Partial silence | Full HTTPS suite |
| --- | ---: | ---: | ---: | --- |
| default 1 | 69.625 | 12 | 49 | fail |
| 4096 1 | 0.021 | 0 | 0 | pass |
| default 2 | 34.813 | 4 | 24 | fail |
| 4096 2 | 0.021 | 0 | 0 | pass |

A preliminary buffered run also passed. Cgroup full pressure increased by 3.25 / 3.16 / 2.70 / 2.58 seconds respectively over each full fixture invocation (failed runs end earlier). This implicates source buffering under load: altering the remote producer removed discontinuities visible in the incoming stream. It does not prove a unique cause or a production fix. Larger producer buffers may add latency. The unmodified source still fails the <20 ms gate; no production buffering or test threshold was changed.

### New terminal latency during concurrent recoveries

Linux amd64 Docker, two CPUs, 1 GiB, `CREATE_STORM=1 SCALE=8 HISTORY_ROWS=5000 PACKED=3 RAM=1024m`, three runs per binary. Eight 80×24 Bash sessions across four UIDs, with a fifth logged-in UID not recovering. Launch two fresh HTTP creations together (one recovering account and the fifth account), then GET identity, open a real socket and send input. Times below are cumulative medians in ms from POST through first viewport / verified echo; no browser, login or prior workload setup in these timings. Idle is after history generation settles. Recovering begins on first WebSocket upgrade, not a synchronized start of all captures. Held begins after all eight clients read the first snapshot but before any render ACK. The candidate sends only the viewport before that ACK; the original sends all JSON.

| Build / new terminal UID | Idle | Recovering | Held |
| --- | ---: | ---: | ---: |
| a75e333 / recovering | 145 / 149 | 1336 / 1356 | 134 / 138 |
| a75e333 / independent | 126 / 134 | 1361 / 1372 | 134 / 137 |
| TXR3 / recovering | 116 / 119 | 110 / 115 | 101 / 103 |
| TXR3 / independent | 133 / 135 | 135 / 137 | 104 / 106 |

All six runs completed including all echoes and the remaining history after release. Candidate readers had already received 0–2 viewports at the start of the recovering pair and all eight by the end, versus 0 and 4–8 on baseline. This measures overall contention, not just admission-lock delay. A further single candidate run with 32 recovering readers each paced to 32 KiB/s reached fresh viewports in 110 / 132 ms and echoes in 112 / 133 ms (recovering / independent UID); all 32 completed after release. Small samples are not tail estimates.

### Independent old/new GUI, clipboard and audio migration

Two `MEDIA=1 INTERRUPT=1 RAM=1024m` runs passed (Linux amd64, two CPUs, no network or host mounts). In each run the original binary launched xmessage, a Unicode X11 selection owner and synthetic stereo playback. Across old → interrupted import → new → SIGKILL → new → graceful rollback to old → CLI re-exec into new, five authenticated generations saw the same window XID and unchanged process IDs/start times for Xvnc, xmessage, xclip, PulseAudio and playback pacat. Each read the expected selection through the versioned clipboard API and received five matching stereo packets with advancing positions over a new audio WebSocket. The other terminal probes still passed, including large history, alternate screen and pending CSI. This verifies resumption, not uninterrupted sound while logged out, preservation of browser-owned selections, or noVNC painting during upgrade. The fixture imports installed runtime components; it is not the release image.

### Repeated rotation versus short journal (4 CPUs, 1 GiB, four UIDs)

Both runs completed all echoes and restart, 80×24 and 5,000 source rows, no cgroup OOM kills. Restored settled memory is KiB; the cgroup peak includes all processes and file cache. Late CPU is total group usage across a further five seconds after the idle sample; waited-child ticks and server write bytes were unchanged in both intervals.

| Bash PTYs | Cold / warm / restored ms | Detach / restart+login s | Server PSS / guardian PSS / sealed / group peak KiB | Late CPU ms |
|---|---:|---:|---:|---:|
| 128 numbered TXR3 | 363 / 302 / 365 | 2.48 / 2.73 | 149805 / 12000 / 4030 / 543476 | 171 |
| 8 styled TXR2, 16 passes | 30 / 19 / 26 | 6.09 / 1.31 | 72982 / 33196 / 62049 / 289752 | 17.6 |

Repeated rotations bound storage but leave a large legacy base (~7.6 MiB per dense PTY). The two workloads and protocols differ; elapsed shutdown alone cannot identify checkpoint cost.

### Shutdown phase attribution and streamed native commits

Candidate overlay, eight 80×24 Bash terminals across four users, TXR3, 4 CPUs / 1 GiB, 5,000 rows. From SIGTERM to process exit, the numbered run took 145 ms (manager 135 ms); a 16-pass styled run took 264 ms (manager 248 ms). Summing *overlapping* per-session intervals for that styled run gave 426 ms retaining guardian state and 480 ms archiving, including 61 ms capture and 417 ms worker time. Reader/job waits were negligible. Another styled run took 6.168 s: HTTP shutdown alone consumed 5.873 s, versus 279 ms in the terminal manager. With one deliberate TCP preconnect sending no headers, shutdown took 5.568 s, HTTP 5.268 s, manager 281 ms. Go's `net/http` waits over five seconds before classifying a new connection as idle during shutdown. This reproduces the delay without establishing the state of every connection in earlier runs. Do not attribute total shutdown time to the engine or bypass active HTTP draining.

`BenchmarkNativeRetained` on Linux amd64, two Go threads, ten iterations, 5,000 green 79-digit lines: buffered engine checkpoint 28.94 ms / 19,950,975 allocated bytes, streamed retained envelope to `io.Discard` 18.17 ms / 149,620 bytes. These exclude writes to the kernel; the latter includes the session header. This reduces transient Go allocations, **not** the size of the sealed legacy JSON. The new path writes batches into a fresh private memfd before sealing and committing. A simulated writer ENOSPC after 64 KiB left the previous real guardian base readable. Independent interrupted import, crash, rollback and re-exec passed with the same five media processes, window, synthetic clipboard and resumed PCM.

After closing preconnections awaiting their first request on shutdown, the same deliberate preconnect with eight dense TXR3 terminals took 1.416 ms for HTTP drain, 191 ms in the manager and 206 ms through exit. All restored echoes passed, peak cgroup memory 251,052 KiB, no OOM kills. This run also includes streaming commits. `TestShutdownPreconnect` passed ten times under race for HTTP, TLS and HTTP/2 while a real active request completed. This removes one source of outliers, not slow active requests or filesystem work.

### Real login-shell native residency

The original candidate fell back on Zsh SGR 24 / ED and Fish ASCII G0 designation, OSC 7/133 and keyboard protocol requests. After matching the pinned interpreter's metadata and control handling, eight runs of `TestNativeBashPTY` and `TestNativeShellPTY` per shell passed with native full histories. Linux amd64, two Go threads, 80×24 resized to 116×32, fresh private homes. Median creation to observed prompt / `seq 5000` through marker at the attachment in ms: Bash 37.28 / 7.13, Zsh 28.11 / 10.50, Fish 65.05 / 28.34, sh 12.49 / 5.72. This is not browser paint. Different startup files or split OSCs can still trigger handoff. Differential checkpoints, responses, archive and split continuation tests passed against xterm.

### Reconnect soak and full-screen migration

Linux amd64, uncommitted candidate on `a75e333`, 2 CPUs / 512 MiB, four users, 16 Bash PTYs, 5,000 numbered rows, TXR3. All 600 one-second rounds (9,600 reconnects plus cold/warm/restored) passed with distinct echoes and full frame draining. A concurrent host race suite passed terminal, server, keeper and CLI; timings include contention. Across rounds the median / p95 / p99 / worst of the **per-round maxima** were 13.3 / 33.3 / 122.9 / 384.6 ms to viewport and 20.5 / 47.8 / 138.1 / 414.2 ms from input to echo. These are not individual connection percentiles. Median round medians were 5.7 and 10.3 ms.

Initial to post-soak late samples: 107 → 107 server descriptors, 60,588 → 62,356 KiB server RSS, 125,876 → 122,088 KiB group memory, group peak 156,568 KiB, no OOM kills. This interval shows no sustained descriptor accumulation, not a long-term leak guarantee. Linked home files stayed at 52 and grew from 6,484,430 to 6,503,693 logical bytes, but `/proc/PID/io` write_bytes increased by 804,327,424 bytes including waited workers. Repeated archive publication merits investigation; no `io.stat` device samples were available and this is not physical write volume. Detach 345 ms, restart plus four logins 1.60 s, restored round 36.5 ms.

`TUI=1 INTERRUPT=1 RAM=1024m` passed old → interrupted import → candidate → crash recovery → old rollback → candidate CLI re-exec. At all five active stages real micro and less retained foreground PID/start time and PTY identity, restored the alternate buffer, and responded to input. Fresh JSON snapshots after each input showed cumulative edits with no draft file on disk and successive pager rows. This checks compatibility emulation, not browser paint or native residency.

Combined `TUI=1 MEDIA=1 INTERRUPT=1 RAM=1024m` also passed all five stages, including XID, external clipboard owner and stereo packets. Use micro with `-clipboard internal` to isolate its draft: the first combined run saw duplicate xclip processes at initial setup, before any migration. The separate media probe still requires the original external owner.

### Conflicting metadata lease

`STORAGE_FAULT=1` on the same candidate also passed with a tmpfs write lease held by the synthetic metadata owner's filesystem UID. After SIGIO indicated a competing open, a new attachment and input completed before the four-second guard (input-to-echo 0.923 ms). The prior transcript stayed byte-identical through 5.5 s of contention. Fresh output reached disk 4.52 s after release without further input. ENOSPC and permission denial also recovered, then the original shell passed restart and another echo. Correction after checking the worker flags: the real nonblocking open fails with EAGAIN. This is not a blocked worker, slow physical write or EROFS mount.

### Rotation under storage pressure

On Linux amd64 `TestRetainedRotationFailure` reproduced a destructive failure: a 64 KiB soft file limit in an isolated test controller (after PTY creation) caused a partial memfd write at the 1 MiB rotation and the output reader stopped. With rotation failures separated from PTY failures, 15,000 dense rows completed, the unchanged base plus journal survived, and the checkpoint retried without further input. A second 60,000-row burst reached the 4 MiB ring’s backpressure threshold while the limit was reapplied. Lifting it resumed output, adoption kept the original PID and the final marker appeared once alongside fresh input. Passed twice normally and under race. This is a real EFBIG, not a simulation of OOM. Persistent failures intentionally backpressure rather than discard data.

The production build with rotation retry passed combined TUI/media migration including interrupted import, and eight 16-pass styled 5,000-row TXR3 terminals at 4 CPUs / 1 GiB. Detach 190 ms, restored round 34.7 ms, cgroup peak 255,176 KiB, no OOM kills. This dense run did not inject faults.

### Compiled snapshot metadata

Linux amd64, two Go threads, `go test ./internal/terminal -run '^$' -bench '^BenchmarkSnapshotPacked$' -benchtime=100x -count=3`. Medians immediately before and after replacing per-capture template decoding with immutable JSON fragments and per-screen dynamic fields (both native candidates, not a75e333):

| Screen | µs/op before → after | B/op before → after | allocations before → after |
|---|---:|---:|---:|
| Empty 80×24 | 299 → 11.6 | 81,553 → 19,706 | 1,561 → 17 |
| 80×5,000 | 540 → 620 | 491,861 → 427,868 | 1,565 → 19 |
| 240×2,000 | 555 → 647 | 571,388 → 501,578 | 1,683 → 19 |

Large captures still copy all detached packed rows. Allocations dropped but these short runs did not establish faster full-history capture; the 80-column result varied from 560 to 856 µs after. Empty recovery excludes process startup and network transfer. A temporary synthetic comparison obtained identical serialized envelope digests across widths 2–500 for checkpoint and viewer output, including custom colors and JSON-sensitive titles. `TestNativeMetadataIsolation` exercises concurrent reconstruction. Mixed-rendition differential checks separately caught a pinned xterm detail: RGB → indexed color preserves the unused middle bytes, including in erase attributes. The native parser now preserves them too.

### Packed block ring

Linux amd64, two Go threads, `go test ./internal/terminal -run '^$' -bench '^BenchmarkNativeScroll$' -benchtime=10x -count=3`. Medians comparing the preceding per-row native candidate to the block ring, not to Goja. Each fill starts fresh; scroll adds another 5,000 rows to a full ring. Capture includes a detached TXR1 payload. Host race tests overlapped; allocation counts are more informative than timing differences.

| 80×24 workload | Fill allocated bytes before → after | Fill allocations before → after | Scroll ms before → after | Packed capture ms before → after |
|---|---:|---:|---:|---:|
| 8 ASCII bytes | 1,139,257 → 177,808 | 5,019 → 424 | 1.34 → 0.96 | 0.182 → 0.051 |
| 79 ASCII bytes | 1,497,600 → 617,105 | 5,019 → 658 | 5.05 → 4.05 | 0.855 → 1.118 |
| 78 cells alternating red/green | 12,168,299 → 5,569,176 | 24,927 → 1,048 | 22.40 → 15.14 | 9.01 → 4.55 |

All steady scroll cases allocated zero bytes per operation. Naive slice growth in the first block prototype actually increased styled fill allocations to 16.57 MB; sizing after the first four rows and trimming oversized completed blocks reduced this. Pre-encoding the active rows before reserving the detached payload reduced alternating-style capture allocations from 8.84 MB to 4.03 MB by avoiding a second history-sized backing array. Dense capture did not show a consistent latency gain. This measures cumulative allocation, not resident memory. The row wire format, checkpoint and guardian protocol are unchanged.

The block candidate (36,844,800 bytes unstripped) passed interrupted old/new migration with media, micro and less, and the targeted race checks including four ring wraps and restoration. Four UIDs at 4 CPUs / 1 GiB with 128 numbered 5,000-line shells, TXR3: restored server PSS/private 101,754/97,668 KiB, guardian PSS 12,056 KiB, sealed bases 4,030 KiB and cgroup peak 496,988 KiB. Eight dense 16-pass shells: 63,376/63,152 KiB, guardian PSS 33,196 KiB, sealed bases 62,049 KiB, cgroup peak 238,416 KiB. Both passed without OOM kills. Host race tests overlapped: 128-shell detach and restart plus logins took 7.46 and 10.04 seconds, respectively; do not infer a speedup from these runs.

The block candidate also passed `tests/terminal-keeper.mjs` in Chromium against an isolated Docker root assembled from installed dependencies. Real htop and mc input, unsaved micro edits through save, shell environment and directory, xterm GUI identity and audio survived two Go kills, restart and same-build executable replacement. Offline final-terminal audio cleanup passed. The temporary runner omitted only raw screen dumps on failure, not assertions. This is separate from the independent old/new migration above.

Paired 128-session repeats (metadata-only candidate, block ring, block ring, metadata-only candidate; 4 CPUs, 1 GiB, four UIDs, TXR3, 5,000 numbered rows per shell) all completed without OOM kills. Restored settled server PSS was 166,386 / 92,561 / 99,193 / 165,787 KiB respectively, while sealed bases remained 4,030 KiB. Group lifetime peaks were 534,792 / 481,704 / 479,792 / 542,164 KiB. Detach varied from 2.57 to 13.20 s and restored rounds from 321 to 826 ms, with no consistent timing advantage across both pairs. These compare two native builds, not the original baseline.

### Shared immutable TXR3 prefixes

`BenchmarkNativeScroll` on Linux amd64, two Go threads, 100 iterations twice with other host tests running. Snapshot preparation only, not transmission. At 80×24 and 5,000 source rows, TXR1 vs TXR3 allocated about 78 vs 22 KB for short lines, 430 vs 24 KB for dense ASCII and 4,032 vs 120 KB for alternating red/green cells. Ignore timing differences under contention. TXR3 retains one bounded slice list plus the viewport rather than copying all history; its writer additionally reuses a 12 KiB chunk buffer. This shifts some allocation to later scrolls: the first wrap of each published block replaces its backing array. Stalled readers can still pin old blocks, charged by capacity until write completion or close. No wire change.

The concurrent rollover test and server chunked, progressive and single-frame tests passed twice under race. A real 5,000-row entropy PTY at 128 KiB/s passed through restart (restored 2.598 s, 413,026 recovery bytes and 340,261 incoming socket bytes). The separately built system suite passed against the shared-prefix executable in a disposable binary layout.

The shared-prefix candidate also passed the five-generation independent migration with media, TUI and interrupted import, and 128 real PTYs with 5,000 numbered rows per shell at 4 CPUs / 512 MiB. Restored echo round 504 ms; detach 3.09 s; late group current 373,012 KiB and peak 478,464 KiB with no OOM kills. This leaves less than 46 MiB of headroom in that run; not a general capacity guarantee.

### Native archive worker transport

`BenchmarkNativeArchiveBody`, 5,000 numbered 80-column rows, 20 iterations twice, two Go threads, competing host tests. JSON capture plus JSON request encoding: 6.10–6.32 ms and 2.08–2.60 MB allocated. Direct final UTF-8 body: 1.68–1.98 ms and 410,624 bytes in two allocations. This excludes worker startup, transfer, sync and rename. Both use the same pre-sized builder. Worker reads the declared bounded length and validates UTF-8 before publication. Test cases include short, malformed, oversized, empty and multi-line Unicode bodies. The private uncompressed output format and five-second publication policy are unchanged; removing JSON conversion does not by itself reduce disk writes.

The body build passed interrupted independent migration with media and TUIs. The first fault fixture hit EINTR while preallocating its synthetic fill file; repeating that same allocation on EINTR only preserved the explicit ENOSPC check. Full, write-denied and leased-metadata faults passed with echoes at 0.98 / 1.08 / 2.44 ms and quiet retries after 3.52 / 3.52 / 4.58 s respectively. FICLONE on two anonymous synthetic files in the local test-results filesystem returned operation not supported; do not assume reflinks are available for atomic transcript replacement.

Serial 60-round reconnect runs on the shared-prefix build then the body build (16 real 80×24 PTYs, 5,000 numbered rows, 2 CPUs / 512 MiB, TXR3, four UIDs, 960 fresh sockets each) passed. Initial-late → soak-late server CPU ticks 502 → 331 (deltas per run), whole-group CPU 18.52 → 13.41 seconds, accounted write bytes 85,635,072 → 84,393,984 and linked logical growth 1,985 → 1,983 bytes. No OOM kills. Host race tests overlapped; these are not isolated latency measurements. Accounted writes remained high as expected: 16 × 12 full periodic replacements of roughly 405 KB already require about 78 MB of logical writes before metadata. Targeted archive, adoption, replay and shared-history race checks passed.

The full internal and CLI race run on the shared-prefix revision passed. The root system run initially lacked the marked desktop fixture; audio, desktop and keeper packages all passed with that fixture provisioned. The standalone system suite was separately run with the candidate rather than relying on the checkout's existing binary. Chromium terminal archive and draft suites passed on the direct-body revision.

### Socket loss at natural exit

A GUI rerun reached ended status without showing the archive. A deterministic Chromium transport test held the last xterm callback, forwarded the real exit and immediately closed the socket without forwarding a later closed event. Before the fix the final archive assertion timed out after the other 24 checks passed. The socket now starts one archive fetch on close if an exit was received but its queued render was abandoned. All 25 transport checks and the complete GUI suite passed after rebuilding. A separate earlier minimize/restore timeout did not repeat; no causal link to the exit fix is established.

On the exit-handling build (36,851,792 bytes), default animated HTTPS audio still failed at 34.81 and 81.23 ms maximum silence. Restricting only receiver Chromium to two CPUs failed at 46.42 ms. Setting PULSE_LATENCY_MSEC only for the synthetic producer produced mixed results: 60 ms failed (45 ms silence), 80 ms passed (11.31 ms), 100 ms passed once and failed once (80 ms). Two other exploratory launches timed out before GUI connection and provided no continuity measurement. Do not select a global client latency override from these results or relax the 20 ms gate.

### Deployment delta

Linux amd64 Dockerfile-equivalent `CGO_ENABLED=1 go build -trimpath -ldflags='-s -w -X main.version=0.0.0'` from detached a75e333 and main with exit handling, same local compiler and linked system libraries. Stripped executable 28,508,408 → 28,643,032 bytes (+134,624, 0.47%). Docker import of only the final executable at `usr/local/lib/tuxee/tuxee` reported those same image byte sizes. Deterministic owner 0 / mtime 0 tar of `usr/` piped to `gzip -n -6` measured 10,797,896 → 10,857,065 bytes (+59,169). Both images removed. This measures the changed binary layer in isolation, not a fresh pull, complete registry build or arm64 result. The final base and package list are unchanged.

### Multiplexer continuity

`TUI=1 MEDIA=1 INTERRUPT=1 RAM=1024m`, independently built a75e333 and exit-handling candidate, Linux amd64. The minimal root initially lacked locale data and the tmux terminal disappeared before attachment. Importing the installed C.utf8 locale into the disposable image allowed all five generations to pass. The original tmux client retained foreground PID/start time and PTY; a raw Bash pane accumulated `PANE!` through `PANE01234!` across interrupted upgrade, crash recovery, rollback and CLI re-exec. Each new input was checked on a fresh alternate-screen snapshot. This verifies attached pane continuity, not explicit tmux detach/reattach. Micro, less, X11 clipboard, GUI and playback probes passed in the same run.

### Normal-line edits and compatibility costs

On the main candidate after exit handling, native ICH/DCH/ECH avoid constructing a full interpreter for ordinary prompt editing. A temporary Go overlay compared the same code with and without those three dispatch cases. Linux amd64, two Go threads, 80×24, 5,000 `abcdefghij` rows, five iterations three times; each iteration copies the parser and viewport descriptors, starts with a blank cursor row, shares untouched history, applies `\rprompt abcdef\x1b[3D\x1b[@g\x1b[P\x1b[X\x1b[6n`, requires row 24 column 12 and closes. Median 3.92 µs / 2,969 B vs 209 ms / 41.76 MB including a first interpreter transition. This is not a per-keystroke gain once already in the interpreter. Discarded a preliminary harness that reused partial parser state between iterations. A shifted orphan wide tail still requires handoff. Mixed rendition checks compare full checkpoints, replies, archive and wide boundaries with pinned xterm.

Serial `BenchmarkNative(Handoff|Retained)` on that revision, three iterations twice: 5,000 dense rows via JSON 1.69–1.90 s / 293–298 MB allocated vs typed transfer 150–198 ms / 41.65 MB. Dense retained checkpoint to buffer 24.1–28.1 ms / 19.88 MB vs streaming envelope to io.Discard 18.4–19.0 ms / 86–89 KB. These exclude PTY, network and memfd I/O. All native tests and targeted race tests passed, as did the independent five-generation TUI/media/interrupted-import run and Chromium keeper crash/restart/replacement suite.

### Steady input during detached output

`LIVE_LOAD=plain|rich VERSION=old|new RAM=1024m`, one serial run each on Linux amd64, two CPUs, a75e333 versus line-edit candidate. Two independent PAM accounts each send a new raw-mode key 20 ms after every confirmed `<key>` response on persistent sockets. A third PTY on the first account writes 256-row batches without a viewer, waiting for a real cursor report each batch. Plain uses 78 ASCII bytes plus CRLF; rich uses color, wide glyphs, combining text, emoji and an OSC 8 link per row. All four passed, no OOM kills. Host scheduling varied; 330–356 busy observations per socket. Eight-second windows plus producer startup and last query. Times are socket echo, not browser painting.

| Workload/build | Producer MB/s | Server CPU ticks / group CPU s | Same UID busy p50/p95/p99/max ms | Other UID busy p50/p95/p99/max ms | Group peak KiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| Plain old | 0.139 | 939 / 10.45 | 2.83/7.80/13.17/17.14 | 2.76/8.48/14.24/17.78 | 182784 |
| Plain new | 6.019 | 488 / 10.06 | 1.39/4.45/10.09/14.08 | 1.41/4.43/7.88/10.98 | 84820 |
| Rich old | 0.038 | 1038 / 11.28 | 2.29/7.41/16.74/18.77 | 2.34/8.58/15.47/21.66 | 325284 |
| Rich new | 0.033 | 1116 / 12.31 | 2.22/6.43/13.99/14.60 | 2.15/6.51/11.99/34.12 | 304660 |

Plain output improved about 43× including Bash, PTY, query replies and recurring checkpoint rotation. Rich output still uses the interpreter and both completed only 21 batches; no throughput improvement there. With the full race suite competing on the host a preliminary candidate plain run achieved only 1.026 MB/s and 74 ms worst echo. The full backend and CLI race suite passed on the line-edit revision.

### Large interpreter checkpoint adoption

The compatibility engine still needs the pinned xterm interpreter. On restore the original reader parsed every uint32 as a JS number and copied cells into initialized blank lines. The new reader splits canonical dense arrays from metadata, validates the exact decimal stream in Go into final typed arrays, and keeps normal metadata and structural validation. `BenchmarkInterpreterRestore`, Linux amd64, two Go threads, 80×24, 5,000 normal rows followed by combining text and a styled alternate screen, three iterations twice, including opening and closing an interpreter:

| Reader | ms | Allocated MB | Allocations |
| --- | ---: | ---: | ---: |
| Original JSON | 1529–1728 | 296.83 | 12,164,635–12,164,639 |
| Direct typed cells | 344–355 | 109.63–109.65 | 2,119,657–2,119,668 |

`RICH=1 INTERRUPT=1 RAM=1024m`, independently built a75e333, previous line-edit candidate and new reader. An exploratory unbatched run hit WebSocket EOF on the original baseline before upgrade; cause not established. The paired fixture sends the same rows from one Bash printf. Both completed the five generations with all checks including original combined cell, link, 5,000-row history and alternate screen. Startup plus two logins for first candidate adoption 2.50 → 1.30 s, after crash 2.79 → 1.67 s, CLI re-exec 4.26 → 2.58 s. Old rollback varied from 5.97 to 11.65 s; these single runs are noisy. Unchanged 5,169,567-byte JSON attachment still took 474–555 ms for candidate generations. This is a startup optimization, not a live rich-output or browser transfer improvement. The separate media/TUI/interrupted migration passed too.


### Interpreter link scrollback

The typed checkpoint revision (36,863,144-byte local unstripped executable) passed full backend and CLI race checks. Pinned xterm attaches three circular-list listeners per marker. Once a linked history fills, each new scroll calls every retained marker's trim listener. The Goja-only normal buffer now indexes absolute rows and disposes only markers on expired rows; snapshot capture checks marker ownership by set membership. Browser and alternate buffer still use stock markers.

`BenchmarkInterpreterLinks`, Linux amd64, two Go threads, 80×24, 5,120 rich rows to fill, then three 128-row batches with cursor queries. Before → indexed: 2,031 → 44 ms per batch, 22.95 → 5.84 MB allocated, 2,114,201 → 183,202 allocations. Full checkpoint with 5,023 retained links still cost 1,222 ms / 479 MB allocated versus 1,378 ms / 478 MB. These are cumulative allocations, not live memory.

`LIVE_LOAD=rich VERSION=new RAM=1024m`, 2 CPUs: 51 batches (809,472 bytes) in 8.34 s, 0.097 MB/s, versus 21 batches and 0.033 MB/s before. Same/other UID busy p95 echo 16.57/14.85 ms, maxima 42.13/39.95 ms, group peak 243,084 KiB, no OOM. Higher throughput did not improve concurrent echo tails in this run. Total bytes were below a 1 MiB rotation; the isolated benchmark covers full checkpoints separately.

### Keeping interpreter cells out of UTF-16 strings

The indexed build passed the independent rich interrupted migration, 25 Chromium transport checks and targeted Goja archive/marker race checks. An allocation-space profile of four rich checkpoint iterations plus setup attributed 491 MB of 2,083 MB to `unicode/utf16.decode` under Goja result conversion. A single combining character made the whole decimal payload use a Unicode string. The revised runtime supplies the same JSON envelope in three fragments and both detached row arrays to a synchronous Go encoder. The build reuses the callback with empty row lists. No change to v1 JSON or attachment negotiation.

Same `BenchmarkInterpreterLinks` on Linux amd64, Go 1.26.10, two threads, three iterations: 979 ms and 295.1 MB allocated per linked checkpoint vs 1,222 ms and 479.3 MB before. Scroll remained 42 ms per 128-row batch. This is still expensive; metadata and rich attribute handling remain in the interpreter and the full output is buffered. The revised encoder passed Node state checks, focused Go tests including the serialized byte limit, independent `RICH=1 INTERRUPT=1` migration and all 25 Chromium transport checks.

### Rich capture: attribute iteration and retained envelopes

Linux amd64, Go 1.26.10, `GOMAXPROCS=2`, `BenchmarkInterpreterLinks`, 3 iterations, three repeats except the previous direct build (one). MB allocated per operation, not resident memory. Setup fills 5,120 rich rows. Scroll batches still verify cursor reports; buffered checkpoints require 5,023 URI entries.

| Working tree | Buffered checkpoint ms / MB | Retained envelope to discard ms / MB | Scroll 128 rows ms |
| --- | ---: | ---: | ---: |
| Direct fragments | 979 / 295.1 | not measured | 42 |
| Indexed attribute keys | 789–861 / 211.6 | 840–861 / 212.4–223.6 | 48–66 |
| Reused column regexp + batched rows | 820–841 / 191.4–191.5 | 764–819 / 173.1 | 40–62 |

Keep the indexed walks for lower allocations. No claim of faster scrolling. A six-checkpoint allocation profile including setup with indexed keys attributed 86 MB cumulatively to Goja regexp creation and 157 MB flat to bytes.growSlice. Reuse one non-global column regexp. Keep structural/text validation and reject `__proto__` before assignment. Export detached typed arrays and ordinary attributes synchronously. Encode groups of 64 rows after returning from the event loop, not into a writer reachable after an interpreter timeout. Retained state now uses the same engine-last v1 envelope as native state. This avoids re-marshalling the full interpreter checkpoint. It does **not** make total temporary memory constant: detached rows, metadata, attributes and the complete viewer payload still scale with history, and individual large combined strings can dominate a batch. There is no sealed byte reduction from batching itself.

Both iterations passed build, Node state, focused Go checks, `RICH=1 INTERRUPT=1 RAM=1024m` independent old/new/rollback migration and all 25 Chromium transport checks. The batched build also checks typed snapshot independence, special keys, multi-batch output equality with both envelope readers and injected ENOSPC. The 36,872,304-byte local unstripped executable is not a release-size measurement.

### Read-only mount during active output

Batched interpreter build, `STORAGE_FAULT=1 READONLY_HOME=1`, isolated Linux amd64 sandbox, two CPUs / 512 MiB. Remounting the existing writable home mount failed with EBUSY. A new bind of only the synthetic terminal directory on the 16 MiB container tmpfs succeeded; the fixture required a real EROFS on creation. This tests future path opens, not revocation of existing descriptors. No host mounts. Each fault preserved the previous `output.txt`, the quiet transcript caught up without another keystroke, the same shell answered after restart and its final output was published. Shared host load; not a latency comparison.

| Fault | PTY echo ms | Archive retry s after release (100 ms polling) |
| --- | ---: | ---: |
| Full tmpfs | 1.13 | 3.52 |
| Directory mode 0500 | 1.27 | 3.42 |
| Read-only bind | 1.12 | 3.52 |
| 5.5 s lease conflict | 1.15 | 4.52 |

### Sustained rich output with real checkpoint rotations

`LIVE_LOAD=rich LIVE_SECONDS=60 RAM=1024m`, two CPUs on Linux amd64. One detached producer plus two interactive sockets, eight idle seconds then sixty busy. Same 256-row cursor-report fences as above. One run each; some concurrent host fixture activity during baseline. Checkpoint samples are unique memfd inodes including the initial base, not an exact commit counter.

| Build | Batches / MB/s | Checkpoint inodes / final producer sealed KiB | Server CPU ticks / group CPU s | Server PSS/private KiB after | Group peak KiB | Same/other UID echo p95 ms | Same/other max ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| a75e333 | 33 / 0.0084 | 1 / 31 | 7036 / 76.41 | 367273/366792 | 401116 | 6.12/5.94 | 136.51/143.52 |
| Batched rows | 417 / 0.1098 | 7 / 6340 | 7513 / 81.87 | 220705/220212 | 341936 | 9.37/9.52 | 36.08/33.88 |

No OOMs. About 13× the rich throughput with lower maxima but **higher p95** and slightly higher total CPU. Only the candidate produced enough to exercise repeated 1 MiB rotations. Final PSS is not idle or post-GC. Both rich throughput and memory remain far from the normal native path. Accounted server writes grew 2.47 → 5.59 MB over the windows, not a physical disk measure.

### Detaching OSC 8 link data once

On top of batched rows, copy xterm 6 scalar link fields and marker positions once, without a second full JSON encode/decode of the link list. Omit undefined optional fields, keep JSON copy for nonstandard data, still validate every link. Same benchmark flags as the indexed-key comparison. Buffered 805–925 ms / 174.5 MB, retained 727–785 ms / 156.1 MB, both about 2.87 million allocations per checkpoint. Scroll 52–82 ms. Keep for the consistent allocation reduction, not a demonstrated buffered time improvement. Node checks cover shared/anonymous IDs, nested metadata independence and marker differential; focused Go, interrupted rich migration and separate interrupted TUI/media migration passed. `new-scalar` is the uncommitted Linux amd64 executable (36,872,304 bytes, same file size as the preceding build).

Scalar-link build deployment recheck, same Linux amd64 release flags and binary-only Docker import method as above: a75e333 → candidate 28,508,408 → 28,659,416 bytes (+151,008, 0.53%), deterministic gzipped tar 10,797,896 → 10,864,914 (+67,018). Removed both imports. Not a complete Docker image comparison.


### Isolating periodic publication from creation

On Linux amd64, two CPUs, 512 MiB, the original lease fixture actually returned EAGAIN because terminal metadata uses O_NONBLOCK. Unnamed creation during that fault took 77–89 ms on the scalar build. A permission-event fanotify probe was denied (EPERM) in the sandbox. Instead pin and stop the actual synthetic credential-dropped worker with a pidfd for 2.5 s. This isolates worker latency, not disk throughput. In an exploratory run after the lease probe, same-UID attachment and echo still took 3 ms, but unnamed creation (including inventory and pruning) waited 2,562 ms. Separating periodic publication by session and omitting redundant registered guardian metadata opens reduced that sample to 106 ms with 10 ms through attachment and echo. One sample each; shared host, not tail estimates. Both passed eventual publication and restart. The repeatable probe now runs before the lease with only one terminal initially, and rejects creation taking two seconds or more.

The account still admits one periodic worker, independent of foreground operations. Same-session foreground archive, draft or history work can still wait for it while holding the foreground lock. A stall affecting settings, unknown archives or an entire filesystem can still delay creation. No in-place updates, metadata bypass for unregistered terminals or changes to retention.

`new-ordered` repeat with the one-terminal probe and verified read-only bind passed. Worker-stop attachment plus echo 6.60 ms (echo 2.55 ms), unnamed creation 127 ms; lease conflict creation 133 ms. Full, directory denial, read-only and lease echoes 1.50 / 1.02 / 1.01 / 3.55 ms; publication within 3.43 / 3.52 / 3.52 / 4.52 s after release. These are individual observations, not deadlines.

### Charging rich rows during validation

Disposable Go embed overlay on the ordered build, Linux amd64, `GOMAXPROCS=2 go test ./internal/terminal -run '^$' -bench '^BenchmarkInterpreterLinks$' -benchtime=2x -count=2`, variant first; concurrent host tests. Replace the second recursive walk of local typed rows with exact node and combined-text accounting during attribute checks. The prototype recognized rows by a typed data property; use identity of the two known local arrays instead in production. External rows including typed restore inputs still receive the generic walk. No checkpoint format or history budget change.

| Capture | Ordered ms / allocated MB | Probe ms / allocated MB |
| --- | ---: | ---: |
| Buffered | 746–763 / 174.4–174.7 | 573–606 / 143.8 |
| Retained to discard | 761–774 / 156.2 | 549–573 / 125.2–125.3 |

Allocations per checkpoint about 2.87 → 2.25 million. This does not reduce the per-row copy, link validation or interpreter storage.

Production array-identity implementation (`new-charge`), same flags and competing host activity: buffered 515–579 ms / 143.2 MB, retained 482–539 ms / 124.7–124.8 MB, both about 2.21 million allocations. Scroll 43–46 ms per 128 rows. Node, build, i18n and focused Go checks passed. Interrupted rich and TUI/media migrations passed separately. The three candidate rich attachments in the migration fixture took 237, 300 and 271 ms for 5,169,567 bytes, versus 602 ms on original rollback; these are individual socket samples, not browser measurements.

### Charging standard OSC 8 entries during capture

Same Linux amd64 overlay method and benchmark flags, competing host tests. Count standard links, optional fields, marker positions and text during scalar copy. If any entry has a nonstandard shape or a non-integer position or ID, validate the entire detached link array with the original generic walker. No shortcut on external data. Node checks cover over-budget URI, fractional ID and nested forbidden metadata. Buffered 647–693 ms / 132.2–132.5 MB vs 760–773 ms / 143.2–143.4 MB, retained 537–575 ms / 113.8–114.0 MB vs 584–614 ms / 124.7–124.8 MB for row-only charging. About 2.00 vs 2.21 million allocations. Host noise is substantial; the allocation difference is more repeatable than timing.

### Integrated scale recheck after capture and publication changes

Uncommitted `new-links2` versus detached a75e333, Linux amd64, 4 CPUs, four UIDs, 80×24, up to eight concurrent viewers, TXR3 where supported. One run each; browser and race tests overlapped. Idle and dense use 1 GiB, numbered uses 512 MiB. Server PSS/private is the last post-restart PSS sample, not the group peak. Group CPU is the difference over the final ~5 seconds, including fixture activity. All passed, zero observed OOM kills.

| Workload | Cold / warm / restored ms | Detach / restart + logins s | Server PSS / private KiB | Guardian PSS / sealed KiB | Group peak KiB / late CPU ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Idle 128 old | 804 / 719 / 877 | 4.39 / 8.69 | 673614 / 673532 | 4896 / 4043 | 948784 / 122 |
| Idle 128 new | 354 / 547 / 493 | 1.34 / 4.42 | 55428 / 51032 | 4888 / 4043 | 255256 / 103 |
| Numbered 128 × 5000 new | 1429 / 1646 / 1049 | 4.91 / 4.88 | 105432 / 101744 | 12012 / 4030 | 465664 / 107 |
| Dense 8 × 5000 × 16 passes new | 61 / 56 / 57 | 0.21 / 1.61 | 56909 / 56692 | 33212 / 62049 | 217780 / 16 |

Idle 128 restored server PSS fell 12.2×; cold wire bytes only 404096 → 355840. Restored idle viewport median/p95 7.8/16.7 ms, echo 15.2/28.8 ms on candidate. Numbered restored viewport 13.7/47.5 ms, echo 27.5/53.3 ms. Group peak on numbered was 89% of the limit; dense rotation still retains ~7.6 MiB per sealed base, not equivalent to idle or short journals.

32 recovering numbered terminals, 32 KiB/s per viewer, same machine and 1 GiB limit: idle / recovering / all ACKs withheld, HTTP creation through echo 111 / 128 / 109 ms on a participating UID, 106 / 127 / 117 ms on another UID. During both recovering probes the arrival count went from 0 to 32. All viewers recovered after release. Single samples, not a latency bound.

### Ordered PTY mutations

The blocked raw PTY regression on `new-links2` source received `resize-ack` before the heartbeat while an earlier 64 KiB write still waited for a reader. The first FIFO build (`new-fifo`) passed three race repetitions with the gate closed until pong, then input ACK before resize ACK. The original socket reader could also apply a later take-control before dispatching earlier data. Serialize mutations per view, not across viewers. Keep ACK/heartbeat independent of stdin. Validate geometry before queueing as well as at execution; the input and control windows are separately bounded so one legitimate resize does not consume an input slot.

`new-fifo` passed separate interrupted rich and TUI/media upgrades and the storage fault run (2 CPUs, 512 MiB for storage). With the worker stopped, attachment through echo 5 ms, unnamed creation 120 ms. ENOSPC, permission denial and read-only mount retried without input in 3.42–3.53 s.

Same Go benchmark flags as above, production capture code, two observations per mode. Full-history interpreter 128-row scroll 44–60 ms, buffered 539–591 ms / 132.3–132.5 MB, retained 545–642 ms / 114.0 MB. Dense native 80×5000 buffered 26–31 ms / 19.88 MB, retained to discard 19–22 ms / 86 KB. Contiguous TXR1 capture 85–251 µs / 430 KB at 80×5000 and 65–231 µs / 508 KB at 240×2000. Those captures exclude network and browser costs and are not TXR3 interleaving measurements.

### Constrained Chromium recovery window

Linux amd64, five serial fresh mounts per combination, 128 KiB/s per downstream connection, 100×24 viewport, version-matched a75e333, ordered build with two outstanding chunks, and two disposable scalar variants (four always or two until cumulative ACK ≥3 then four). `ENTROPY=1` seeds 5,000 deterministic 78-column rows using `cat`; numbered uses short rows. Values are median ms since mount except paired echo minus ready. Near-bottom is a seeded row ten above the viewport at an ACK, not physical paint. Competing Docker and Go checks. Different builds also include unrelated archive changes; small deltas are not significant.

| Content / RTT | Window | Ready | Visible | DOM echo | Echo − ready | Near-bottom |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Entropy 200 | original | 6537 | 6597 | 6787 | 250 | 6537 |
| | 2 | 1110 | 1132 | 1478 | 376 | 5817 |
| | 4 | 1119 | 1143 | 1673 | 523 | 3705 |
| | 2 → 4 | 1078 | 1099 | 1473 | 380 | 3805 |
| Entropy 100 | original | 6262 | 6397 | 6437 | 156 | 6262 |
| | 2 | 672 | 684 | 938 | 269 | 3638 |
| | 4 | 717 | 743 | 1147 | 430 | 3150 |
| | 2 → 4 | 671 | 685 | 949 | 275 | 3137 |
| Numbered 200 | original | 1862 | 1925 | 2106 | 263 | 1862 |
| | 2 | 987 | 1003 | 1258 | 269 | 1665 |
| | 4 | 1024 | 1052 | 1342 | 304 | 1481 |
| | 2 → 4 | 988 | 1002 | 1256 | 264 | 1488 |

Entropy at 200 ms, original vs two: median JS heap delta before final forced GC 9.86 → 3.41 MB, settled 2.41 → 2.49 MB, task time 607 → 584 ms. Earlier interaction, not a steady-state memory win. Four always also violates the two-chunk withheld-ACK test. The ramp avoids the first-key penalty but might queue more history ahead of later input.

A further disposable variation sent input on the first rendered sequence ≥5 instead of sequence 1. Three entropy mounts per condition, 200 ms RTT. With two chunks vs ramped four, median key→DOM echo 338 vs 306 ms at 128 KiB/s but **608 vs 1166 ms at 32 KiB/s**. At 32 KiB/s the near-bottom times were 10.86 vs 10.69 s. Keep two: the ramp saves about two seconds of high-entropy history at 128 KiB/s but adds roughly half a second of interaction delay on the slower link. No window negotiation or new protocol version.

### Final differential and sustained controls

Linux amd64, uncommitted `new-admit` (FIFO plus validation before queueing), two CPU Docker quota and 1 GiB, `LIVE_SECONDS=60` with host checks running. Both passed. Plain producer 344,965,120 bytes in 60.10 s (5.74 MB/s), 61 distinct sampled checkpoints, busy same/other UID echo p95 7.42/8.48 ms, max 48/99 ms, group peak 90,600 KiB. Rich producer 5,126,656 bytes in 60.33 s (0.085 MB/s vs 0.0084 in earlier original run), five sampled checkpoints, same/other p95 15.21/13.65 ms, max 47/60 ms, peak 314,968 KiB. This confirms a tail cost versus original under sustained rich load. An interrupted migration attempt reset during the original, pre-upgrade history stage; no attribution to a particular cause.

A disposable randomized differential found an erase-background mismatch at 6×1. On a never-written row `CSI 2 P` filled the cursor cells instead of exposing colored blanks at the right margin. Fixed in `new-margin`, covered by `TestNativeMixedRendition`. Repeated differential with 320 deterministic seeds, 2–20 columns, 1–6 starting rows, up to 48 batches per seed through first handoff. Compared full checkpoint, archive and replies after edits, erasure, styling, wide characters, tabs and resizes against pinned xterm. Passed. Not exhaustive fuzzing.

`new-margin` passed the separate rich and TUI/media interrupted migrations and read-only/full/permission/stopped-worker/lease storage run. Worker blocked: attachment and echo 2.81 ms, same-UID creation 87.24 ms. Release flags and import method as above: 28,508,408 → 28,663,512 bytes (+155,104, 0.54%), gzipped tar 10,797,896 → 10,866,264 (+68,368). Both temporary binary-only images removed.

### Final reconnect and transport checks

`new-links2`, 16 numbered histories × 5,000 rows, four UIDs, TXR3, two CPUs / 512 MiB. All 600 rounds (9,600 fresh connections with distinct input), detach (1.052 s) and restored round (64 ms) passed. Initial-late → soak-late: 107 → 107 server descriptors, 52 → 52 linked files, 6,484,430 → 6,503,696 logical bytes, 6,635,520 → 6,701,056 allocated. Server RSS 49,504 → 60,184 KiB; server CPU ticks 107 → 3,475, waited children 186 → 3,599. Group peak 127,064 → 127,484 KiB, then 135,144 KiB after restart, zero OOM kills. Stable file counts do not imply low write traffic: accounted write bytes rose from 7,516,160 to 811,847,680 with periodic atomic fixed-column transcript replacement. Not a physical disk measurement or proof of leak freedom.

`new-margin`, Linux amd64, `TUXEE_TERMINAL_BENCHMARK=1 GOMAXPROCS=2 go test ./internal/server -run '^Test(ConcurrentTerminalRecovery|TerminalThroughput)$' -count=3 -v`: passed with 32 withheld snapshots. 256 KiB output took 22.8–34.5 ms without ACK delay vs 32.2–37.0 ms with 25 ms delay.

### Final numbered-history matrix

`new-margin` over a75e333, TXR3, Docker Linux amd64, up to four UIDs and eight concurrent viewers. One run per shape, overlapping host tests. Restored round starts after restart and login and includes fresh echo and full history; viewport/echo p95 are per connection, not browser timings. Network bytes cover recovery including upgrade and possible interleaved output. Last sampled server and guardian PSS exclude shells; group peak includes the full fixture. All passed, zero observed OOM kills.

| Terminals × columns × rows | CPUs / MiB | Restored round ms | Viewport / echo p95 ms | Network bytes | Server PSS / private KiB | Guardian PSS KiB | Group peak KiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 × 80 × 5000 | 1 / 256 | 8.7 | 1.4 / 5.8 | 13415 | 48612 / 47696 | 140 | 78900 |
| 4 × 160 × 5000 | 1 / 256 | 20.4 | 5.5 / 16.2 | 36820 | 49617 / 49236 | 444 | 98620 |
| 8 × 240 × 5000 | 2 / 512 | 18.7 | 7.6 / 15.2 | 56956 | 48751 / 48532 | 776 | 99520 |
| 16 × 500 × 1200 | 4 / 1024 | 53.4 | 13.6 / 26.3 | 80352 | 54796 / 54684 | 880 | 124296 |
| 32 × 80 × 5000 | 2 / 512 | 165.8 | 24.4 / 39.1 | 431337 | 51815 / 46272 | 3056 | 168132 |
| 64 × 80 × 5000 | 4 / 512 | 215.1 | 18.3 / 22.3 | 861771 | 67134 / 67104 | 5984 | 270248 |
| 128 × 80 × 5000 | 4 / 512 | 483.8 | 18.9 / 30.4 | 1722961 | 105930 / 105916 | 12080 | 464696 |

### Persistence choices after the soak

Linux amd64, synthetic files only, local `test-results` filesystem. To model fixed-column `output.txt`, create 5,000 numbered 80-byte ASCII rows plus LF. For 32 replacements per method, write a new private sibling, fsync, rename, verify every byte. Drop 81 bytes and append one line, or change only the last line (aligned source offset 0). Median µs including fsync/rename, excluding verification: full write 3,279, userspace pread+write 5,153, `copy_file_range`+tail 3,176 (last-line-only 2,801). **Every method incurred 12,976,128 accounted write bytes** via `/proc/self/io`, not physical I/O. Single run, no directory sync, no permission-worker or PTY costs. This is complementary to the real 600-round test, not a filesystem-independent ranking.

Keep atomic whole transcripts. The old file is user-writable and cannot be trusted as an authoritative prefix; validating then copying a mutable inode also races edits. A dirty-row patch in place breaks atomic rollback. A private delta chain would need its own crash-consistent index, retention, validation and materialization for old readers; it cannot substitute for either the flat padded transcript or the sealed v1 JSON expected by a75e333. Keep immutable block reuse for live native recovery, and incremental base plus bounded consumed journal only where query-safe. No new state spill. For rich screens, a bare viewport without historical marker ownership, links and reflow state is not an equivalent xterm checkpoint. Keep the validated JSON fallback rather than silently presenting an incomplete projection. The compatibility path does **not** meet native preparation or bounded-temporary targets.

### Display, recovery and pressure follow-up

Initial `new-margin` system run failed `TestRepeatedDisplayStartup` at cycle 39 with Xvnc reporting an occupied listener. 197 on-disk X socket paths in the random private range at inspection, not proof of which process owned the collision. `new-slots` skips occupied sockets and locks before launch, never unlinks them, and leaves arbitration to Xvnc. Concurrent claims can still collide. The complete isolated system and race suites passed with this source. In Chromium, the first minimized-label comparison failed after keyboard overflow selection. The fixture had captured the active element as soon as VNC connected, before verifying the selected XID. Waiting for that exact active XID passed on rerun; no focus or label assertion removed.

`new-slots` passed interrupted TUI/media and rich migrations, storage faults including EROFS (stopped worker attachment through echo 3.70 ms, creation 94 ms), and 8 dense histories × 16 passes (62,049 KiB sealed, 224,044 KiB group peak, no OOM). Creation through echo with 32 TXR3 histories paced at 32 KiB/s, 4 CPUs / 1 GiB, same/other UID ms: idle 104/114, during transfer 126/127, all ACKs withheld 110/112. Single overlapping runs.

`RICH=1 RICH_VIEWER=1 INTERRUPT=1 RAM=1024m`, two CPUs. The new constrained interpreter viewer exposed an EOF twice on `new-slots` (timed run 3,478,114 bytes after 46.89 s). A native ping scheduled at 20 s has only five seconds to acquire the WebSocket frame writer and eight seconds overall; it cannot overtake the multi-megabyte JSON message. `new-ping` gates native ping startup on the initial render ACK for large single frames, or the second ACK for TXR2. The two-minute recovery deadlines remain in force. Small snapshots and normal TXR3 chunks do not wait on history ACKs. Tradeoff: a half-open viewer with a large pending frame can occupy its bounded recovery slot longer; the capture permit itself is released before writing.

The identical constrained read now completed (5,170,187 socket bytes including upgrade, 68.32 s), then the same rich process answered and survived SIGKILL, rollback and re-exec. Creation through echo for the participating / other UID: 90/101 ms idle, 84/93 ms unread, 91/92 ms withholding ACK. Group current KiB 183,964 → 198,164 → 201,392, cumulative peak 305,320, no OOM. Includes six newly created shells, clients and cache. No claim of early rich viewport. `TestTerminalRecoveryKeepalive`, blocked-history input, nonce probes and chunked recovery passed twice under the race detector.

### Release-check pairs

Linux amd64, Go 1.26.10, Chromium 156.0.8078.73, a75e333 vs uncommitted `new-releasecheck` (byte-identical rebuild of `new-ping`). `check:i18n`, frontend build, guardian make, terminal state, real system Go suite (disposable layout including rebuilt executable) and internal/CLI race suite passed. Chromium passed all 25 transport checks, metrics, latency, drafts and archives. Latency pairs in ms for 0/100/200/400 ms simulated RTT: 8,9 / 115,129 / 220,223 / 412,427. Pre-keepalive `new-slots` also passed the real Docker keeper four-cycle check, GUI selection, clipboard, HTTP audio and mixed HTTP/HTTPS two-instance restart. The mixed check invoked inside the system wrapper used an earlier build, not evidence for the final executable.

Five fresh version-matched mounts each, `ENTROPY=1 RTT_MS=200 DOWN_KIB=128`, 100×24, 5,000 rows. Median ms from mount: ready 6,839 → 1,137; visible 6,923 → 1,162; DOM echo 7,142 → 1,531; row 100 present 6,839 → 1,439; near-bottom row 6,839 → 5,878. Paired echo minus ready regressed 303 → 378 ms. Median browser task/script ms 1,033/204 → 701/106; sampled JS heap bytes 9,452,216 → 3,410,944, settled 2,414,948 → 2,490,800. These are DOM and ACK observations, not paint guarantees, peak memory or a WAN trace.

Stripped trimpath 0.0.0 executable and Docker binary-only import each 28,508,408 → 28,667,608 bytes (+0.56%); gzip -6 normalized tar 10,797,896 → 10,867,047 (+0.64%). Not full release images or registry transfer sizes.

Docker, 2 CPUs / 1 GiB, detached writer with 256-row reply fences and two simultaneous interactive sockets, 60 s busy each (original then candidate, one run each). Plain 0.136 → 6.136 MB/s, sampled checkpoint inodes 8 → 61, busy echo p95 same/other UID 10.30/10.55 → 4.57/4.69 ms, group peak 199,192 → 91,808 KiB. Rich 507,904 bytes in 61.13 s → 6,666,240 in 60.25 s, sampled inodes 1 → 7, busy echo p95 8.78/8.90 → 9.91/9.79 ms, peak 400,692 → 324,960 KiB. No OOM kills. Faster producer means more work, not fixed-load CPU measurements.

Docker, 4 CPUs / 1 GiB, 128 real PTYs, no seeded history. Restored settled server PSS/private KiB 709,558/709,540 → 60,166/60,152, guardians 4,880 → 4,832, group lifetime peak 933,028 → 252,524. Both servers accumulated 16 CPU ticks in the final five idle seconds. Detach 3.95 → 1.04 s, restored round 606 → 223 ms, network bytes 424,320 → 363,648. Candidate 128 × 5,000 numbered rows, 4 CPUs / 512 MiB: detach 1.34 s, restored round 255 ms, attach/echo p95 9.62/15.15 ms, 1,725,425 network bytes, settled server PSS/private 87,086/87,072 KiB, group peak 461,416 KiB. All passed without OOM kills. Independent interrupted migration with TUI and media passed again, including rollback and re-exec.

`BenchmarkInterpreterLinks`, 2 Go threads, 3 × 3 iterations: scroll 60–79 ms, checkpoint 563–686 ms and 132.3 MB allocated/op, retained 501–522 ms and 113.8–114.0 MB allocated/op. Combined profiles include setup: Goja VM run 62% cumulative CPU, substantial GC scanning, Goja base object `_put` 20% flat allocated bytes, slice growth and object export about 7% each. These remain large interpreter costs, not the native path or retained live heap.

Final Chromium checks passed GUI, GUI clipboard, HTTP audio, HTTPS audio and two isolated mixed HTTP/HTTPS instances with CLI restart and shell continuity. The animated HTTPS run with the default generator passed the unchanged <20 ms gate at 11.60 ms (zero incoming position holes, two packets with >240 consecutive zero left samples). A control changing only the remote Chromium generator to `--audio-buffer-size=4096` passed at 0.021 ms (0/0). Repeating the same instrumented default fixture on the original a75e333 executable failed at 58.02 ms (3/9). `new-slots` had failed at 46.42 ms (3/16), then passed buffered at 0.021 ms (0/0). **Default continuity is intermittent**; the final pass does not resolve source discontinuities or establish a change due to terminal transport. Neither production audio buffering nor the test limit changed.

Layout and full Chromium window-state suites passed after correcting stale fixtures. The Node imports required the Fast mode document attribute, hidden virtual lists load a count without rendering rows, and minimizing between equal-sized neighbors expands the terminal through the freed cell **and** the remaining empty grid (3×2 rather than 2×1). Both layout checks now assert the latter geometry. No production layout changes. Browser fixture results are automated checks, not visual inspection of screenshots.

Scope: not a release certification. No arm64, official multi-architecture Docker builder/publication, physical device, public-network or live systemd verification. No Zig/libghostty runtime comparison. Only the installed applications and synthetic workloads explicitly recorded above were tested. Keep the compatibility interpreter and existing guardian protocol; neither uniform low temporary memory on rich histories nor consistently gapless animated HTTPS playback is demonstrated.
