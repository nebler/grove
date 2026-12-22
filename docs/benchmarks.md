# Benchmarks

What grove costs against plain git on the same machine, and against Cloudflare Artifacts' published
figures. `scripts/bench.sh` runs the four workloads below; [docs/perf.md](perf.md) is the history.

## The figures

Every grove and plain-git figure below comes from one run of `scripts/bench.sh`, written from its
`summary.md` by `scripts/bench-page.sh <results directory>`; none is copied by hand.

- Run: 2026-12-11T12:37:58Z, grove at `afde0a4+`. grove's machine: 4 cpus aarch64, 7720 MiB, container limit 3072 MiB. Client: Linux aarch64, git version 2.53.0.
- Sources pushed: express: /root/grove-work/express, master at 43fca52d, 6186 commits, 32576 objects reachable, packs 10.80 MiB; workerd: /root/grove-work/workerd.git, main at ca34b08b7, 13891 commits, 132563 objects reachable, packs 94.28 MiB.
- Command: `GROVE_CONTAINER=grove-perf GROVE_PORT=8793 EXPRESS_REPO=/root/grove-work/express WORKERD_REPO=/root/grove-work/workerd.git scripts/bench.sh git sessions forks cloudflare`.
- The room check's estimate for it: 992 MiB of disk for work trees, 343 MiB beside grove's data, grove's container allowed 1091 MiB, the machine 401 MiB more.
- How each part started:
  - git: a fresh instance: container 24a59e0028d5796c9362da25604768a3b45abb72d612c7b96cc52a7d04819cb6 on volume grove-bench-20261211123757943516-git, both created by this run for this part, answering 8 s after it was created. At the start: container anon 168 MiB, grove process RSS 149 MiB, engine process RSS 55 MiB.
  - sessions: a fresh instance: container 0240c3997ab89ce37b4ed30031719a844006963792b6e7881740211ccbf4e154 on volume grove-bench-20261211123757943516-sessions, both created by this run for this part, answering 7 s after it was created. At the start: container anon 173 MiB, grove process RSS 152 MiB, engine process RSS 55 MiB.
  - forks: a fresh instance: container 497607339c4e88a769a691817d9d6f33e1c9e4c3b2bf901c9c9738e9cbcfc6e1 on volume grove-bench-20261211123757943516-forks, both created by this run for this part, answering 8 s after it was created. At the start: container anon 169 MiB, grove process RSS 146 MiB, engine process RSS 54 MiB.
  - cloudflare: a fresh instance: container 3aca48ad6467e6a446b7c35872dbd8e268691307c74ce5015f36248fd67f5ce0 on volume grove-bench-20261211123757943516-cloudflare, both created by this run for this part, answering 8 s after it was created. At the start: container anon 167 MiB, grove process RSS 149 MiB, engine process RSS 53 MiB.

| | grove | plain git | Cloudflare Artifacts, published [cf] |
|---|---|---|---|
| workerd: push, whole repository | 12.5 s | 8.6 s | 27 s |
| workerd: clone, awake | 6.5 s | 6.4 s | 8 s |
| workerd: clone after 45 s idle | 6.8 s | no such state | |
| workerd: container anon at the part's start | 167 MiB | | |
| workerd: container anon peak during the push | 561 MiB | 54 MiB | 40 MB peak, of what is not published |
| workerd: grove process RSS at the part's start / 5 s after the push | 149 MiB / 323 MiB | | |
| workerd: engine process RSS at the part's start / 5 s after the push | 53 MiB / 184 MiB | | |
| express: push, whole repository | 1956 ms | 970 ms | |
| express: clone, awake / after 45 s idle | 646 ms / 806.5 ms | 637 ms | |
| express: 10 clones at once | 3362.5 ms | 2988.5 ms | |
| express: 10 clones at once, container anon peak | 345.5 MiB | 21 MiB | |
| express: push of one small commit / fetch of it | 73 ms / 71 ms | 63 ms / 57 ms | |
| express: ls-remote | 38 ms | 37 ms | |
| express: fork, the server's own time | 78 ms | no equivalent | |
| a session's small push, p50 / p99 | 149 / 258 ms | | |
| forks a second, 8 at once / a fork's call, p50 | 30 / 221 ms | | |

