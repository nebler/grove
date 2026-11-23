# Benchmarks

What grove costs against plain git on the same machine, and against Cloudflare Artifacts' published
figures. `scripts/bench.sh` reruns all of it; [docs/perf.md](perf.md) is the history, with every run since the first.

## The figures

| | grove | plain git | Cloudflare Artifacts |
|---|---|---|---|
| workerd: push | 18.0 s [4] | 8.7 s [r] | 27 s [cf]; refused as one push, 130 s in 8 [h] |
| workerd: clone | 6.5 s [4] | 6.5 s [r] | 8 s [cf]; 100 s [h] |
| workerd: clone after 45 s asleep | 7.1 s [4] | no such state | |
| workerd: memory | 524 MiB, the process after the push [4] | | 40 MB peak [cf] |
| express: push | 2.5 s [4] | 1.0 s [2] | 17.0 s [h] |
| express: clone, awake / asleep | 0.71 / 0.94 s [4] | 0.64 s [2] | 4.6 s [h] |
| express: 10 clones at once | 3.9 s [4] | 3.0 s [2] | 35.0 s [h] |
| push of one small commit | 118 ms [r] | 69 ms [r] | 294 ms [h] |
| fetch of one new commit | 138 ms [r] | 60 ms [r] | 1,619 ms [h] |
| ls-remote | 86 ms [r] | 39 ms [r] | 293 ms [h] |
| fork: the server's time / the call | 146 ms [r] / 239 ms [1] | no equivalent | 6.4 s, the call [h] |

- **[4]** docs/perf.md, "After step 4 of the storage redesign": 2026-11-23, commit `e4e2913`. **[2]**, **[1]**: "After step 2" (`50417b2`) and "After step 1" (`25b53a7`), the same day. **[r]**: "The rerun", 2026-11-22, `a6f997d`, before the storage redesign; grove's small operations have not been measured on the server since.
- Machine: a VPS with 4 vCPU (arm64) and 8 GB. grove ran in a Podman container limited to 3 GiB with its own Rivet engine and test hooks off; plain git is `git-http-backend` under lighttpd in a container on the same VPS; the client is on the same VPS, over loopback. Medians: express's whole push of 3 runs, its clones and small operations of 5, its asleep and concurrent clones of 2; workerd's push of 1, its clones of 3, its asleep clone of 1.
- **[h]**: Cloudflare Artifacts measured with `scripts/bench-artifacts.sh` on 2026-11-22 from the same VPS over the internet (TCP connect 16 ms, TLS ready 44 ms, first byte 73 ms, medians of 5); medians of 5 runs, 3 for the clones at once and workerd's clone. workerd's 4 clones at once all failed there, and its 3 forks failed.
- **[cf]**: Cloudflare's published figures, from Dillon Mulroy's talk at Cloudflare Connect, 2026-10-22; their method is not published.
- workerd is cloudflare/workerd's `main` (132,563 objects in a clone). It is over grove's default limits, which are Cloudflare's; its figures come from a grove with the three test limits below raised.

The figures were measured by the earlier copies of these scripts, with the arguments bench.sh now
uses by default; bench.sh also measures plain git on workerd, which step 4 did not. On the step 4
server, the same run is:

```sh
export GROVE_HOST=root@<server> GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 GROVE_TEST_HOOKS=0
GROVE_MEMORY=3g GROVE_TEST_MAX_PUSH_BYTES=134217728 GROVE_TEST_MAX_OBJECTS=250000 GROVE_TEST_MAX_INFLATED_BYTES=8589934592 scripts/dev.sh restart
scripts/dev.sh sh 'BENCH_SOURCES=/root/grove-work scripts/bench.sh'
```

On a laptop, from a checkout with Docker or Podman:

```sh
GROVE_TEST_MAX_PUSH_BYTES=134217728 GROVE_TEST_MAX_OBJECTS=250000 GROVE_TEST_MAX_INFLATED_BYTES=8589934592 scripts/quickstart.sh up
scripts/bench.sh --plan     # what it creates, the disk and memory it needs, how long it takes
scripts/bench.sh            # all four parts; or name some: git sessions forks cloudflare
```

bench.sh checks free disk and memory and grove's limits before it starts, deletes the repositories
it makes, removes the plain git container, and writes `summary.md` with the date, grove's revision,
the machine, the command and each part's table. `BENCH_SMOKE=1` runs one of everything in a few
minutes, figures not to quote. The test limits are read only when grove starts and are logged; with
them a push reserves 305 MiB of the 3 GiB admission budget instead of 280, and ten pushes still fit
at once, so the parts on express measure the same paths.

## The four parts

### cloudflare: the operations Cloudflare published

