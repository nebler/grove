# grove against plain git

What grove costs next to plain git on the same machine, and where grove's time goes.
`scripts/perf.sh` measures both servers the same way (method below, "How it was measured").

## Now (2026-11-18, commit 15223ed)

An isolated instance (`grove-fix`, its own engine, 1,500 MiB, test hooks off) on the VPS, plain git
beside it. 1-minute load during the run: min 0.55, median 1.87, max 4.81 (the main instance idle
beside it). Medians of 5 runs (3 for the asleep and the concurrent clones), the range of the runs
in brackets.

| metric | grove | plain git | grove / git |
|---|---|---|---|
| push, whole repository | 11.4 s (10.8–11.9) | 1.01 s (1.00–1.06) | 11x |
| push, whole repository: server CPU | 18.1 s (15.8–21.3) | 1.39 s (1.38–1.45) | 13x |
| push: storing objects (grove's log) | 7.4 s (7.2–7.9) | | |
| push, one small commit | 143 ms (137–163) | 78 ms (78–89) | 1.8x |
| clone, awake | 4.2 s (4.0–5.2) | 0.67 s (0.66–0.67; 0.80 s before `git gc`) | 6.3x |
| clone, awake: server CPU | 5.5 s (4.6–6.2) | 0.12 s (0.11–0.13) | 47x |
| clone: planning the pack (grove's log) | 1.8 s (1.7–2.3) | | |
| clone, asleep (after 45 s idle) | 11.6 s (11.1–11.8) | no such state: 0.67 s | 17x |
| clone, asleep: server CPU | 14.9 s (14.3–15.2) | | |
| fetch, one new commit | 163 ms (151–180) | 72 ms (70–76) | 2.3x |
| fetch, one new commit: server CPU | 157 ms (143–172) | 30 ms (30–34) | 5.2x |
| ls-remote | 99 ms (95–106) | 48 ms (47–54) | 2.1x |
| 10 clones at once: total | 28.7 s (28.3–29.1) | 3.1 s (3.0–3.1) | 9.4x |
| 10 clones at once: server CPU | 47.6 s (46.9–48.0) | 0.90 s (0.88–0.91) | 53x |
| 10 clones at once: peak memory | 1,378 MiB (1,364–1,380) | 21 MiB | 66x |
| fork (server's `forkMs`) | 156 ms (153–163; 1.9 s through `api.ts`, mostly npx) | none | |
| memory after a push | container 913 MiB (583–1,162), process 422 MiB (381–470) | under 1 MiB | |
| disk a repository takes | 56 MiB logical; the data dir grew 137 MiB | 10 MiB | 5.6x (logical) |

Next to the run before the review's fixes (below, `5c78735`), everything is 5 to 20% slower,
plain git included (its push 0.96 to 1.01 s, its one-commit fetch 61 to 72 ms): the machine was
slower. The one change in a measured path is the push's check (`6ee27d5`: one graph for all of a
push's moves, walked to the end). Same machine, one after the other, express's pack into
in-memory SQLite 4 times each: the check took 2.67 s at `32f0cde` and 2.88 s with the commit after
this table's (`63d5f09`: objects that name nothing share one empty list), medians: about 0.2 s of
a 10 s push, at the same memory.

## Earlier runs

The runs that decided the fixes, kept with their numbers.

### Before the review's fixes (2026-11-18, `5c78735`)

An isolated instance (`grove-doc`, its own engine, 1,500 MiB, test hooks off) on the VPS, plain git
beside it. 1-minute load during the run: min 0.59, median 1.85, max 3.90 (the main instance idle
beside it). Medians of 5 runs (3 for the asleep and the concurrent clones).

| metric | grove | plain git | grove / git |
|---|---|---|---|
| push, whole repository | 9.9 s | 0.96 s | 10x |
| push, whole repository: server CPU | 15.1 s | 1.34 s | 11x |
| push: storing objects (grove's log) | 6.7 s | | |
| push, one small commit | 118 ms | 67 ms | 1.8x |
| clone, awake | 3.7 s | 0.65 s (0.74 s before `git gc`) | 5.8x |
| clone, awake: server CPU | 4.1 s | 0.11 s | 37x |
| clone: planning the pack (grove's log) | 1.7 s | | |
| clone, asleep (after 45 s idle) | 9.7 s | no such state: 0.65 s | 15x |
| clone, asleep: server CPU | 12.4 s | | |
| fetch, one new commit | 139 ms | 61 ms | 2.3x |
| fetch, one new commit: server CPU | 132 ms | 22 ms | 6.0x |
| ls-remote | 89 ms | 39 ms | 2.3x |
| 10 clones at once: total | 25.4 s | 2.9 s | 8.6x |
| 10 clones at once: server CPU | 41.9 s | 0.81 s | 52x |
| 10 clones at once: peak memory | 1,375 MiB | 21 MiB | 66x |
| fork (server's `forkMs`) | 148 ms (1.7 s through `api.ts`, mostly npx) | none | |
| memory after a push | container 845 MiB, process 424 MiB | under 1 MiB | |
| disk a repository takes | 56 MiB logical; the data dir grew 113 MiB | 10 MiB | 5.6x (logical) |

The asleep clone depends on the engine's state more than on the code: a fresh engine (this run)
gave 9.7 s, one that had served hours of runs 16 to 18 s on the same code (below).


### After the fixes (2026-11-18, `c718465`)

Five commits (`bbd5f13` to `c718465`) on the simplified store (`688ee83`): a push stores 200 rows
a statement and fills quarantine per batch; a fetch's commit walk stops where it meets the
client's history; a clone names its history through a parents index in one query; a push's graph
check walks the push's own objects in memory; and migrate reads no row on start. Measured with
`scripts/perf.sh` as below, on an isolated instance (`grove-fast`, own engine, 1500 MiB, test
hooks off), at `c718465`; 1-minute load during the run: min 0.64, median 2.00, max 5.15 (another
agent's lighter tests). Medians of 5 runs (3 for asleep and concurrent clones).

| metric | before (this page's table) | after | plain git | grove / git now (before) |
|---|---|---|---|---|
| push, whole repository | 23.6 s | 9.9 s | 0.96 s | 10x (24x) |
| push, whole repository: server CPU | 33.9 s | 15.6 s | 1.34 s | 12x (25x) |
| push, one small commit | 117 ms | 117 ms | 65 ms | 1.8x (1.8x) |
| clone, awake | 4.9 s | 3.6 s | 0.64 s | 5.7x (7.7x) |
| clone, awake: server CPU | 5.4 s | 4.5 s | 0.11 s | 41x (53x) |
| clone, asleep (after 45 s idle) | 13.6 s | 16.4 s (see below) | 0.64 s | 26x (21x) |
| fetch, one new commit | 1.66 s | 128 ms | 60 ms | 2.1x (26x) |
| fetch, one new commit: server CPU | 1.89 s | 139 ms | 24 ms | 5.8x (73x) |
| ls-remote | 82 ms | 83 ms | 38 ms | 2.2x (2.2x) |
| 10 clones at once: total | 27.6 s | 25.9 s | 2.95 s | 8.8x (9.3x) |
| 10 clones at once: server CPU | 47.8 s | 42.6 s | 0.81 s | 52x (57x) |
| 10 clones at once: peak memory | 1,347 MiB | 1,371 MiB | 21 MiB | 65x (64x) |
| fork (server's `forkMs`) | 164 ms | 289 ms (same instance, `688ee83`: 300 ms) | none | |
| disk a repository takes (logical) | 56 MiB | 56 MiB, plus the parents index (about 6,700 short rows) | 10 MiB | 5.6x (5.6x) |

The asleep clone is the one number that depends on the engine's state more than on the code:
this instance's engine had served hours of runs. On the same instance, one after the other, the
commit before the fixes (`688ee83`) took 24.2 s asleep (planning 18.0 s) and `c718465` 18.1 s
(planning 12.8 s): 25% faster. Under the profiler the tree walk is 10.5 s of a 20.7 s asleep
clone, and the engine burns 24 CPU-s serving pages; an intermediate version whose start scanned
the whole objects table (fixed in `c718465`) cloned asleep in 10.2 s, because that one scan
paged the table in sequentially. The walks' pages sitting among the blobs' bytes is the cost.

What each fix gained on its own (`scripts/perf.sh`-like runs, medians of 3, load about 1):

| fix | metric | before | after |
|---|---|---|---|
| multi-row inserts, quarantine per batch (`bbd5f13`) | push; its storing | 21.4 s; 14.5 s | 13.2 s; 6.2 s |
| the fetch's walk stops at the client's history (`275f521`) | one-commit fetch; its planning | 1.70 s; 1,583 ms | 136 ms; 12 ms |
| parents index for the clone's commit walk (`cb2b585`) | clone; its planning | 5.2 s; 2.9 s | 3.7 s; 1.6 s |
| the check walks the push's own objects (`45125b8`) | push; its check | 13.5 s; ~6.5 s | 10.0 s; 2.7 s |
| migrate reads no row on start (`c718465`) | `forkMs` | 430 ms (3.9 s in a perf run) | 310 ms |

### What cost most at `c718465`

From `scripts/perf.sh profile` at `c718465` (the profiler slows grove; shares, not seconds).

- **Push (9.9 s):** reading the pack, 30%: zlib is 22% of the push, inflating every entry (twice:
  once to index it, once to resolve it) and deflating again every object that came as a delta
  (`deflate_fast`, `longest_match`, `compress_block` are the hottest native symbols). Then the
  graph check, 20%, half of it the strict fsck of tree entries, and most of that the dot-name
  checks (`isHfsDot`, `__name`: 10% of the push). Storing's SQL is 9%; the main thread is idle
  29%. Next: store a resolved delta without deflating its result again (the delta row is enough
  to send it; resolve on read, or keep its compressed bytes from git's pack), and give the
  dot-name checks a fast path (only a name starting with `.` or holding `~` can match).
- **Clone, awake (3.6 s):** reading the 32,576 rows back to send them, ~45% (`entriesOf`: a
  `storedSizes` query per 400 ids, then a query per 8 MiB run, objects and deltas apart); the
  tree walk, ~21% (inflating and parsing every tree); the delta-base query, ~12%; the commit walk
  is down to ~7%. The main thread is idle half the time: the cost is per-row reads, not one hot
  loop. Next, short of stored packs: read sizes and bodies in one query per run, and fold
  `planPack`'s base lookup into the read of the deltas.
- **Clone, asleep:** the tree walk paging trees in from the engine, scattered among blobs (above).
  Next: keep commits and trees apart from blob bytes (item 5 below).
- **Fetch of one new commit (128 ms):** grove's own work is about 20 ms (planning 9 ms); the rest
  is the two HTTP requests' fixed cost through RivetKit's routing, as ls-remote's 83 ms against
  git's 38 ms shows. Nothing left in the store to win here.

**Stored packs (item 4 below)?** A clone is 5.7x git and an asleep clone ~26x; a push 10x. The
push's remaining cost is CPU in reading the pack, which stored packs would not remove (git's own
index-pack does that work too, in C). The clone's is reading 32,576 rows back and the asleep tree
walk: stored packs would remove both for a full clone, and nothing smaller is likely to bring a
clone under ~2x. The numbers justify stored packs for clones only if a clone near git's speed, or
an asleep clone under a few seconds, is a goal; items 5 and 6 below get part of the way without
a storage redesign.

## How it was measured (the first run, `81210b1`; every run since the same way)

- **Code:** commit `81210b1` (exported with `git archive`, not the working tree), as an isolated
  instance `grove-perf` with its own engine, 1500 MiB memory limit, test hooks off
  (`GROVE_TEST_HOOKS=0`), dev.sh's default SQLite settings (1,024-page VFS cache).
- **Baseline:** `git http-backend` 2.39.5 as a CGI behind lighttpd 1.4.69, in a Podman container
  (`grove-perf-git`, same 1500 MiB limit, 127.0.0.1 only), with `receive.fsckObjects=true` and
  `transfer.fsckObjects=true`. lighttpd buffers a push's body before the CGI starts (git sends it
  chunked; a CGI needs its length), and streams responses.
- **Client:** the host's git 2.53.0 for both, over HTTP on 127.0.0.1.
- **Repository:** expressjs/express, `master` (6,186 commits, 3,916 on the first-parent line, 485
  merges; 32,576 objects; pack 9.9 MiB), from the bare clone `/root/grove-work/express`.
- **Machine:** the VPS, 4 vCPU arm64, 8 GB, Linux 7.0. 1-minute load during the run: min 0.44,
  median 1.81, max 5.90 (the other agent's e2e suite). The git half ran first, at lower load.
- **Runs:** each value is the median of 5 runs, except clone asleep and 10 clones at once (3) and
  the logical disk size (1). "server cpu" is the CPU time of the server's whole container (its
  cgroup): grove's process and its engine; lighttpd and every git process.

### The first table (`81210b1`, 2026-11-17)

| metric | runs | grove | plain git | grove / git |
|---|---|---|---|---|
| push, whole repository | 5 | 23.6 s | 0.97 s | 24x |
| push, whole repository: server CPU | 5 | 33.9 s | 1.34 s | 25x |
| push, one small commit | 5 | 117 ms | 66 ms | 1.8x |
| clone, awake | 5 | 4.9 s | 0.64 s (0.75 s before `git gc`) | 7.7x |
| clone, awake: server CPU | 5 | 5.4 s | 0.10 s (0.24 s before `git gc`) | 53x |
| clone, asleep (after 45 s idle) | 3 | 13.6 s | no such state: 0.64 s | 21x |
| clone, asleep: server CPU | 3 | 18.1 s | | |
| fetch, one new commit, into a full clone | 5 | 1.66 s | 64 ms | 26x |
| fetch, one new commit: server CPU | 5 | 1.89 s | 26 ms | 73x |
| ls-remote | 5 | 82 ms | 37 ms | 2.2x |
| fork | 5 | 164 ms (server's `forkMs`; 1.7 s through `api.ts`, mostly npx) | none | |
| 10 clones at once: total | 3 | 27.6 s | 2.96 s | 9.3x |
| 10 clones at once: server CPU | 3 | 47.8 s | 0.84 s | 57x |
| 10 clones at once: peak memory (container, anon) | 3 | 1,347 MiB | 21 MiB | 64x |
| memory after a push (container, anon) | 5 | 1,143 MiB (grove's process: 395 MiB RSS) | under 1 MiB (lighttpd idle) | |
| disk a repository takes | | 56 MiB of objects + deltas; the data dir grew 81 MiB on a fresh instance | 10 MiB as pushed, 10 MiB after `git gc` | 5.6x (logical) to 8x |

grove's own log on the same runs: storing a push's objects ("push stored") 16.4 s; planning a
clone's pack ("fetch planned") 2.8 s; planning the one-commit fetch 1.5 s.

Plain git serves a clone from a repository that `git gc` packed and gave a bitmap, as a git host
does; before gc it is 0.75 s. Plain git has no asleep state, so its awake time stands in.

### Where grove's time went at `81210b1`

From `scripts/perf.sh profile`: V8's CPU profile of grove's process (sampled every 0.5 ms), the CPU
time of each thread of grove's process and its engine, and `perf` by library. Two profile runs
agreed within 3%. The profiler slows grove by about 45% (a push takes 34 s under it), so shares
are given, not seconds; the seconds below are the shares applied to the unprofiled medians.

**How grove's process spends a push:** on the main thread, JavaScript runs 46% of the time; the
rest it waits. The waiting is for SQLite: RivetKit runs it on native threads in the same process
(`tokio-rt-worker` 14.6 CPU-s and `sqlite-pool` 6.5 CPU-s during one push, against 25.2 CPU-s on
the main thread), and the engine adds 4.9 CPU-s. `perf` shows that native time spread thin across
kernel locking, syscalls, SQLite's parser and pager: the cost of many small cross-thread calls,
not of one hot loop.

### Push of the whole repository (23.6 s)

| phase | when (profiled run) | share | ≈ s | what fills it |
|---|---|---|---|---|
| receive the body | 0 – 0.9 s | 3% | 0.7 | idle: the upload |
| index the pack | 0.9 – 1.9 s | 3% | 0.7 | inflating every entry to learn its size (41%), GC |
| store the objects | 1.9 – 26.1 s | 70% | 16.4 | idle 63%, RivetKit's SQL calls 14%, other JS 14% (deflate of resolved deltas, buffers) |
| check the graph (connectivity + strict fsck) | 26.1 – 34.4 s | 24% | 5.7 | idle 35%, fsck checks 32%, other JS 12%, inflate 7% |

The top five costs of the push:

1. **Waiting on one SQL statement per object and per delta while storing: ~44% (~10 s).** 32,576
   object rows and 18,552 delta rows, each its own awaited `execute` (`putStored`, `putDelta`),
   each with the quarantine trigger's insert: about 0.3 ms per statement. The main thread is idle
   63% of this phase.
2. **The graph check after storing: ~24% (~5.7 s).** `walkGraph` reads back, inflates and parses
   every new commit and tree, a batch per level; the strict fsck is a third of it, and the dot-name
   checks (`isHfsDot`, `isNtfsDot`, per tree entry) alone are ~5% of the push.
3. **RivetKit's JavaScript side of each SQL call: ~10% (~2.3 s).** `actorSqlTransactionExecute`
   is 2.5 s of self time in the profiled push.
4. **Deflating every object that came as a delta: ~6% (~1.4 s).** `ingestPack` resolves each delta
   and stores the whole object compressed again (`compress`, level 1): `deflate_fast`,
   `compress_block` and `longest_match` are among the hottest native symbols in `perf`.
5. **Indexing the pack before storing: ~3% (~0.7 s)**, plus the upload, ~3%.

### Clone, actor awake (4.9 s)

| phase | when (profiled run) | share | what fills it |
|---|---|---|---|
| request, refs, negotiation | 0 – 0.65 s | ~9% | idle 86% |
| walk the commits (`selectObjects`) | 0.65 – 3.07 s | ~38% | idle 53%, SQL calls 16%, JS 11%, inflate 9% |
| walk the trees (`walkTrees`) | 3.07 – 3.98 s | ~14% | JS 38% (parsing tree entries), inflate 21%, idle 18% |
| plan the pack (`planPack`: the delta bases) | 3.98 – 4.55 s | ~9% | idle 44%, SQL calls 27% |
| read and send the stored bytes (`entriesOf`) | 4.55 – 6.45 s | ~30% | idle 62%, JS 18%, SQL calls 9% |

The top five costs of the clone: (1) the commit walk, one query per level of history, and
express's history is 3,916 levels deep on its first-parent line: ~38%; (2) reading the 32,576
rows back in runs to send them: ~30%; (3) the tree walk, inflating and parsing every tree: ~14%;
(4) the request and negotiation before the walk, mostly waiting: ~9%; (5) the delta-base query
of `planPack`: ~9%. Planning (1, 3, 5) is 2.8 s of the 4.9 s in grove's own log.

### Clone, actor asleep (13.6 s)

The same phases, slower where they read the database: the commit walk 3.3 s (2.4 awake), the tree
walk 5.0 s (0.9), sending 3.7 s (1.9). The engine's CPU during the clone is 11.5 s (0.6 s awake),
and grove's main thread is idle 76%: a woken actor's page cache is empty, and SQLite fetches
pages from the engine as it reads them.

### Fetch of one new commit (1.66 s)

`commitsHad` (select.ts) builds the set of every commit the client has by walking all the history
under the common commit: 6,186 commits, read and inflated one level (one query) at a time. That is
1.5 s of the 1.66 s. Plain git answers from the commit graph in 64 ms.

### What would most likely close the gap (2026-11-17; items 1 to 3 are done)

Ranked by the time they would likely save on the metrics above. Gains are rough guesses.

1. **Write a batch of objects per statement.** Evidence: storing is 70% of a push, the main thread
   waits 63% of it, ~51,000 single-row statements at ~0.3 ms each, and the native SQLite threads
   burn 21 CPU-s mostly in call overhead. A multi-row `INSERT` (a few hundred rows a statement)
   for objects and for deltas, and the quarantine filled by one `INSERT ... SELECT` per batch
   instead of a trigger per row. Guess: storing 16 s → 2-4 s; push 24 s → 10-12 s.
2. **Stop walking commits one level per query.** Evidence: the commit walk is ~38% of a clone,
   and `commitsHad` is ~90% of a one-commit fetch, which reads the whole history to send one
   object. Walk from the wants down only until the common commits (as git does, by commit date or
   generation), and read many levels per query (a recursive query over stored parents). Keeping
   each commit's parents (and generation) in a column or table makes that one query; that is a
   new table, so it needs the plan's say-so. Guess: fetch 1.7 s → under 0.2 s; clone −1.5 to −2 s.
3. **Check the graph while the pack is in memory, not after storing it.** Evidence: the walk after
   storing is ~24% of a push (5.7 s) and reads back, inflates and parses what `ingestPack` had in
   hand. Parse commits and trees and run fsck during ingest, and leave only the "names exist out of
   quarantine" lookup for the end; give the dot-name checks a fast path (only names that start with
   `.` or contain `~` can match `.git` on HFS or NTFS). Guess: push −3 to −4 s.
4. **Stored packs instead of one row per object, for what clones read.** Evidence: a clone costs
   grove 5.4 CPU-s against git's 0.1, ten at once 48 CPU-s and 1.3 GiB; 30% of a clone is reading
   rows back and the planning walks are most of the rest. git sends a clone by reusing its pack's
   bytes. Keeping each push's pack (in chunks) with its index, and serving a full clone from it,
   would remove the walks and the per-row reads for the commonest request. This is the largest
   change and the largest lever; the numbers above should decide it against 1-3 first.
   Guess: clone 4.9 s → ~1 s; asleep clone gains most.
5. **Keep the walks' pages apart from the blobs' bytes.** Evidence: an asleep clone is 8.7 s slower
   than an awake one, the engine burning 11.5 CPU-s serving pages, the tree walk 5.5x slower. The
   `objects` table holds every body inline, so walking commits and trees pulls pages full of blobs
   through a 1,024-page cache. Bodies in their own table (or commits and trees apart from blobs)
   keep the walk's pages few and hot. Guess: asleep clone 13.6 s → 6-8 s.
6. **Don't deflate resolved deltas again on push.** Evidence: ~6% of a push in `compress` (level 1).
   Store the delta alone and resolve on read, or defer it. Guess: push −1 to −1.5 s.

Ranked low on this evidence:

- **Reading BLOBs through `hex()`.** `hexSlice` and `hexWrite` are under 1% of a push and of a
  clone. The calls around them matter (items 1, 2, 4); the encoding does not.
- **Inflating objects in JavaScript.** About 3% of a push's storing phase and 9-21% of the clone's
  walk phases, ~0.4 s a clone: secondary to the round trips, and items 2 and 4 remove most of it.
- **The quarantine trigger on its own.** The README's A/B put it at ~5 s of storing; here it is
  inside the SQL time and can't be separated without changing the code. Item 1 replaces it.

## What these runs could not measure

- **Absolute numbers on a quiet machine.** Load reached 5.9 during the grove half. Pushes matched
  the README's 23-26 s and an earlier smoke run at load ~1 (23.6 s), so the medians look stable,
  but the factors are provisional.
- **The quarantine trigger's cost in isolation**, and any other A/B: that needs a code change.
- **Inside RivetKit's native layer and the engine.** Only thread CPU and `perf` by library and
  symbol; no breakdown of where an SQL call's 0.3 ms goes (thread handoff, parse, page cache).
- **Disk per grove repository.** The engine doesn't give a repository's size, and the data dir
  doesn't shrink when a repository is deleted: it grew 81 MiB for the first push on a fresh
  instance and a median 189 MiB across five (deleted repositories' space was not reused). The
  logical size (56 MiB) is from grove's `info`.
- **Whether the actor really slept.** Not checked directly; the 45 s wait is 15 s past RivetKit's
  30 s, and the asleep clone's engine CPU (11.5 s against 0.6 s) shows a cold cache.
- **Plain git's memory peaks.** Sampled every 50 ms; short peaks of git's processes can be missed.
- **Fork against git:** plain git has no fork; `forkMs` is grove's own timing.

## Rerun

On the server (from the Mac through dev.sh, as e2e.sh):

```sh
GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 GROVE_MEMORY=1500m GROVE_TEST_HOOKS=0 scripts/dev.sh
GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 scripts/dev.sh sh 'scripts/perf.sh'
# the phase breakdown: restart grove with the profiler preloaded, then
GROVE_ENV="-e NODE_OPTIONS=--require=/w/scripts/perf/profiler.cjs" GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 GROVE_MEMORY=1500m GROVE_TEST_HOOKS=0 scripts/dev.sh
GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 scripts/dev.sh sh 'scripts/perf.sh profile'
GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 scripts/dev.sh sh 'scripts/perf.sh clean'
```

`perf.sh` writes `runs.tsv` (every run), `table.md` (medians and factors), `notes.txt` and
`load.txt` to `PERF_OUT` (default `/tmp/grove-perf-<time>`); `profile` writes per operation a
`.cpuprofile`, its summary (`scripts/perf/cpuprofile.mjs`), CPU per thread and `perf` reports.
Run counts: `RUNS`, `BIG_RUNS`, `SLEEP_RUNS`, `CONC_RUNS`; it refuses the main instance (`grove`)
unless `PERF_ON_MAIN=1`.