- Medians, of the runs each `table.md` counts: express's whole push 3, its awake clone 5, its idle clone 2, its 10 clones at once 2; workerd's push 1, its awake clone 3, its idle clone 1.
- **Memory, by what was measured.** *Container anon*: the anonymous memory in the container's cgroup (grove's process and its
  engine, or lighttpd and git); its peak is the largest of samples taken every 100 ms, so a spike shorter than that can be missed,
  and file-backed memory and page cache are not in it. *Process RSS*: the resident set of grove's Node process, or of the
  engine's process, read once at the part's start and once 5 s after the push.
- **Against Cloudflare's 40 MB.** grove's memory is far above Cloudflare's published figure: its container anon peak during workerd's push was
  561 MiB, and 5 s after the push grove's process held 323 MiB and the engine's 184 MiB; Cloudflare published a 40 MB
  peak whose scope it has not said. The two are given as they are, not as a ratio.
- **[cf]**: from Dillon Mulroy's talk at Cloudflare Connect, 2026-10-22, as reported to this project; neither the talk's method
  nor the commit of workerd it pushed is published, and the figures were not measured here.

The server run, from a checkout, on the machine of docs/perf.md's step 4:

```sh
GROVE_HOST=root@<server> GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 \
  EXPRESS_REPO=/root/grove-work/express WORKERD_REPO=/root/grove-work/workerd.git scripts/bench-server.sh
```

The directory named by `GROVE_DIR` is created, replaced and owned by the run: `bench-server.sh`
syncs the checkout into it with `--delete` and builds it there once (`scripts/dev.sh build`), and
refuses an unnamed target and the main instance's names (`grove`, `/root/grove`). With `--plan` it
sends bench.sh from this checkout over one ssh, says what the run would create (the directory, the
images it would pull, what bench.sh makes) and runs the room check below, and syncs, writes and
starts nothing. It needs no instance, so it can be run before the first run; grove's answer, its
test limits and the disk of its data are checked in each part, on the instance started for it.