workerd pushed whole to an empty repository, cloned awake and after 45 s asleep, 4 clones at once,
memory sampled through the push, the same on plain git (`scripts/perf.sh` on workerd).

| workerd | grove | plain git | Cloudflare, published |
|---|---|---|---|
| push | 18,043 ms [4] | 8,689 ms [r] | 27 s |
| clone, awake / asleep | 6.5 / 7.1 s [4] | 6,493 ms [r] | 8 s |
| 4 clones at once | 17,561 ms [2] | 15,127 ms [r] | |
| 4 clones at once: peak memory of the container | 970 MiB [2] | 16 MiB [r] | |
| the process after the push | 524 MiB [4] | | 40 MB peak |
| disk: grove's data dir growth, git's bare repository | 266 MiB [2] | 73 MiB [r] | |

What it does not show: a network. grove and git are measured over loopback, and Cloudflare's 27 s
and 8 s from a place and with a method it has not published. It is one push (n=1) and one repository.
The peak memory during grove's push was not sampled before bench.sh; the next run records it.

### sessions: session churn

400 agent sessions, 8 at once. Each makes a repository, pushes 15 small commits one at a time, and
clones it fresh after every 5th push (`scripts/sessions.sh churn`).

| | grove |
|---|---|
| a session's small push, p50 / p99 | 266 / 397 ms [4] |
| a session's clone, p50 | 235 ms [4] |
| disk a session | 222 KiB [4] |
| failed operations | none [2] |

What it does not show: thousands of sessions at once, or a network. The files are a few KiB. The disk
figure is the engine's data dir, and when the engine compacts moves it more than grove does: two runs
of the same code measured 373 and 222 KiB a session [4].

### forks: fork fan-out

express pushed once, forked 300 times 8 at once, one commit pushed to 50 of the forks, one fork
cloned (`scripts/sessions.sh forks`).

| | grove |
|---|---|
| forks a second, 8 at once | 25 [4] |
| a fork's call, p50 / slowest | 239 / 950 ms [1] |
| disk a fork | 133 KiB [1] |
| clone of a fork | 1,157 ms [2] |

What it does not show: forks of forks. A fork is Rivet's copy-on-write actor fork, which copies
nothing when it is made, so the cost moves to the first reads through a chain of forks; past 16
levels a size-capped copy replaces it ([docs/rivet-notes.md](rivet-notes.md#forks-need-transition-retries-and-stop-at-depth-16)).
The first push to a fork was not recorded before bench.sh.

### git: grove against plain git

expressjs/express (32,576 objects, 9.9 MiB pack) pushed whole, cloned awake and asleep, 10 clones at
once, a small commit pushed and fetched, ls-remote and forks (`scripts/perf.sh` on express).

| express | grove | plain git |
|---|---|---|
| push, whole repository | 2,503 ms [4] | 1,005 ms [2] |
| clone, awake / asleep | 713 / 942 ms [4] | 643 ms [2] |
| 10 clones at once | 3.9 s [4] | 2,977 ms [2] |
| 10 clones at once: peak memory of the container | 531 MiB [2] | 21 MiB [2] |
| the process after a push | 290 MiB (step 3, `3bf0f85`) | |
| push of one small commit / fetch of it | 118 / 138 ms [r] | 69 / 60 ms [r] |

What it does not show: a network, or a git host's own server. Plain git here is `git-http-backend`,
the reference; GitHub's and Cloudflare's servers are not it. Its numbers move with the server's load,
which perf.sh logs.

## Read this before quoting

- **Artifacts is in beta**, and [h] was measured on one day, from one place, over the internet,
  while grove's figures are over loopback. Artifacts replicates and serves from Cloudflare's network;
  grove is one process and one engine on one machine, with no replication.
- **grove's memory is over 13 times Cloudflare's published 40 MB.** The process held 524 MiB after workerd's push
  and the container peaked at 970 MiB for 4 clones at once. 161 MiB of it is Node and RivetKit idle,
  and about 150 MiB is RivetKit's native memory, held per awake actor until it sleeps (docs/perf.md,
  "Where the memory is", 2026-11-18).
- **The engine is a process of its own,** in the same container: 60 MiB idle, 300 to 480 MiB once
  a repository is written and read, and it stays there when the actor sleeps (the same section). The
  container's figures include it; the process's do not. grove's disk is the engine's data dir:
  workerd's push grew it 266 MiB where git's bare repository is 73 MiB [2].
- **grove's small operations predate the storage redesign** [r]; bench.sh measures them again.
- **The workerd figures need three limits raised** (`GROVE_TEST_MAX_PUSH_BYTES`, `GROVE_TEST_MAX_OBJECTS`,
  `GROVE_TEST_MAX_INFLATED_BYTES`, read at start, for tests only). With Cloudflare's limits grove
  refuses workerd as Artifacts did.