Each part starts on a fresh instance, fresh by construction: for each part bench.sh creates a new
volume, `grove-bench-<run>-<part>`, and starts grove in a new container named `GROVE_CONTAINER` with
that volume as its data (`scripts/dev.sh start`, with the test limits and 3 GiB), runs the part on
that container's ID, then stops and removes the container and the volume. Nothing is emptied and no
path on the host is grove's data. A container of that name, or a volume of that name, already
there is a refusal: the run touches no container or volume it did not create. Each volume and
container it creates carries the label `grove-bench-run=<run>`, and the run records that label
before it creates anything. At its end, on failure or on an interrupt, it lists the containers and
then the volumes carrying its label and removes those, by ID and by name, never with a prune: one
created but whose ID never reached the run (Podman writes `--cidfile` after it has created the
container) is found too, and nothing without this run's label is touched. One it cannot remove is
named with its command and fails the run. The ID it measures with is the one `create` printed,
checked against the cidfile. Each part's section of `summary.md` names its container and volume and
gives the container's anon memory and grove's and the engine's RSS at the part's start, beside its
peaks. The plan counts grove's disk as the largest part's rather than the sum, and a minute for
each start (an allowance, not a measurement; the summary gives each start's time).

Besides that directory and each part's container and volume, the build (`scripts/dev.sh build`)
runs two throwaway `--rm` containers to build the addon and install the dependencies, pulls
`rust:1.99.1-slim-bookworm` and `node:22-bookworm-slim` into Podman's storage if they are not there,
and writes the cargo registry, `target` and `node_modules` inside the directory; grove starts only
once the install succeeded. These are caches and stay after the run; a build replaces
`node_modules` when `pnpm-lock.yaml` no longer matches the copy it kept of it (`.installed`).
Before any of it, one read-only ssh checks that the server has room for the build, the install and
the run, and refuses if not. The build and install were measured on 2026-11-23 in the same images,
arm64, one run each, memory sampled every 1 to 2 s: a release build peaking at 955 MiB and writing
146 MiB of `target` and cargo registry, an install peaking at 1,121 MiB and writing 341 MiB of
`node_modules` and its own layer, and the two images unpacking to 796 and 251 MiB. Both containers run
under `GROVE_MEMORY` (3 GiB), which the check also requires to be above those peaks.

On a laptop, from a checkout with Docker or Podman:

```sh
GROVE_TEST_MAX_PUSH_BYTES=134217728 GROVE_TEST_MAX_OBJECTS=250000 GROVE_TEST_MAX_INFLATED_BYTES=8589934592 scripts/quickstart.sh up
scripts/bench.sh --plan     # what it creates, the disk and memory it needs, how long it takes
scripts/bench.sh            # all four parts; or name some: git sessions forks cloudflare
```

The machine bench.sh runs on needs git, curl, awk, pgrep (procps) and bash 5 or perl; a
script without one stops at once and names it. `EXPRESS_REPO` and `WORKERD_REPO` are read as they are and must exist; without them bench.sh clones
the branches' current tips, so a rerun repeats the workloads, not these numbers. It stops before it
starts if disk, memory, grove's limits, a source or a name it needs (`GIT_CONTAINER`, a namespace) is
not right; a reading it cannot make (a source's size, the free disk, the memory, grove's log) is a
refusal with its reason, never a guess. On a laptop the parts run one after another in the quickstart instance, which bench.sh does not own
and does not restart: each part's section says what ran before it in the same instance and how much
data grove held at its start, and its memory figures include what those parts left. For a part's own
figures there, run it alone on a new instance (`scripts/quickstart.sh down`, then `up`). A failed operation or a missing figure makes the run exit 1
and `summary.md` list it, cleanup failures included. `summary.md` is written once the run has made
its results and work directories, on every exit after that, an interrupt included, unless its own
disk fails; a run stopped by its checks before that writes nothing and says why. `BENCH_SMOKE=1` runs one of everything
in a few minutes, figures not to quote.

What a run removes, on success, failure, Ctrl-C or TERM: the repositories it made, found from its
own record and by listing each namespace it made, which are then listed again to check they are
gone; the plain git container; its image if the run built it; its work trees. What stays: the
results directory; the namespaces themselves (`perf-<id>`, `churn-<id>`, `forks-<id>`), empty,
with the engine's data for them; the base images and build caches; sources cloned into
`BENCH_SOURCES`. A repository, container or image it cannot remove is named at the end and the run
exits 1. A run killed with SIGKILL removes nothing.

Grove reads the three test limits at startup and names them in its log. With both copies
of the ingest batch accounted for, the test limits raise a push's reservation from 284,672,640
to 311,872,640 bytes, an unbundle's from 351,781,504 to 580,308,096 and a clone's from
636,994,176 to 865,520,768. The recorded runs predate that change. To repeat the old
concurrency settings, use the measured revision. The current `scripts/dev.sh` reserves
1,152 MiB for concurrent requests by default, enough for three simultaneous pushes at
the raised limits. The container memory cap is separate.

**The room check** estimates what the run will use for the workload measured before, scaled by
the sizes of the sources it pushes; it is an estimate, not a bound. Sources it has to fetch are
estimated from their recorded sizes, then measured once fetched and checked again before any part
runs. Disk, in the work trees' directory (`TMPDIR`): each clone at once the source's checkout plus 2.17 times
its pack (an Artifacts clone of workerd received a 204 MiB pack for a 94 MiB source pack); each
whole push 2.83 times the pack in grove's data dir (workerd's push grew it 266 MiB) and 0.78 times
in plain git's (73 MiB); 373 KiB a session and 133 KiB a fork (the largest measured). Where the
client and grove's data share a filesystem, the two are summed. Memory: grove's container must be
allowed the part's measured container anon peak (express 573 MiB, its 10 clones at once in the run
of 2026-11-23 at `bfa49b5`, the first part of that run; workerd 1,004 MiB, its 4 clones at once on a fresh
instance in the run of 2026-11-24 at `2357560`; sessions and forks
1,091 MiB, the peak of many.sh with 10 repositories active; these do not grow with the sources or
the settings), and the machine must have that peak less what the container holds now, plus 21 MiB
for plain git and one pack's size for each clone at once. `--plan` prints the estimate for the
machine it runs on, and each run's `summary.md` records the estimate it was checked against
(`room estimate`), which the figures above give beside what was measured; `scripts/bench-page.sh`
names any measured peak above the check's. `bench-scripts.test.ts` runs the check with an 8 GB
server's memory and disk (5 GB available, 7 GB free) and small sources, and with too little of each.

## The four parts

### cloudflare: the operations Cloudflare published

workerd pushed whole to an empty repository, cloned awake, cloned after 45 s idle, 4 clones at once,
memory sampled through the push; the same on plain git (`scripts/perf.sh` on workerd).

What it does not show: a network. grove and git are measured over loopback on one machine, and
Cloudflare's figures from a place and with a method it has not published. It is one push of one
repository. "After 45 s idle" is a wait, not an observed state: the scripts do not check that the
actor slept. Each awake clone, and each batch of clones at once, follows an `ls-remote`; the idle
clone does not. Plain git's clones follow a `git gc` of its repository, and Artifacts' storage state
is unknown.

### sessions: session churn

400 agent sessions, 8 at once. Each makes a repository, pushes 15 small commits one at a time, and
clones it fresh after every 5th push (`scripts/sessions.sh churn`).

What it does not show: thousands of sessions at once, or a network. The files are a few KiB. Disk a
session is the growth of the engine's data dir, which moves with when the engine compacts.

### forks: fork fan-out

express pushed once, forked 300 times 8 at once, one commit pushed to 50 of the forks 4 at once, one
fork cloned (`scripts/sessions.sh forks`).

What it does not show: forks of forks. A fork is Rivet's copy-on-write actor fork, which copies
nothing when it is made, so the cost moves to the first reads through a chain of forks; past 16
levels a size-capped copy replaces it ([docs/rivet-notes.md](rivet-notes.md#forks-need-transition-retries-and-stop-at-depth-16)).

### git: grove against plain git

expressjs/express pushed whole, cloned awake and after 45 s idle, 10 clones at once, a small commit
pushed and fetched, ls-remote and forks (`scripts/perf.sh` on express).

What it does not show: a network, or a git host's own server. Plain git here is `git-http-backend`
under lighttpd, the reference; GitHub's and Cloudflare's servers are not it.

## Many pushes, against plain git and against another commit

The parts above push a repository once. `bench:scale` pushes many times, so it shows a cost that
grows with every push, and gives the same bytes to each system on one machine:

```sh
scripts/build-addon.sh --release
pnpm --filter grove-git bench:scale                      # every kind, grove here and plain git, 3 repeats
pnpm --filter grove-git bench:scale agent express        # some kinds
pnpm --filter grove-git bench:scale --against 3650b84    # grove here against that commit, 5 repeats
pnpm --filter grove-git bench:scale /path/to/repo.git    # any repository's history, in 200 pushes
```

It prints a table a kind and writes it beside a JSON file with every run and every push. "Here" is
named by the last commit that changed grove's own source. A kind takes one to two minutes on a
4-core server.
`--size 4` makes four times the pushes, `--no-git` leaves plain git out, and `--round-trip 0.3` makes
each of grove's statements wait 0.3 ms more.

The kinds: `agent` (300 source files, small commits that mostly change the same 12), `bigtext` (one
3.4 MiB text changed each push), `manyfiles` (30,000 files, one changed), `binaries` (2 MiB files that
do not compress), `branches` (a branch a push) and `express` (expressjs/express at a pinned commit,
its first-parent history cut into 240 even pushes; downloaded once).

**How it measures.** The packs are made once with git and kept, so every system gets the same bytes.
One client sends them over HTTP on loopback as git does (the ref advertisement, then the pack), and
clones and fetches with git itself. grove answers through `gitHttp` on `node:sqlite`; plain git is
`git http-backend` on a bare repository with git's own settings, its automatic gc off so that gc runs
only when asked. It is reached the same way as grove, so a push is timed over the same requests,
where a local remote would leave the protocol out. Each run is a new process on an empty disk
directory. The order of the systems turns round every repeat. grove first does a small repository, so
that the first pushes are not a measurement of V8 compiling. "Cold" is a new `Repository` on a new
SQLite connection; the kernel's page cache stays warm.

**Waiting in gc.** While gc runs, a push is sent 50 ms after the last one answered, and a read every
50 ms whether or not the last one has answered; the longest wait of each is reported. gc runs until
`needsGc` is false, as the host does, then again after a few more pushes: that second figure is what
a routine gc costs a repository of that size.

**Inside the noise.** `--against` calls a measurement different only if every run of one commit lies
outside the range of the other's and, for a time or a size, the medians are over 5% apart. With 5
runs a side, two equal commits pass the first test by chance once in 126. `--against HEAD` measures
the machine: over all six kinds it listed 2 of 230 measurements on a 4-core server, both about 5%
and both of one gc, so doubt a lone small change. Fewer than 4 runs a side decide nothing. A hash is timed before
each run, and the report says how many began with the machine slower than usual.

**What it does not show.** A network, a disk read cold, or Rivet's engine: on Rivet each statement is
a round trip, so read the statement counts beside the times. Plain git's times hold the start of its
processes, and its memory is its largest process, where grove's is its whole Node process, the
server of the benchmark included. grove's file is synced as SQLite's `synchronous = NORMAL` does, and
git's as its defaults do; neither is made safe against a power cut.

## Read this before quoting

- **Artifacts is in beta.** The only measurement of it here (below) was made on one day, from one
  place, over the internet, while grove's figures are over loopback. Artifacts replicates and serves
  from Cloudflare's network; grove is one process and one engine on one machine, with no replication.
- **Cloudflare's 40 MB is a peak of unpublished scope.** grove's figures are a container's anon peak
  and two processes' RSS; none of them measures what Cloudflare's does. The figures above give
  grove's beside it as two numbers, and say whether grove's is above it; no ratio is given.
- **The engine is a process of its own,** in the same container. The container's anon figures include
  it; the process RSS figures are each process alone. grove's disk is the engine's data dir.
- **The workerd figures need three limits raised** (`GROVE_TEST_MAX_PUSH_BYTES`, `GROVE_TEST_MAX_OBJECTS`,
  `GROVE_TEST_MAX_INFLATED_BYTES`, read at start). With its default limits, which are Cloudflare's,
  grove refuses workerd.

## Earlier runs

Measured before this page, on the same VPS (4 vCPU arm64, 8 GB, client on the same machine over
loopback) by the earlier copies of these scripts. They are not one run: each figure has its date and
commit, and the sections of docs/perf.md hold the rest.

**grove, 2026-11-23, `e4e2913`** ([perf.md, after step 4](perf.md#after-step-4-of-the-storage-redesign-2026-11-23-efe8d0c)):
grove in a container limited to 3 GiB, with Cloudflare's limits for express, sessions and forks, the
three limits raised for workerd. express: whole push 2,503 ms (3 runs), clone 713 ms (5), clone after
45 s idle 942 ms (2), 10 clones at once 3.9 s (2). workerd: push 18,043 ms (1), clone 6.5 s (3), after
45 s idle 7.1 s (1), grove's process 524 MiB RSS 5 s after the push. Sessions: small push p50 / p99
266 / 397 ms, clone p50 235 ms, 222 KiB of data dir a session (373 KiB in an earlier run of the same
step). Forks: 25 a second, 8 at once.

**Plain git, the same VPS**, `git-http-backend` in a container limited to 1,500 MiB: express on
2026-11-23 at step 2's run, `50417b2`
([perf.md](perf.md#after-step-2-of-the-storage-redesign-2026-11-23-bcef442)): whole push 1,005 ms (3
runs), clone 643 ms (5, after `git gc`), 10 clones at once 2,977 ms (2) with a container anon peak of
21 MiB (50 ms samples). workerd on 2026-11-22
([perf.md, the rerun](perf.md#a-repository-of-cloudflareworkerds-size-2026-11-22-a6f997d-three-limits-raised)):
push 8,689 ms (1 run), clone 6,493 ms (3), 4 clones at once 15,127 ms (1) with a container anon peak
of 16 MiB, 73 MiB as a bare repository. That source is described there as a 94 MiB pack of 175,319
objects; steps 1 and 2 describe the workerd they pushed as 132,563 objects. The tips were not recorded.

**grove's small operations, 2026-11-22, `a6f997d`, before the storage redesign**
([perf.md, the rerun](perf.md#the-rerun-2026-11-22-a6f997d)), grove's container limited to 1,500 MiB,
medians of 5: push of one small commit 118 ms (plain git 69), fetch of it 138 ms (60), ls-remote
86 ms (39), a fork's server time 146 ms (its call through `api.ts`, which starts npx, 1,681 ms).

**Forks at fan-out, 2026-11-23, step 1, `25b53a7`**, grove's container limited to 3 GiB, one run of
300 forks 8 at once: a call's p50 239 ms and slowest 950 ms, 133 KiB of data dir a fork. Step 2,
`50417b2`, the same: one clone of a fork, 1,157 ms, and no session or fork operation failed.

**Memory on express, 2026-11-18, `a650156`, before the storage redesign**
([perf.md, where the memory is](perf.md#where-the-memory-is-2026-11-18)), grove's container limited to
1,500 MiB, one run of each step, peaks sampled every 25 ms in the process and 50 ms outside it: Node and RivetKit idle took
161 MiB RSS; after a push and a forced GC the process's anonymous memory was 306 MiB against 98 idle
with about 60 MiB in its heaps, and 105 MiB once the actor slept. The engine's process took 60 MiB
idle and 300 to 480 MiB once a repository was written and read, and kept it when the actor slept.
These describe that build on express, not the workerd figures above.

**many.sh, 2026-11-22**, the same VPS, commit and container limit not recorded, one run (its
report is not in this repository): 1,000 repositories of 200 small files each, the data dir growing
from 158 MiB to 2,523 MiB (2.4 MiB a repository); a container anon peak (200 ms samples) of 1,091 MiB
with 10 repositories pushed and cloned in a loop and 1,284 MiB with 50. The room check takes 2,500
KiB a repository and these two peaks from it.

**Cloudflare Artifacts, 2026-11-22**, measured with `scripts/bench-artifacts.sh` from the same VPS over
the internet (TCP connect 16 ms, TLS ready 44 ms, first byte 73 ms, medians of 5); Artifacts in beta.
express: whole push 17.0 s, clone 4.6 s, push of one small commit 294 ms, fetch of it 1,619 ms,
ls-remote 293 ms, a fork's call 6.4 s (medians of 5), 10 clones at once 35.0 s (3). workerd: refused as
one push, as reported to this project; 8 pushes of its first-parent history took 130.5 s in all (1 run),
a clone 99.5 s (median of 3, its pack 132,563 objects and 204 MiB); its 4 clones at once all failed,
and 3 forks failed. The results files are not in this repository.
