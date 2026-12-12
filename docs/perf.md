# grove against plain git

See the [full benchmark](benchmarks.md), [push timings](#where-a-workerd-push-spends-its-storage-time-2026-12-12), [engine memory results](#embedded-engine-memory-after-a-push-2026-12-12) and the [paired Git runs and memory profiles](#paired-git-runs-and-memory-after-a-push-2026-12-12) for the latest comparisons and rerun instructions.

What grove costs next to plain git on the same machine, and where grove's time goes.
`scripts/perf.sh` measures both servers the same way (method below, "How it was measured").

> Historical note: the comparison tables below (TypeScript vs Rust) were measured while grove still
> carried both the former TypeScript format layer and the Rust core (`crates/format`) behind a
> mode flag. Only the Rust format layer remains; these numbers are kept as history.

## Five rounds with the RivetKit response pump (2026-12-12)

With grove's buffer reuse switched off, the [candidate patch](../repros/11-native-http.patch)
reduced the median peak of ArrayBuffers by 76.2% and process RSS by 42.7%. With reuse on,
the RSS medians differed by 1.3 MiB and the ranges overlapped. Keep reuse enabled in grove.

Each cell gives the median of five runs and the full range in parentheses. Memory is in MiB
and covers grove's process. Each run cloned workerd four times concurrently.

| RivetKit 3.1.1 | Buffer reuse | Peak ArrayBuffers | Peak RSS | Four clones, ms |
|---|---|---:|---:|---:|
| Original | Off | 309.9 (306.0–313.0) | 578.7 (571.0–584.4) | 16,344 (16,222–16,889) |
| Patched | Off | 73.8 (65.0–78.8) | 331.9 (323.7–335.4) | 15,838 (15,702–16,215) |
| Original | On | 79.8 (74.3–84.9) | 333.2 (329.4–351.3) | 16,004 (15,875–16,182) |
| Patched | On | 74.0 (66.8–79.4) | 331.9 (328.7–343.2) | 15,992 (15,686–16,126) |

The [raw readings](response-pump-2026-12-12.json) preserve trial order, starting and peak
memory in bytes, elapsed milliseconds, pump calls, both Git revisions, tool versions and file
hashes. The host was a four-vCPU Linux arm64 machine with Node 24.22.0 and Git 2.53.0.
The first round used the table order. Each subsequent round reversed the previous order.
The timing covers cloning only. This experiment measured memory on one host.

To repeat it, use grove `a83f33d30db9f63e910f37f44d23b4a2c9cc9dd1` and the
[same workerd revision and setup](../repros/README.md#repeat-the-four-clone-experiment)
as the earlier run. After building the release addon, run
`repros/11-native-http-clones.sh /path/to/workerd.git 5`. The [method below](#four-workerd-clones-through-the-rivetkit-response-pump-2026-12-11)
is unchanged apart from the number of rounds. All 20 runs made exactly 12 pump calls each.
All 80 clones used the stored pack, matched the source tip and passed `git fsck --full --strict`.

## Four workerd clones through the RivetKit response pump (2026-12-11)

[Rerun the eight measurements](../repros/README.md#repeat-the-four-clone-experiment) with
`repros/11-native-http-clones.sh` and a local checkout of workerd.

The [candidate patch](../repros/11-native-http.patch) cut peak ArrayBuffer memory by 77–78%
when the repository actor sent its chunks directly. With grove's existing buffer reuse, the two
runs overlap. Keep the workaround while the installed adapter still needs it.

| RivetKit 3.1.1 | grove reuses a buffer | peak ArrayBuffers, MiB | peak process RSS, MiB | four clones, ms |
|---|---|---:|---:|---:|
| Original | No | 309.6, 322.8 | 571.7, 578.5 | 17,119, 16,367 |
| Patched | No | 71.1, 71.0 | 318.7, 326.2 | 16,015, 15,908 |
| Original | Yes (current grove) | 80.5, 81.9 | 327.1, 328.4 | 16,200, 16,036 |
| Patched | Yes | 72.1, 81.9 | 320.2, 331.9 | 15,923, 15,831 |

On the Linux arm64 benchmark host, the working tree at `bbf36a9` plus local changes used
Node 24.22.0, the release addon and Git 2.53.0. Push workerd's `main` at
`ca34b08b7bb2187266fc5b7e93b46a11f7f0480c` once into a temporary local engine with
the benchmark limits (128 MiB push, 250,000 objects, 8 GiB inflated). All 32 fetches
used the stored pack of 132,563 objects.

For each row, restart grove and its engine on that storage. Query the branch with
`git ls-remote`, force a collection, then time four simultaneous `git clone --bare` calls
over loopback HTTP. After timing, check each branch tip and run `git fsck --full --strict`
on each clone. All 32 passed. Run the rows in order and then in reverse. Each cell gives
both readings in that order. Two runs give little evidence about speed.

The [adapter test](../repros/README.md#test-the-rivetkit-adapter) pins the TypeScript source.
In an isolated install, strip the types from the original or patched `pumpResponseBody` and
replace just that function in the ESM bundle, using its local logger name. Count calls at
entry to verify the loaded code (12 per four clones). For the two configurations without reuse,
make `pumped` return its argument unchanged. The native receiver and engine ran in all cases.

Sample `process.memoryUsage()` every 25 ms during the clones and take each field's maximum
independently. RSS covers the grove process only and excludes the engine and Git clients.
Use `--max-semi-space-size=4`, `MALLOC_ARENA_MAX=2`, `MALLOC_MMAP_THRESHOLD_=65536`,
1,024 VFS cache pages and the 32 MiB block cache. These figures cannot be compared directly
to the container peaks in the [earlier measurements](#what-four-clones-at-once-hold-on-rivet-2026-12-10).

## Waiting for index batches during a push (2026-12-12)

The reader hands each resolved object to the writer. Previously Node made
a Promise for every entry and waited for it, even when the writer only
added a row to an array. The writer now returns a Promise only when it
flushes the batch. The reader waits for that write before handing over
the next entry. Blobs also skip a lookup used only to offer non-blob
bodies to the connectivity check.

On macOS arm64 with Node 24.22.0, feeding the same Git pack of Grove's
12,946 objects to `Repository.receive` created 45,928 Promises before
and 20,036 after, two fewer per object. Both runs of each version gave
the same count. This counts Promise initializations. It does not measure live bytes. A Node
`async_hooks` hook counted `PROMISE` initializations during the call
against in-memory SQLite. After each call, Git indexed the exported
pack and ran strict fsck. We ran the Linux timings without this hook.

On the four-CPU Linux host, the median workerd push took 94 ms less
and the median peak fell by 0.56 MiB. Both ranges overlap. The new
path finished sooner in two of three rounds and used more server CPU
at the median. These runs show no reliable gain in speed or peak memory.

| Workerd, median (range) | Before | Batch waits | Batch waits, 8 MiB |
| --- | ---: | ---: | ---: |
| Push, ms | 11,942 (11,756–12,082) | 11,848 (11,704–12,116) | 11,822 (11,738–12,001) |
| Store, ms | 10,127 (9,886–10,274) | 9,978 (9,859–10,281) | 9,979 (9,864–10,077) |
| Server push CPU, ms | 17,108 (16,950–17,403) | 17,285 (17,280–17,689) | 17,334 (17,311–17,383) |
| Push peak, MiB | 435.56 (435.48–437.79) | 435.0 (429.75–442.99) | 421.54 (418.84–434.55) |
| Entry rereads | 6,718 | 6,718 | 7,646 |
| First clone, ms | 6,452 (6,448–6,488) | 6,451 (6,440–6,505) | 6,465 (6,438–6,510) |
| Clone peak, MiB | 415.8 (402.39–416.16) | 408.53 (388.04–420.08) | 411.71 (408.9–415.9) |

Keep the 16 MiB delta-base cache. The 8 MiB trial required 7,646 entry
rereads per push, up from 6,718. A separate local check with a 12 MiB
inflated-byte budget showed why that matters. Git packed two versions
of a 5 MiB file differing by one byte. The 16 MiB cache charged
10,486,359 bytes and accepted the pack. The 8 MiB cache had to rebuild
the base and refused the same pack. Raising the test budget to 24 MiB
let it finish with two rereads and a charge of 20,977,656 bytes.
The 12 MiB budget isolates this effect and is well below the default.

### Repeat the batch comparison

[Measurements and source digests](ingest-2026-12-12.json) cover three
rounds on four Linux arm64 CPUs. Each setting occupied each position
once. Each trial used a fresh 3 GiB container. Peak is the server
container's anonymous memory sampled at 25 ms intervals and at the
endpoints. Short spikes can fall between samples. The Git client ran
on the same host. Each clone matched the pushed tip and passed
`git fsck --full --strict` outside the timers.

Use the [paired Git setup](#reproduce-the-comparison) with a release
addon and a frozen install at `e9b2db8` in `$BASELINE`. For each trial
run the following from the source tree for that setting.

```sh
python3 scripts/perf/push-clone.py workerd "$WORKERD_REPO" "$BASELINE" engine
```

All settings use the store at `00c4b15`, including the GC and ref fixes. For `before`, use
`packages/store/src/receive.ts` and `packages/store/src/format/ingest.ts`
from `e9b2db8`. For `batch`, use the new reader and writer. For `batch8`,
also change `BASE_BYTES` in `packages/store/src/limits.ts` from 16 to
8 MiB. The JSON's `order` labels the raw rows in sequence. Hash each
row as Python's default `json.dumps(row)` followed by a newline,
feeding all rows in order to one SHA-256 digest.

For the local count, use the normal debug addon. Make two directories
named `before` and `after` beside the script stored in `local.script`.
Give each its store package, tests and installed dependencies, with
the two source versions above. Save the full revision of `e9b2db8`
in `tip` and run `git pack-objects --revs --stdout --delta-base-offset --threads=1 <tip >input.pack`
from Grove. Put both files beside the script. Run it with
`node --import tsx promises.mjs before` and again with `after`.

For the cache check, copy `after` to `smaller` with the 8 MiB change
above. Run the JSON's `cacheProbe.script` beside those directories with
the same loader. Git 2.50.1 produced the local fixtures. Git can choose
different deltas on another build.

## Hashing whole objects during inflation (2026-12-12)

Grove now hashes each incoming whole object as it inflates, including
objects retained as delta bases. The full push results are inconclusive.
Three pushes finished sooner and two later. The median rose by 137 ms
and the median peak rose by 3.47 MiB. Both ranges overlap.

| Workerd, median (range) | Before | Incremental hashing and scratch change |
| --- | ---: | ---: |
| Whole push, ms | 12,089 (12,047–12,864) | 12,226 (11,972–12,350) |
| Storing the pack, ms | 10,169 (10,063–10,900) | 10,314 (10,070–10,436) |
| Push CPU, ms | 17,510 (17,384–18,720) | 17,651 (16,999–18,066) |
| Push peak, MiB | 430.93 (428.74–440.30) | 434.40 (425.27–452.36) |
| Clone peak, MiB | 409.90 (384.46–416.70) | 414.70 (385.84–420.67) |
| Clone, ms | 6,666 (6,568–6,730) | 6,653 (6,579–6,871) |
| Clone CPU, ms | 2,577 (2,425–2,698) | 2,618 (2,303–2,642) |

The old reader initialized 32 KiB of scratch space on every call to the
inflater, even when the inflater wrote directly into a vector. It then
hashed each retained whole object in a second pass. Now it hashes only the
newly appended bytes after each inflate step. Only blobs that bypass the
cache need scratch space.

For the isolated runs we gave all three builds one Git-generated workerd pack.
We ran each build six times, once in each possible order of the three
builds, with a fresh process for every sample. The Rust and Node drivers each read the pack
from memory in 64 KiB pieces. Every run resolved 132,563 objects and made
6,718 rereads.

| Pack replay, median (range) | Before | Skip unused scratch | Also hash during inflation |
| --- | ---: | ---: | ---: |
| Rust core, ms | 3,609.50 (3,575–3,632) | 3,529.50 (3,506–3,568) | 3,519.00 (3,497–3,551) |
| Addon wall, ms | 4,047.50 (4,035–4,132) | 3,959.00 (3,924–3,971) | 4,013.00 (4,000–4,077) |
| Addon CPU, ms | 4,090.00 (4,082–4,176) | 4,005.50 (3,972–4,015) | 4,059.00 (4,047–4,122) |

The final Rust build finished sooner than the baseline in all six
rounds, by 74 to 111 ms. In Node the scratch change alone saved 84.5 ms
of median CPU time. The final build saved 31 ms against the baseline.
The drivers differ in how they handle the results, so subtracting their
times would give only a rough estimate of the cost of crossing into JS.

A separate baseline run counted 141,454 calls with a vector and none
using scratch. The old code asked for 4.32 GiB of zeroing in total,
32 KiB at a time. That figure describes cumulative work. It says
nothing about peak memory. The [raw data](inflate-2026-12-12.json) include both
drivers and the earlier scratch-only experiment under `scratchOnly`.
Its 11,801 ms median push belongs to that prototype.

For the full runs we alternated five pairs on one four-CPU Linux arm64
host, client and server together. Each push used a fresh container.
We checked the tip and cloned immediately, then confirmed the clone's
HEAD and ran `git fsck --full --strict` outside the timers. Peaks are
container anonymous memory sampled every 25 ms.

To repeat, use the [container setup](#reproduce-the-comparison) to build
two copies with release addons, one at `12dee74` and one with this change.
Run the following once for each copy per pair, reversing the order on
alternate pairs. The `direct` mode uses each copy's own store and addon.

```sh
python3 scripts/perf/push-clone.py workerd "$WORKERD_REPO" "$COPY" direct
```

For the isolated runs we made `workerd.pack` with
`echo main | git -C "$WORKERD_REPO" pack-objects --revs --stdout -q --delta-base-offset`
and checked it with `git index-pack --strict workerd.pack`. The data record
its SHA-256, the prototype diff and the run order. To verify the row
hashes, serialize each row in field order using Python's
`json.dumps(row)` for push runs or `json.dumps(row, separators=(",", ":"))`
for isolated runs. Include a newline after each row.

### What incremental hashing costs on its own

We repeated the comparison between the scratch-only prototype and
`ee8cf67` in twelve paired rounds. Both builds skip unused scratch
initialization. In the first experiment the prototype used 84.5 ms less
median Node CPU than the original reader. The incremental build used
31 ms less. The gap between those two builds narrowed from 53.5 ms
to 23 ms in the repeat. Within pairs, the change ranged from −69 to
+79 ms. The results leave the cost of incremental hashing in Node
uncertain and do not explain why Rust and Node differed.

All figures are milliseconds. The first two columns give medians and
ranges. The last two show the median of the twelve within-pair differences
and how often the incremental build took longer.

| Workerd | Scratch only | Also hash during inflation | Paired change | Longer |
| --- | ---: | ---: | ---: | ---: |
| Rust replay wall | 3,513.5 (3,488–3,596) | 3,508.5 (3,485–3,528) | -8.5 | 4/12 |
| Rust process CPU | 3,565.5 (3,538–3,660) | 3,559.5 (3,537–3,580) | -7.0 | 4/12 |
| Node replay wall | 3,962.5 (3,913–4,069) | 3,988.5 (3,921–4,033) | +16.5 | 7/12 |
| Node replay CPU | 4,009.5 (3,955–4,117) | 4,032.5 (3,968–4,077) | +12.5 | 7/12 |
| Node process CPU | 4,121.5 (4,062–4,228) | 4,144.0 (4,076–4,189) | +7.0 | 7/12 |

The [48 labeled samples](inflate-replay-2026-12-12.json) reuse the pack,
binaries and drivers above. We alternated which runtime went first and
balanced build order within each runtime. Each sample ran in a fresh
process in one container. The replay timer starts after loading the pack.
Process CPU adds user and system time from Bash for the entire command,
including startup and exit. It puts Rust and Node on the same clock.
Every sample resolved the same object count with the same reread counts.

The raw row digest preserves trailing zeros in Bash timings. To check
the same measurements after parsing the file, use the second digest.

```sh
python3 - <<'PYTHON'
import hashlib, json
from pathlib import Path
data = json.loads(Path("docs/inflate-replay-2026-12-12.json").read_bytes())
rows = json.dumps(data["rows"], separators=(",", ":")).encode()
assert hashlib.sha256(rows).hexdigest() == data["parsedRowsSha256"]
PYTHON
```

To repeat, use the `script` in the data with Bash in the directory containing
`workerd.pack` and `direct.mjs`. Build the scratch-only prototype in `skip/`
and `ee8cf67` in `fresh/`. Each directory needs its release `grove-format.node`,
`index.js` and a `direct` binary compiled from `direct.rs` with that build's
release `grove-format` library, optimizations and overflow checks enabled.

## Why pack chunks still flush separately (2026-12-12)

Writing pending whole chunks with each batch of index rows increased
peak anonymous memory during the push in all five pairs, by 8.71 to
28.97 MiB. The difference between the two medians was 18.31 MiB. Two
pushes finished sooner and three later. Grove keeps the separate flushes.

| Workerd, median (range) | Separate | Combined |
| --- | ---: | ---: |
| Whole push, ms | 12,045 (11,874–12,106) | 12,101 (11,854–12,167) |
| Storing the pack, ms | 10,135 (9,953–10,271) | 10,151 (10,042–10,234) |
| Push CPU, ms | 17,107 (16,996–17,325) | 16,995 (16,954–17,785) |
| Push peak, MiB | 432.09 (430.46–440.86) | 450.40 (449.57–459.43) |
| Clone peak, MiB | 409.21 (405.42–420.96) | 412.23 (384.27–417.14) |
| Clone, ms | 6,627 (6,578–6,684) | 6,624 (6,550–6,661) |
| Clone CPU, ms | 2,531 (2,461–2,655) | 2,440 (2,216–2,688) |

A separate trace counted 18 storage transactions with combined writes,
down from 24 in the [original traces](#where-a-workerd-push-spends-its-storage-time-2026-12-12).
They still took 2.69 s together in that one run. A transaction that only
creates a pack row can cost much less than one that changes thousands of
index pages. Multiplying the average cost by six overstates what we saved.

Five alternating pairs on the same four-CPU Linux arm64 host. Both modes
used the tuned engine, a fresh container per push and the default pager.
The first clone followed the tip check immediately. Compare its peak only
within this table. The storage traces below wait twelve seconds before cloning.
Clone CPU fell by 91 ms at the median, but the ranges overlap too much to
conclude that combined writes save clone CPU.
Every clone passed the tip check and `git fsck --full --strict`. The timing
probe ran only in the extra trace.

Use the [container setup](#reproduce-the-comparison) with a clean baseline
at `12dee74` and a separate disposable copy of `ba025b7` for the runner.
The [measurements](chunk-batch-2026-12-12.json) include the exact patch
and hashes of the two changed files. From the disposable copy, with
`RESULTS` pointing to that JSON file, run

```sh
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["candidateDiff"], end="")' "$RESULTS" | git apply -
python3 scripts/perf/push-clone.py workerd "$WORKERD_REPO" "$BASELINE" direct engine engine direct direct engine engine direct direct engine
python3 scripts/perf/push-clone.py --trace-store workerd "$WORKERD_REPO" "$BASELINE" engine
```

### Which process grew at the push peak

In [three further pairs](chunk-batch-peaks-2026-12-12.json), both Node
and the engine used more anonymous memory at the container peak with
combined writes. The increase within pairs was 9.69–15.31 MiB for Node
and 7.25–20.95 MiB for the engine. We could not isolate the allocations
responsible. This run included probes, so compare only within these pairs.

| MiB at the sampled peak, median (range) | Separate | Combined |
| --- | ---: | ---: |
| Container | 431.45 (427.05–436.76) | 458.20 (455.71–460.36) |
| Node | 259.84 (253.97–261.05) | 271.43 (263.66–275.15) |
| Engine | 158.90 (157.88–163.24) | 174.29 (170.49–179.85) |

The runner read each process's `RssAnon` when the container sample set
a new high. The reads happen in sequence and the container can include
other processes. The medians need not add up. Twelve seconds later the
pager reported 86.51 MiB in every run. V8 heap usage had fallen below
38 MiB in two combined runs and was above 73 MiB in the other four,
so the later samples mix different heap states.

To repeat, apply `runnerDiff` from the peak data to two copies of
`ba025b7`. Apply the earlier `candidateDiff` to just the combined copy.
In the recorded order, run the following from the matching copy,
keeping the separate `12dee74` baseline unchanged.

```sh
python3 scripts/perf/push-clone.py --trace-store --profile workerd "$WORKERD_REPO" "$BASELINE" engine
```

## Where a workerd push spends its storage time (2026-12-12)

With the default pager, pack storage took 10.03 s of an 11.87 s push.
Calls into the pack reader took 4.96 s, including the cost of translating
the results for JavaScript. Database transactions accounted for 2.70 s.
The pack reader counted 6,718 entry rereads. The writer can serve these
from memory. Calls to read chunks back through SQLite took only 15 ms.

Keep the 48 MiB process pager cap optional (`GROVE_LOW_MEMORY=pager` in
`scripts/dev.sh`). It saved 18.86 MiB at the median push peak and 38.96 MiB
at twelve seconds. At that point one capped run had a much smaller V8 heap
than the others and the container ranges overlap. The next clone cost 42%
more server CPU at the median and its median peak was 17.24 MiB higher.
One capped clone peaked below every control at 365.79 MiB. The peak ranges
overlap. Every capped run used more clone CPU than every control. The
[earlier pager experiment](#what-stayed-resident) also found higher clone CPU.

| Workerd, median (range) | Default pager | 48 MiB pager |
| --- | ---: | ---: |
| Whole push, ms | 11,866 (11,794–12,006) | 12,200 (12,081–12,316) |
| Storing the pack, ms | 10,033 (9,938–10,101) | 10,233 (10,046–10,241) |
| PackStream calls, ms | 4,955.95 (4,895.23–4,997.47) | 5,119.61 (4,979.48–5,145.21) |
| Transactions, ms | 2,698.92 (2,647.33–2,699.61) | 2,669.49 (2,634.43–2,684.13) |
| Inside transaction callbacks, ms | 1,234.32 (1,207.33–1,237.32) | 1,234.08 (1,198.65–1,243.99) |
| Index writes, ms | 976.11 (970.68–987.90) | 974.24 (958.42–978.22) |
| Chunk writes, ms | 233.83 (221.15–239.35) | 218.93 (208.28–269.22) |
| Chunk reads from SQLite, ms | 15.06 (10.76–15.23) | 33.65 (30.18–37.80) |
| Transaction time outside callbacks, ms | 1,462.29 (1,440.01–1,464.60) | 1,440.14 (1,400.35–1,470.84) |
| Remaining storage time, ms | 2,384.67 (2,362.21–2,389.54) | 2,413.72 (2,348.74–2,423.56) |
| Push peak, MiB | 435.82 (432.37–436.51) | 416.96 (413.42–423.20) |
| SQLite pager at 12 s, MiB | 86.51 (86.51–86.51) | 48.00 (48.00–48.00) |
| Node anonymous at 12 s, MiB | 265.97 (247.96–274.08) | 220.32 (178.77–250.56) |
| Engine anonymous at 12 s, MiB | 88.30 (87.52–89.32) | 92.59 (92.39–92.79) |
| Container anonymous at 12 s, MiB | 368.21 (351.09–375.64) | 329.25 (283.75–355.54) |
| Clone peak, MiB | 382.53 (380.82–383.18) | 399.77 (365.79–400.97) |
| Clone, ms | 6,659 (6,630–6,677) | 6,843 (6,749–6,863) |
| Clone CPU, ms | 2,455 (2,428–2,465) | 3,477 (3,166–4,047) |

### How to read the timers

The [six runs](store-timing-2026-12-12.json) used fresh 3 GiB containers
on the four-CPU Linux arm64 host. Both modes use the tuned embedded engine
and the same probes. Each push stored 132,563 objects and used up to 16 MiB
for delta bases. The first clone followed the twelve-second sample. All six
clones had the expected tip and passed `git fsck --full --strict`.

* The [runner](../scripts/perf/push-clone.py) mounts a temporary copy of
  `receive.ts` in the benchmark container. It times 14,535 calls to
  `PackStream` per push, including feeding the pack, answering requests
  and finishing. These are elapsed times on the server.
* All six pushes flushed index rows before the pack ended. The storage timer
  stopped before the ref transaction. On a small push that defers writing
  the pack to that transaction, the timer would include the ref update.
  The 15 batches in the `push stored` log count groups of index rows.
  The probe counts all 24 calls to `Gate.transaction` during storage.
  Index and chunk writes are **inside** the callbacks. Time outside the
  callback includes starting and ending the transaction and waiting on
  the host. The probe cannot separate these costs.
* The remainder subtracts pack calls, transactions and SQLite chunk reads
  from storage time in each run, before taking the median. It includes
  receiving bytes, buffering chunks, offering bodies to the checker,
  scheduling and probe overhead. The timers cover one push in isolation.
  The probe wraps methods across the process and would also count
  concurrent work.

Use the [container setup](#reproduce-the-comparison) with `12dee74` as the
baseline and the runner and store from this change.

```sh
python3 scripts/perf/push-clone.py --trace-store --profile workerd "$WORKERD_REPO" "$BASELINE" engine48 engine engine engine48 engine48 engine
```

## Where the anonymous pages sit after a push (2026-12-12)

Keep the 64 KiB glibc threshold. At 16 KiB the median push peak was
9.15 MiB lower, but the push took 162 ms longer. A similar peak difference
appeared in the collection runs even though the collection request came
*after* the push. Three runs per mode give little confidence in that saving.
The twelve-second container medians differed by 2.70 MiB, but each mixes
different heap states. In the first round, both threshold settings reached
about 36.7 MiB of V8 heap used on their own. Node still held 205.54 MiB of
anonymous memory in the control and 258.16 MiB at 16 KiB. That leaves only
one pair with small heaps. The other four unforced runs used over 73 MiB of
V8 heap each.

Requesting collection made the V8 heap readings more consistent. The CPU
median across the observation window was 346 ms higher in those runs.
Position may matter too. Both unforced trials that ran third used about
1,100 ms, close to the requested runs. The other unforced trials used
648–768 ms. These timings cannot isolate collection cost. Clone peak ranges
overlap and the request adds work on a path that sometimes collected on its
own, so leave scheduling to V8.

Three rounds on the same four-CPU Linux arm64 host, rotating the order so
each mode ran first, second and third once. All used the embedded engine
from `12dee74` and enabled `--expose-gc`. Only `collect` requested a major
collection, after the first readings. Only `mmap16` changed glibc's
`MALLOC_MMAP_THRESHOLD_`, from 65536 to 16384 bytes. Each fresh container
received a workerd push and served one clone. Every clone passed the tip
check and `git fsck --full --strict`.

| Workerd, median (range) | Control | Requested GC | 16 KiB threshold |
| --- | ---: | ---: | ---: |
| V8 heap used, MiB | 75.69 (36.64–75.83) | 36.77 (36.76–36.77) | 73.31 (36.68–73.91) |
| V8 physical heap, MiB | 85.63 (43.16–86.20) | 44.00 (43.24–44.50) | 83.33 (43.44–83.61) |
| Node external, MiB | 37.81 (4.04–38.53) | 5.55 (5.53–5.56) | 37.83 (4.04–37.99) |
| Of which ArrayBuffers, MiB | 28.15 (0.11–28.82) | 1.52 (1.52–1.53) | 28.17 (0.11–28.34) |
| SQLite pager, MiB | 86.51 (86.51–86.51) | 86.51 (86.51–86.51) | 86.51 (86.51–86.51) |
| Node anonymous, MiB | 263.77 (205.54–270.85) | 226.00 (221.21–227.12) | 261.19 (258.16–263.48) |
| Container anonymous, MiB | 366.91 (307.25–371.63) | 326.55 (324.80–331.11) | 364.21 (363.64–365.65) |
| Linux [heap], MiB | 88.62 (80.64–101.07) | 97.72 (73.82–105.66) | 89.71 (86.13–109.80) |
| Unnamed mappings, MiB | 160.71 (114.94–188.23) | 127.41 (118.36–145.42) | 171.79 (149.41–175.10) |
| Linux smaps rollup, MiB | 263.77 (205.54–270.85) | 226.00 (221.21–227.12) | 263.21 (261.19–263.48) |
| CPU during observation, ms | 768 (679–1,093) | 1,114 (1,110–1,180) | 666 (648–1,106) |
| Push, ms | 12,050 (11,809–12,129) | 12,050 (11,967–12,085) | 12,212 (12,124–12,409) |
| Push peak, MiB | 443.79 (438.46–453.90) | 432.35 (428.94–439.05) | 434.64 (429.27–437.81) |
| Clone peak, MiB | 377.55 (361.70–381.59) | 376.46 (376.09–380.63) | 367.62 (359.41–375.40) |
| Clone, ms | 6,638 (6,552–6,656) | 6,609 (6,605–6,675) | 6,600 (6,594–6,621) |
| Clone CPU, ms | 2,481 (2,396–2,507) | 2,510 (2,447–2,554) | 2,614 (2,508–2,640) |

The [nine runs](node-mappings-2026-12-12.json) give the readings at 0, 4,
8 and 12 seconds after the ref check. The table uses 12 seconds except for
peaks and timings. Observation CPU covers the whole container across those
four samples, including the metrics probes. The probes allocate memory.

Linux `[heap]` names the process's traditional heap mapping. V8 and native
allocators can both use unnamed mappings. The two rows group anonymous pages
by address range and overlap the application counters. The rollup includes
other named mappings and private pages in file mappings. Linux reads
`smaps_rollup` and `RssAnon` separately. They can differ around a collection.

Use the [container setup](#reproduce-the-comparison) with `12dee74` as the
baseline and the [runner](../scripts/perf/push-clone.py) from this change.

```sh
python3 scripts/perf/push-clone.py --profile workerd "$WORKERD_REPO" "$BASELINE" engine collect mmap16 collect mmap16 engine mmap16 engine collect
```

## How much Node can release after a push (2026-12-12)

Twelve seconds after the push, the runs with a requested major collection had
29.28 MiB less Node anonymous memory and 29.73 MiB less container anonymous
memory at the median. That includes V8's later work. Its heap continued to
shrink between eight and twelve seconds, so this is a point in time. The
container still held 325.31 MiB. The next clone peaked 2.17 MiB higher and took 33 ms
longer, with overlapping ranges. This experiment diagnoses reclaimable memory.
It gives no reason to force collection on every push.

Three alternating pairs on the same four-CPU arm64 Linux host. Both modes use
the tuned embedded engine in `12dee74` and enable Node's `--expose-gc` in the
benchmark container. Only `collect` asks V8 for one asynchronous major collection
after the time-zero readings. The server normally leaves collection to V8.
The client starts its first clone twelve seconds after verifying the pushed
ref. Both modes check the tip and run `git fsck --full --strict` on each clone.

| Workerd, median (range) | V8 scheduling | One requested collection |
| --- | ---: | ---: |
| V8 heap used, MiB | 73.33 (64.73–75.18) | 36.70 (36.70–36.72) |
| V8 heap total, MiB | 83.50 (76.92–86.12) | 44.65 (41.39–44.65) |
| Node external, MiB | 17.69 (17.49–37.97) | 5.56 (5.52–5.57) |
| Of which ArrayBuffers, MiB | 8.05 (7.85–28.33) | 1.53 (1.52–1.53) |
| SQLite pager, MiB | 86.51 (86.51–86.51) | 86.51 (86.51–86.51) |
| Node anonymous, MiB | 252.85 (242.31–263.79) | 223.57 (220.55–225.52) |
| Engine anonymous, MiB | 89.56 (87.84–90.02) | 89.11 (88.96–91.09) |
| Container anonymous, MiB | 355.04 (346.00–364.54) | 325.31 (322.65–331.86) |
| Clone peak, MiB | 375.08 (372.16–378.87) | 377.25 (376.95–386.39) |
| Clone, ms | 6,604 (6,567–6,605) | 6,637 (6,572–6,650) |
| Clone CPU, ms | 2,426 (2,419–2,439) | 2,469 (2,396–2,531) |

The memory readings above are at twelve seconds except the clone peak, which
covers the clone itself. The [individual runs](node-memory-2026-12-12.json)
also include 0, 4 and 8 seconds. Node reports its heap and external memory before
each metrics scrape. ArrayBuffers are included in external memory. The pager
and V8 use memory inside the same process, and the engine is a separate process
in the same container. These readings overlap. Each scrape allocates memory,
and the CPU cost of collection between push and clone falls outside both timers.

Use the [container setup](#reproduce-the-comparison) with `12dee74` as the
baseline and the [runner](../scripts/perf/push-clone.py) from this change.

```sh
python3 scripts/perf/push-clone.py --profile workerd "$WORKERD_REPO" "$BASELINE" engine collect collect engine engine collect
```

## Embedded engine memory on eight CPUs (2026-12-12)

[Follow-up measurements](clone-memory.md) on `fd50ad3` checked the
setting in the running engine. Across twelve pairs per host the median
peak saving was 120.9 MiB with the eight-CPU opt-in and 38.4 MiB with
the four-CPU automatic setting. The eight-CPU server spent 125.5 ms more
CPU per batch. These runs used a warm-up clone. The earlier trials below
started the ten clients without a warm-up.

With two arenas and faster page release, median container anonymous
memory fell from 251.5 to 182.7 MiB before the clones and the sampled
peak fell from 343.4 to 273.0 MiB. Most of the saving was already there
before the first clone. Subtracting each batch's starting memory from
its peak gives a median increase of 91.3 MiB by default, 89.2 MiB with
two arenas and 81.3 MiB with four.

Both settings lowered the sampled peak in every round. The two-arena
batch ran faster than default in three rounds and slower in three.
We did not measure allocator lock waits. On Linux hosts above four
CPUs the two-arena setting is available with `GROVE_LOW_MEMORY=engine`.
The default stays unchanged.

We gave the server eight of the twelve Linux CPUs on the same M4 Pro
used for the [12-CPU runs](#embedded-engine-memory-on-12-cpus-2026-12-12).
We used all six orders of the three settings. Each batch started a fresh
container, pushed express, checked the tip and waited twelve seconds.
Ten Git clients on the Mac then cloned at once, without a warm-up clone.
The two- and four-arena settings both used 500 ms dirty decay and zero
muzzy decay. The default column used jemalloc defaults. All three kept
the 32 MiB block cache.

| Median (range) across six batches | Default | Two arenas | Four arenas |
| --- | ---: | ---: | ---: |
| Before clones, MiB | 251.5 (246.6–279.2) | 182.7 (177.7–198.3) | 195.2 (188.8–206.8) |
| Engine before, MiB | 123.9 (116.3–142.8) | 55 (53.3–56.6) | 64.1 (58.6–78) |
| Clone peak, MiB | 343.4 (340.5–371.5) | 273 (270–279.1) | 279.4 (269.5–283.7) |
| After clones, MiB | 288.1 (271.3–334.4) | 206.2 (195.1–229.9) | 221.2 (210.7–268.5) |
| Batch wall, ms | 3,480.5 (1,703–6,382) | 3,489.5 (1,607–6,746) | 3,093 (1,843–4,626) |
| Container CPU, ms | 2,694.5 (1,744–4,912) | 2,084.5 (1,635–6,489) | 2,312 (1,668–4,427) |
| Client p50, ms | 3,386 (1,621–6,190) | 3,300 (1,521–6,598.5) | 2,867.2 (1,782–4,597.5) |
| Client p95, ms | 3,476 (1,694–6,293) | 3,475.5 (1,602–6,721) | 3,077 (1,834–4,616) |
| Longest sampling gap, ms | 44.5 (31–107) | 57 (37–105) | 40.5 (31–77) |

The client p50 is the median of ten times within each batch. The
nearest-rank p95 of ten is the slowest client. The table summarizes
these per-batch numbers. The [12-CPU table](#ten-express-clones-at-once)
pools clients instead. The clone peak covers the interval between probes,
including the starting sample. A Node timer sampled cgroup anonymous
memory every 25 ms when the event loop could run. The gaps show how
long a spike could go unnoticed. All 180 clones matched the pushed tip
and passed `git fsck --full --strict` outside the timers.

To repeat, use the [Docker Desktop setup](#repeat-on-docker-desktop)
with just express. The [recorded runner and rows](allocator-8cpu-2026-12-12.json)
apply the allocator settings directly to `12dee74`. In a separate
eight-CPU run we mounted the new startup module, set only
`GROVE_LOW_MEMORY=engine` for allocator tuning and checked the exact
`_RJEM_MALLOC_CONF` value after startup. The push, clone, tip check
and strict fsck passed.

```sh
python3 - <<'PYTHON'
import hashlib, json, os, subprocess, sys
from pathlib import Path
data = json.loads(Path("docs/allocator-8cpu-2026-12-12.json").read_bytes())
rows = data["rows"]
lines = "".join(json.dumps(row) + "\n" for row in rows)
assert hashlib.sha256(lines.encode()).hexdigest() == data["rowsSha256"]
script = Path(os.environ["W"], "eight.py")
script.write_text(data["script"])
assert {row["runner"] for row in rows} == {hashlib.sha256(script.read_bytes()).hexdigest()}
subprocess.run([sys.executable, script, "8", *[row["mode"] for row in rows]], check=True)
PYTHON
```

## Embedded engine memory on 12 CPUs (2026-12-12)

On a second host the container held 241.6 MiB less anonymous memory
twelve seconds after a workerd push with two jemalloc arenas and faster
page release. The engine accounted for most of the difference. Container
memory fell in all three pairs on workerd and all three on express.
These are snapshots after the push. We did not measure the push peak here.

### One push and one clone

We used Grove at `12dee74` on Docker Desktop with 12 Linux arm64 CPUs.
The Git client ran on the same M4 Pro. Both configurations kept the
32 MiB block cache. At 12 CPUs this version of Grove leaves jemalloc
at its defaults. The other configuration uses the
[four-CPU settings](#embedded-engine-memory-after-a-push-2026-12-12).
We reversed the order between pairs. Values are medians and ranges.

| Three pairs per repository | Default | Two arenas and faster release |
| --- | ---: | ---: |
| express, container MiB | 279.3 (260.2–289) | 178.8 (177–182.5) |
| express, engine MiB | 149.8 (130.4–161.6) | 52.9 (52.7–58.4) |
| express, Node MiB | 112.7 (110–115.3) | 109.6 (109.2–110.2) |
| express, push ms | 866 (822–906) | 920 (844–1,194) |
| express, clone ms | 367 (358–380) | 375 (351–448) |
| workerd, container MiB | 534.7 (488.8–543.9) | 293.1 (292.4–293.5) |
| workerd, engine MiB | 329.7 (278.6–340) | 86.3 (81.1–86.5) |
| workerd, Node MiB | 190.4 (186.1–193.9) | 193 (191.7–197.2) |
| workerd, push ms | 26,194 (25,903–30,449) | 25,545 (25,375–25,786) |
| workerd, clone ms | 3,164 (2,784–4,571) | 3,013 (2,941–4,001) |

### Ten express clones at once

In a separate run we tried each possible order of three settings once.
Every round used a fresh container per setting. We measured anonymous
memory twelve seconds after the pushed tip check, then again after the
ten clones. The CPU interval includes the cost of reading the cgroup
counter. Batch times include starting the Git processes.

| Six batches per setting | Default | Faster release only | Two arenas and faster release |
| --- | ---: | ---: | ---: |
| Container before, MiB | 297 (274.3–311.4) | 278.8 (260.8–299.5) | 182.1 (177.7–218.4) |
| Engine before, MiB | 167.4 (152.7–173.3) | 154.6 (135.4–164.9) | 55.8 (52.8–64.4) |
| Container after, MiB | 321.7 (286.9–350.5) | 302.5 (286.4–337.5) | 205.7 (195.6–231.9) |
| Batch wall, ms | 3,789.5 (2,691–4,821) | 3,247 (1,909–11,407) | 3,602 (1,631–8,278) |
| Container CPU, ms | 3,037.5 (2,039–3,556) | 2,648 (1,715–7,187) | 2,842 (1,618–5,984) |
| Client p50 / p95, ms | 3,471.5 / 4,782 | 3,158.5 / 11,367 | 3,370.0 / 7,865 |

The client times pool 60 clones per setting. The p95 is the 57th sorted
time. Ten clients share each batch, so there are only six independent
starts per setting. Two arenas lowered container memory before and after
the batch in every round. The batch ran faster three times and slower
three times. In round four both allocator overrides had a slow batch.
That one round supplied the upper tail of both groups. We did not record
allocator lock waits, and the shared host had variable load. These
measurements support a memory saving but leave contention unresolved.
Keep the four-CPU cutoff while testing more arena counts.

### Repeat on Docker Desktop

The [data](allocator-12cpu-2026-12-12.json) include the original scripts,
run orders, image IDs and SHA-256 digests. Use a disposable directory
`W` with `express.git` and `workerd.git` pointing to the repositories
at the [recorded tips](#reproduce-the-comparison). Export `W` as an
absolute path. Build a copy of `12dee74` in `$W/mac` with the release
addon and frozen install from that section, using Docker in place of
Podman. Make `node:22-bookworm-slim` available locally and leave loopback
port 39782 free. The scripts mount the checkout read-only and write a
temporary copy of the startup module to `$W/host2-start.ts`.

```sh
python3 - <<'PYTHON'
import hashlib, json, os, subprocess, sys
from pathlib import Path
data = json.loads(Path("docs/allocator-12cpu-2026-12-12.json").read_bytes())
for name in ("express", "workerd", "ten"):
    group = data[name]
    rows = group["rows"]
    lines = "".join(json.dumps(row) + "\n" for row in rows)
    assert hashlib.sha256(lines.encode()).hexdigest() == group["rowsSha256"]
    script = Path(os.environ["W"], name + ".py")
    script.write_text(group["script"])
    assert {row["runner"] for row in rows} == {hashlib.sha256(script.read_bytes()).hexdigest()}
    subprocess.run([sys.executable, script, *[row["mode"] for row in rows]], check=True)
PYTHON
```

All 192 clones matched the pushed tip and passed `git fsck --full --strict`
outside the timers. The three experiments used the same release addon
as the four-CPU baseline. They ran on a different host with a different
client and Node version. Compare settings within each experiment only.

## Embedded engine memory after a push (2026-12-12)

Grove's median container peak during a workerd push fell by 99.45 MiB (18.7%).
Twelve seconds after the push, the embedded engine held 45.32 MiB less anonymous
memory (33.9%). The container held 43.26 MiB less (10.6%). The median push took
142 ms longer (1.2%) and the first clone took 39 ms longer (0.6%). All five pairs
had lower peak memory. Four of the five took longer to push.

Both builds kept the 32 MiB block cache and the default SQLite pager. The only change
between them was Grove's embedded-engine startup. On Linux with at most four CPUs
available to Node, Grove sets `_RJEM_MALLOC_CONF=dirty_decay_ms:500,muzzy_decay_ms:0,narenas:2`
for RivetKit 3.1.1's engine when the host has left it unset. An explicit configuration
takes precedence. See the [startup rules](design.md) for the scope of the setting.

### Where memory fell

Five pairs on workerd. Each cell gives the median and the range. Time zero is just
after checking the pushed ref with `git ls-remote`. The client waits twelve seconds before
cloning. Server CPU includes Node and the engine.

| Workerd | Original startup | Two arenas and faster release |
| --- | ---: | ---: |
| Push peak, MiB | 533.05 (506.62–545.67) | 433.60 (427.26–439.27) |
| Engine anonymous at 0 s, MiB | 229.67 (215.98–247.65) | 131.88 (131.01–135.50) |
| Engine anonymous at 12 s, MiB | 133.62 (125.04–138.04) | 88.30 (87.68–89.18) |
| Engine allocator resident at 12 s, MiB | 144.13 (131.17–148.25) | 90.73 (89.71–92.23) |
| Engine block cache at 12 s, MiB | 31.99 (31.99–31.99) | 31.99 (31.99–31.99) |
| Node anonymous at 12 s, MiB | 267.30 (261.73–267.89) | 265.02 (194.54–268.66) |
| Container anonymous at 12 s, MiB | 408.81 (408.14–418.57) | 365.55 (295.14–369.80) |
| Clone peak, MiB | 420.72 (418.75–435.09) | 377.34 (340.78–382.75) |
| Push, ms | 11,790 (11,735–11,837) | 11,932 (11,829–12,490) |
| Push CPU, ms | 16,897 (16,779–17,245) | 17,092 (16,940–17,915) |
| Clone, ms | 6,593 (6,564–6,760) | 6,632 (6,545–6,742) |
| Clone CPU, ms | 2,436 (2,409–2,750) | 2,534 (2,461–3,095) |

The engine and Node columns in the [raw trials](engine-memory-2026-12-12.json) use
Linux `RssAnon`. Container peaks and snapshots use the cgroup's anonymous memory.
The engine reports jemalloc's resident estimate as `rivet_process_allocator_bytes`
with `kind="committed"`. Its block cache is part of that footprint. The gauges overlap,
use different accounting and are sampled in sequence. Never add them together.
The temporary probe reads the same metrics from each build at 0, 4, 8 and 12 seconds.

At twelve seconds the pager read 86.51 MiB and the block cache 31.99 MiB in every
run. Two of the tuned runs also saw the Node heap fall to 38.73 MiB, compared with
about 76 MiB in the other three. This makes the lowest container readings a poor
estimate of the effect of the allocator on its own. Both runs remain in the table.

### Cost under concurrency

Three pairs on express, without the probe or the twelve-second pause. Each run cloned
once, waited one second and started ten clients together.

| Express | Original startup | Two arenas and faster release |
| --- | ---: | ---: |
| Push peak, MiB | 272.05 (259.20–286.00) | 235.37 (234.55–243.90) |
| Clone peak, MiB | 280.57 (260.98–291.48) | 237.79 (233.66–244.33) |
| Push, ms | 2,129 (2,071–2,287) | 2,109 (2,092–2,158) |
| Push CPU, ms | 3,256 (3,232–3,449) | 3,147 (3,141–3,204) |
| Clone, ms | 687 (686–693) | 680 (667–695) |
| Clone CPU, ms | 380 (376–403) | 330 (307–346) |
| Ten concurrent clones, peak MiB | 312.50 (303.17–328.16) | 278.25 (276.26–285.36) |
| Ten concurrent clones, ms | 3,389 (3,341–3,411) | 3,463 (3,441–3,472) |
| Ten concurrent clones, CPU ms | 2,305 (2,208–2,383) | 2,432 (2,374–2,493) |

All three batches peaked lower and took longer. The median peak fell 34.25 MiB
(11.0%), and median wall time increased by 74 ms (2.2%). The host ran both clients
and server on four CPUs. These runs give no measure of contention on larger machines
or the tail latency of a long-running service.

### Repeat the allocator comparison

Use the [same baseline, source tips and release build](#reproduce-the-comparison).
The `sql` mode mounts the store over `06df19f`. The `engine` mode also mounts
`packages/rivet/src/start.ts` from this checkout. Both commands use the same
[runner](../scripts/perf/push-clone.py). The JSON records hashes for both startup
files before instrumentation, the runner, the store changes and the release addon.
Each run used a fresh container. Each pair reversed the order of the previous pair.
All 76 clones matched the pushed tip and passed `git fsck --full --strict` outside
the timed section.

```sh
python3 scripts/perf/push-clone.py --profile workerd "$WORKERD_REPO" "$BASELINE" sql engine engine sql sql engine engine sql sql engine
python3 scripts/perf/push-clone.py express "$EXPRESS_REPO" "$BASELINE" engine sql sql engine engine sql
```

## Paired Git runs and memory after a push (2026-12-12)

On the same arm64 host, Grove took 1.40 times as long as Git to push workerd.
The first clone took 6.60 s against 7.26 s. Both servers ran in their own
fresh 3 GiB container, one at a time. Each pair reversed the order of the previous pair.

### Current store against plain Git

Medians of five runs per server. The time ranges give the fastest and slowest runs.
Memory is the server container's anonymous memory in MiB,
including the embedded engine for Grove and lighttpd and its Git children for Git. File-backed
pages, including memory-mapped packs, are outside this metric. The client shares the machine
but runs outside the server container.

| Operation | Grove, ms | Git, ms | Grove peak MiB | Git peak MiB |
| --- | ---: | ---: | ---: | ---: |
| workerd push | 11,837 (11,561–12,025) | 8,484 (8,426–8,571) | 509.09 | 59.56 |
| workerd first clone | 6,599 (6,581–6,687) | 7,263 (7,178–7,358) | 535.52 | 79.35 |
| express push | 2,134 (2,069–2,187) | 967 (946–982) | 283.71 | 9.53 |
| express first clone | 691 (675–692) | 769 (764–781) | 295.96 | 11.54 |
| express ten clones | 3,406 (3,390–3,443) | 3,274 (3,247–3,279) | 323.43 | 109.30 |

The ten clones started one second after the first clone. The server already held
276.30 MiB for Grove and 0.72 MiB for Git. Taking the peak minus the starting
value in each trial gave median increases of 47.16 and 108.57 MiB. This separates
the warm footprint from the increase during the batch. It cannot attribute bytes to a
single clone. These trials sample four times as often as the [full benchmark](benchmarks.md)
and go straight from a first clone to ten concurrent clones. The full benchmark also
makes small pushes before that batch. Compare servers within each experiment.

### What stayed resident

In separate trials, the first clone starts 12 seconds after `ls-remote` verifies the pushed tip.
The profiler asks the running registry for the SQLite pager
gauge and Node for heap and external memory at 0, 4, 8 and 12 seconds. It reads Linux
`RssAnon` for the Node and engine processes and `memory.stat` for the container. The pager
is part of the server footprint. The gauges overlap and must not be added together.
Collecting metrics allocates memory too, so both sides use the same probe.

**Release after five seconds.** In three pairs the median pager reading at eight seconds fell
from 86.51 MiB to zero. At twelve seconds the Node process still held 263.09 MiB against
265.21 MiB, and the container held 412.72 MiB against 405.69 MiB. The next clone used
3,279 ms of container CPU against 2,639 ms. Grove keeps RivetKit's original idle timeout.

**Limit the process pager.** At twelve seconds, the 48 MiB budget saved 38.51 MiB in the
pager and 20.35 MiB in Node's anonymous memory. The engine used more memory, leaving
only a 2.44 MiB difference in the container medians. Container readings overlapped
(403.83–405.62 MiB by default, 373.45–404.42 MiB with the cap). The next clone used
28% more server CPU and peaked nearly 79 MiB higher. Keep the default for this workload.
To test the smaller budget with `scripts/dev.sh`, set `GROVE_LOW_MEMORY=pager`.

| Workerd, median of three per setting | Default pager | 48 MiB budget |
| --- | ---: | ---: |
| Push, ms | 11,792 | 11,848 |
| Peak during push, MiB | 505.79 | 505.15 |
| Pager at 12 s, MiB | 86.51 | 48.00 |
| Node anonymous at 12 s, MiB | 264.21 | 243.86 |
| Engine anonymous at 12 s, MiB | 126.72 | 143.19 |
| Container anonymous at 12 s, MiB | 404.24 | 401.80 |
| Clone after 12 s, ms | 6,638 | 6,680 |
| Clone server CPU, ms | 2,568 | 3,276 |
| Peak during clone, MiB | 420.25 | 499.11 |

### Reproduce the comparison

[Trial data](git-and-pager-2026-12-12.json) and [runner](../scripts/perf/push-clone.py).
Linux arm64, four CPUs, 7,720 MiB RAM. Client Git 2.53.0, Git server 2.39.5, Node 22.23.5
and RivetKit 3.1.1. The source tips are express master at `43fca52d` and workerd main at
`ca34b08b`. Grove starts from `06df19f` with this checkout's `packages/store/src` mounted
read-only. The runner records image IDs, source tips and its own SHA-256 digest on every
row. The five-second release trial used an earlier runner before the pager mode was added.
The [engine experiment](#embedded-engine-memory-after-a-push-2026-12-12) later extended the
runner to sample two more gauges. Its SHA-256 differs from the one recorded here.
We repeated all five workerd pairs after finishing the runner and excluded the development
runs. To verify a group's digest, join its original JSON rows without array indentation or
trailing commas, ending each row with a newline.

Build the baseline addon in release mode. The test
raises the three workerd limits as in the full benchmark. The harness checks the remote
tip and every clone's HEAD and runs `git fsck --full --strict` outside the timers. Peaks
include the endpoints and 25 ms samples. Short spikes can fall between samples.

Use Linux with Podman, Python 3.9 or later, a readable cgroup v2 hierarchy and port 39781 free.
Run from this checkout, with `WORKERD_REPO` and `EXPRESS_REPO` pointing to local Git
repositories. To reuse locally available images by ID, pass `--node-image` and
`--git-image` with the values in the data. Building the same tags later can give
different binaries.

```sh
BASELINE=$(mktemp -d)
git archive 06df19f | tar -C "$BASELINE" -xf -
podman run --rm -e RUSTUP_TOOLCHAIN=1.99.1 -v "$BASELINE:/w" -w /w \
  docker.io/library/rust:1.99.1-slim-bookworm scripts/build-addon.sh --release
podman run --rm -v "$BASELINE:/w" -w /w docker.io/library/node:22-bookworm-slim \
  sh -c 'corepack enable && pnpm install --frozen-lockfile'
podman build -t localhost/grove-perf-git -f scripts/perf/git.Containerfile scripts/perf
python3 scripts/perf/push-clone.py express "$EXPRESS_REPO" "$BASELINE" sql git git sql sql git git sql sql git
python3 scripts/perf/push-clone.py workerd "$WORKERD_REPO" "$BASELINE" git sql sql git git sql sql git git sql
python3 scripts/perf/push-clone.py --profile workerd "$WORKERD_REPO" "$BASELINE" release sql sql release release sql
python3 scripts/perf/push-clone.py --profile workerd "$WORKERD_REPO" "$BASELINE" pager sql sql pager pager sql
```

## Direct Node startup and publishing a checked pack (2026-12-12)

This earlier experiment used a version of `publishPacks` that consumed the index as it
counted checked ids. The current version preserves the index so that a rollback and retry
can reuse it. The numbers here describe the earlier build.

Ten concurrent express clones added about 44 MiB to an already warm server. Starting Node directly
saved 43 MiB at peak, almost all of it before the clones started. On workerd, skipping redundant
quarantine SQL saved 0.63 s per push. These are separate comparisons. The [full benchmark](benchmarks.md)
used a different checkout and sampling interval.

### Starting the server

Medians in MiB across three fresh containers per command, with the original store in both.
After pushing express, clone once, wait a second, then start ten clones together.

| Container anonymous memory | npx tsx | Direct Node |
| --- | ---: | ---: |
| Idle before creating the repository | 171.23 | 111.48 |
| Immediately before ten clones | 317.22 | 278.73 |
| Peak during ten clones | 363.07 | 319.84 |
| Increase during ten clones | 43.21 | 44.74 |

The last row takes each run's peak minus its own starting value before taking the median.
The ranges overlap (40.60–52.59 and 41.11–49.03 MiB). This gives little reason to change
the per-clone buffers. The ten clones took 3.54 and 3.46 s respectively. Both commands
use the same young heap limit. Direct Node loads tsx in the server process, so npm and the
tsx CLI do not have to stay resident.

### Publishing the workerd push

Medians across five fresh containers per version, with direct Node in both.

| Measure | Original SQL | Skip redundant SQL |
| --- | ---: | ---: |
| Push, wall ms | 13,422 | 12,794 |
| Store the pack, log ms | 10,771 | 10,777 |
| Check and move refs, log ms | 1,455 | 807 |
| Push, container CPU ms | 19,437 | 18,461 |
| Push, peak container anonymous MiB | 546.32 | 515.48 |

The ref transaction took 1,374–1,470 ms before and 783–822 ms after. Peak memory ranges
overlapped (534.87–556.28 and 508.99–537.42 MiB). For a large check,
one existence query can replace a delete per 400 ids when the quarantine table is empty.
If the successful moves checked every distinct id in the new pack, there is also no need
to serialize the checked list and scan the pack for leftovers. The [Git tests](../packages/store/test/batches.test.ts)
check the SQL for 4,002 objects and exercise a partially published pack with two refs at the same tip.

### Keeping the check in Rust, experiment only

In a separate build the pack stream owned the check until the last batch. It offered commit,
tree and tag bodies directly to the Rust check and passed only object metadata to JavaScript.
Both builds used direct startup and the new SQL. In three pairs the median workerd push went
from 12,823 to 12,468 ms and the median peak from 524.70 to 518.27 MiB. The individual pushes
saved 536, 24 and 269 ms. The memory ranges overlapped.

The replay covers the two changes above. It excludes this fixture-only prototype, which used
a fixed 64 MiB check budget and omitted the fallback when the check runs out of space while
accepting offers. The saving is small enough to keep the current binding until that fallback
and the transfer of ownership can be tested together.

### Method and rerun

[Individual runs and source hashes](push-clone-2026-12-12.json). Linux arm64, four CPUs, Git 2.53.0,
Podman with a 3 GiB limit, Node 22.23.5 and RivetKit 3.1.1. Each pair reverses the order of the
previous pair. The server runs in its own container with a fresh embedded engine. The client runs
on the same machine outside the container. Sample cgroup v2 anonymous memory every 25 ms and at
the endpoints. A short peak can fall between samples. Time the push and clones separately.
Check the remote ref and each clone's HEAD against the source tip, then run `git fsck --full --strict`
in every clone outside the timers.

The original runners were temporary scripts. The JSON preserves each row, lists source tips
once per workload and records the runner hashes where available. The launcher runner was
revised before it was hashed. The maintained replay below was written later. It records
the tip on every row and does not include the experimental binding.

Run [the replay](../scripts/perf/push-clone.py) from this tree on Linux with Python 3, Podman,
port 39781 free and a separate baseline directory. Prepare that directory at `06df19f` with
`pnpm install --frozen-lockfile` and `scripts/build-addon.sh --release` for the container's platform.
Set `EXPRESS_REPO` and `WORKERD_REPO` to local copies with master at `43fca52d` and main at
`ca34b08b` respectively. The `sql` mode mounts the current store source over the baseline, so it tests the revised index.
The replay also records the push log timings for express, which the first experiment omitted.

```sh
python3 scripts/perf/push-clone.py express "$EXPRESS_REPO" "$BASELINE" launcher direct direct launcher launcher direct
python3 scripts/perf/push-clone.py workerd "$WORKERD_REPO" "$BASELINE" direct sql sql direct direct sql sql direct direct sql
```

## Workspace actor on Apple M4 Pro (2026-12-11)

One warm run per host on this Mac, Node 24.23.0, RivetKit 3.1.1 and the release addon,
with the client in a separate process. The working tree was based on `afde0a4`.
Each run started a fresh local engine with a 32 MiB block cache. The workspace ran first.
The two columns measure different APIs on the same code. They do not measure a speedup
from the memory fixes.

| Operation | Samples | Repository actor, ms | Workspace actor, ms |
|---|---:|---:|---:|
| First tree, 10,000 files | 3 | 750.30 | 799.76 |
| Commit 1–5 files | 1,000 | 11.11 | 10.91 |
| Read a small file at the tip | 50 | 1.55 | 2.37 |
| Read 4 MiB at the tip | 10 | 24.46 | 16.67 |
| Log 50 commits | 20 | 2.42 | 2.22 |
| Diff 100 commits, 308 paths | 20 | 15.85 | 15.65 |
| Fork | 5 | 163.40 | 51.49 |
| First commit on the fork | 5 | 141.19 | 165.07 |

All times are medians. The same seeded workload wrote 16,848,035 bytes in the first
tree and changed 3,062 files over the next 1,000 commits. The workspace resolves the ref
and checks file size before reserving room and streaming bytes. The repository returns
base64 in an action. Fork timings include the namespace operation for the repository
and the native actor fork through `forkWorkspace` for the workspace. Five observations
give little evidence about tails.

Build with `scripts/build-addon.sh --release`. For the workspace, start the demo with
`pnpm --dir demo/workspace start`. In another terminal run
`pnpm --filter grove-rivet bench:workspace --warm-only`. For the other column stop the
demo, run `pnpm --filter grove-rivet start` with fresh engine storage and add
`--repository` to the benchmark command. Set `RIVETKIT_STORAGE_PATH` to a new temporary
directory for each server. Both commands use the default local engine endpoint unless
`RIVET_ENDPOINT` is set. The benchmark removes the actors created for its own run.

## Round 4 merged: index rows 10,000 a transaction after the first 2,000, the pumped response, the `thinned` mark, offers a MiB at a time (2026-12-10, the round-3 tree against the merge; the Hetzner server, grove on Rivet beside plain git)

Small operations on expressjs/express, one run: `SCORE time 1.075 cpu 1.741` (clone 634 / 631 ms,
fetch 71 / 60, ls-remote 37 / 35, push 67 / 63; server CPU 245 / 111, 56 / 31, 26 / 18, 59 / 37);
guard: grove's RSS 5 s after the push 218 MiB, push peak 333 MiB, 10 clones peak 345 MiB, whole
push 2,017 ms, idle clone 829 ms.

cloudflare/workerd, one run a column:

| | round-3 tree | merge, run 1 | merge, run 2 |
|---|---|---|---|
| push, whole repository | 14,771 ms | 12,469 ms | 12,249 ms |
| push: storing objects (log) | 12,247 ms | 10,067 ms | 9,866 ms |
| push, whole repository: server CPU | 23,281 ms | 17,595 ms | 17,259 ms |
| push: container anon peak | 654 MiB | 529 MiB | 523 MiB |
| 5 s after: container anon | 519 MiB | 415 MiB | 425 MiB |
| 5 s after: grove's process RSS | 332 MiB | 310 MiB | 318 MiB |
| 5 s after: the engine's RSS | 240 MiB | 156 MiB | 160 MiB |
| 4 clones at once: container anon peak | 699 MiB | 430 MiB | 423 MiB |
| 4 clones at once: server CPU | 7,821 ms | 7,472 ms | 7,310 ms |
| 4 clones at once: total | 16,080 ms | 15,820 ms | 16,000 ms |
| clone, awake | 6,525 ms | 6,520 ms | 6,495 ms |
| clone, awake: server CPU | 2,416 ms | 2,988 ms | 2,393 ms |
| fetch, one new commit | 86 ms | 87 ms | 82 ms |
| fetch, one new commit: server CPU | 73 ms | 79 ms | 78 ms |

Forks on express, one run (round-3 tree in brackets): first push to a fork, 4 at once, p50 / p99
623 / 682 ms (690 / 724); a fork's own time p50 158 ms (181); a fork's call, 8 at once, p50 /
slowest 222 / 486 ms (246 / 621); clone of a fork 858 ms (1,066).

## A push's index rows 10,000 a transaction, where they were 2,000 (2026-12-10, the round-3 tree against the change; the Hetzner server, grove on Rivet beside plain git)

Each `located` row adds an entry at a random place in the index on `oid`, so every transaction of
rows rewrote most of that index's pages. On a local engine, workerd's push (140,304 objects) spent
3.0 s in 71 transactions of rows and 1.0 s in 15; the engine's CPU fell from 4.7 to 2.2 s. On the
server, one run each:

| workerd, whole push | before | after, run 1 | after, run 2 |
|---|---|---|---|
| push, wall | 14,771 ms | 12,569 ms | 12,844 ms |
| storing objects (log) | 12,247 ms | 10,106 ms | 10,327 ms |
| server CPU | 23,281 ms | 17,809 ms | 18,246 ms |
| container anon peak | 654 MiB | 555 MiB | 538 MiB |

In the merge, the first 2,000 rows still go in a transaction of their own while the pack is
unwritten, so a small push's one transaction keeps its bound of 2,000 objects (it also writes
`quarantine` and `parents` rows and their index pages, which a larger one could take toward Rivet's
limit on a transaction's changed pages); rows after it go 10,000 a transaction.

## What grove's process holds at the end of storing a workerd push (2026-12-10, the round-3 tree; a local engine on this Mac)

Near the end of storing cloudflare/workerd's `main` (141,381 objects), by `malloc_history` of the
process with stack logging, one run, in MiB: RivetKit's pager cache 93 (111 at the end of the check),
ArrayBuffers 26 (the pack's 56 held blocks 14, the offers' buffer 8), the stream's delta bases 16.8,
the check's names 16 (2.8 million tree entries, 4 bytes each, in a vector of 4 million) and its nodes
and ids 13, the stream's index of entries 12.2; V8's heap was 83 MiB at most, 37 of it live once the
push was over. Without RivetKit's pager cache (`RIVETKIT_SQLITE_OPT_PAGER_PROCESS_CACHE_KIB=1024`)
the process's peak footprint fell from about 423 to 297 MiB and the push took 88 s against 25.

Bodies are now offered to the push's check 1 MiB at a time (`OFFER_RUN_BYTES`) rather than in an
8 MiB buffer held for the whole of storing; no change in memory is claimed for it. Not kept: delta
bases at 8 MiB rather than 16 (`BASE_BYTES`). A base over half the cache is never kept, and a delta
chain over bases of 4 to 8 MiB is then rebuilt from the pack at each delta and charged each time:
pushes of 24 to 40 versions of a 5 to 6 MiB file accepted at 16 MiB were refused at 8 ("the request
inflates to over 1024 MiB").

## Where the benchmark's CPU spikes come from: the engine's deletion sweep and its compactions (2026-12-10, the tree of the section below; a local engine on this Mac, RivetKit 3.1.1)

Single runs on the server have shown a fetch's CPU at 140 to 243 ms (56 to 90 otherwise) and a small
push's at 120 to 133 (58 to 77) with wall time unchanged, on code that touched neither. The cause was
looked for by replaying `scripts/perf.sh`'s order against a local engine (five whole pushes of express
to five repositories with its 5 s sleeps, four deleted, `info`, 5 ls-remote, 5 clones, two more clones,
5 times a small push then a fetch), with `ps` of grove's process by thread and of `rivet-engine`
around every operation, `--trace-gc`, and the engine's own metrics (it serves Prometheus text on its
port plus 10, `/metrics`) each second. 12 replays: 8 as the benchmark runs, 3 without the four
deletions, 1 with 60 s of pause before the rows.

It is not the store's gc: `info`'s `gcAt` was null before the rows and after them, so none was
scheduled at the wake and none was pending, and the three replays whose log was read have no `gc done`
line. It is not V8: in the push and fetch rows grove's whole process used 0 to 40 ms an operation, and
40 to 100 on the first push after the wake, in every replay. It is `rivet-engine`, whose CPU around an
operation is normally 0 to 10 ms (ls-remote), 10 to 40 (clone) and 0 to 20 (small push, fetch), and
which does two things in the background, both seconds after what caused them:

- **A deletion sweep on a 10 s tick.** The tick after a repository's actor is destroyed removes its
  rows from the engine's store (`rivet_depot_filesystem_delete_rows_total` rises by 5,726 for one
  express repository, a database of 3,311 pages; `rivet_depot_cold_delete_sweep_results_total` by 1),
  with up to 3,200 reads of its SSTs to do it (`rivet_depot_object_store_request_bytes_count{op="get",source="sst"}`):
  300 to 960 ms of engine CPU inside one or two seconds, then a memtable flush. The ticks were
  10.0 s apart, and a repository's rows went 4 to 16 s after its deletion (9 to 16 s in four trials
  of one push and one delete). The benchmark deletes its fifth repository just before `info`, so
  that sweep falls in the 16 s after, which is where its rows are.
- **SlateDB compactions of what the whole pushes wrote**, 12 to 49 MiB of output each
  (`rivet_depot_cold_store_slatedb_bytes_total{stat="compacted"}`), 150 to 550 ms of engine CPU in
  each second one runs, 5 to 20 s after the push or the sweep's flush that filled level 0.

| replay | what the engine did inside the rows | the operations under it: engine CPU, ms |
|---|---|---|
| as the benchmark, 7 with the metrics | the sweep's tick inside the rows in 5 of 7; a compaction inside them in 2 | a clone 210 to 540 (10 to 40 otherwise); a small push 180 (10 otherwise); an ls-remote 60 |
| no repository deleted, 3 | no sweep; compactions of 97 MiB over 5 s in 1 of 3 | clones 340 and 720 |
| 60 s of pause before the rows, 1 | a flush and a compaction of 0.1 MiB | only the first of each kind above normal |

With the pause nothing ran under the rows, and without the deletions no sweep ran, so what precedes the rows
causes both. What was not reproduced is a whole bad row: a row is a median of five, and in no replay
were three of the five small pushes or three of the five fetches under a burst (at most 2 operations
of the 10; a burst here is at most a second of 30 to 70% of one core, and the ten operations take 1.3
to 2.5 s). The server's cores are slower and its rows spread wider by the `podman exec` around each
operation; to see it there, log every 200 ms beside a run the engine's and grove's `utime + stime`
from `/proc/<pid>/stat` and the three counters above, and line them up with `podman logs -t`'s times
of `push stored` and `fetch planned`. A run with `BIG_RUNS=1` deletes nothing before its rows and
pushes once.

To see a sweep alone: start grove on a local engine, push express to a new repository, wait 30 s,
delete the repository (`scripts/many.ts delete`), and print `ps -o cputime= -p <rivet-engine>` and
`rivet_depot_filesystem_delete_rows_total` each second: within 15 s one second shows 300 to 700 ms
and the counter's step.

The first small push and the first fetch after a wake are a different cost and a fixed one: the
actor's page cache is empty, the fetch asks the engine for 233 pages (950 KiB) it reads from SSTs,
and the engine spends 50 to 150 ms on that fetch and 20 to 60 on that push, against 0 to 20 for the
four after. One in five does not move a median.

What the store hands the engine during a whole push was measured too, since compaction follows it:
22.5 MiB of pages for express, whose database ends at 13.6 MiB (3,311 pages). The 9 MiB over are the
`located_oid` index rewritten by each of the 17 transactions that write the index rows 2,000 at a
time, ids being in no order. With the rows held to one transaction (not kept), the engine was handed 13.2 MiB and flushed
12.2 where it flushed 20.6, its CPU during the push was 180 to 200 ms where it was 240 to 400, the
push's wall 2,703 to 2,708 ms where it was 2,777 to 2,864, and the engine's CPU in the 25 s after was the
same (290 to 500 ms either way): a compaction's output is the pages that survive, which did not
change. It would not have moved the rows, so it was not made.

## `gitRoute` over a kept connection, a fetch that reads the trees on the paths that changed, a small push in one transaction, and a clone framed from the shared run (2026-12-10, the tree of the section below against the changes; the Hetzner server, grove on Rivet beside plain git)

The same four operations as the section below, five times each, wall and the container's CPU,
grove / plain git, medians: the two runs of the section below's tree, and the four changes together,
measured three times, one run after the other.

| | before, first run | before, second run | after, first run | after, second run | after, third run |
|---|---|---|---|---|---|
| clone, awake: wall ms | 651 / 631 | 654 / 626 | 643 / 625 | 652 / 630 | 646 / 641 |
| fetch, one new commit: wall ms | 94 / 59 | 97 / 59 | 75 / 60 | 70 / 59 | 70 / 59 |
| ls-remote: wall ms | 46 / 33 | 43 / 34 | 42 / 34 | 39 / 34 | 36 / 34 |
| push, one small commit: wall ms | 90 / 64 | 78 / 64 | 66 / 64 | 71 / 62 | 69 / 64 |
| clone, awake: CPU ms | 373 / 117 | 315 / 115 | 264 / 116 | 324 / 108 | 272 / 112 |
| fetch, one new commit: CPU ms | 111 / 30 | 104 / 33 | 71 / 31 | 65 / 29 | 56 / 32 |
| ls-remote: CPU ms | 41 / 17 | 35 / 17 | 29 / 18 | 26 / 16 | 27 / 19 |
| push, one small commit: CPU ms | 89 / 37 | 77 / 37 | 58 / 37 | 75 / 37 | 62 / 36 |
| geometric mean of the ratios, wall / CPU | 1.340 / 2.876 | 1.276 / 2.466 | 1.131 / 1.905 | 1.127 / 2.169 | 1.081 / 1.796 |
| grove's process 5 s after the push | 227 MiB | 228 MiB | 228 MiB | 229 MiB | 227 MiB |
| the push: container peak | 375 MiB | 369 MiB | 378 MiB | 383 MiB | 371 MiB |
| 10 clones at once: container peak | 394 MiB | 382 MiB | 412 MiB | 392 MiB | 405 MiB |
| the whole push | 2,103 ms | 2,138 ms | 2,142 ms | 2,136 ms | 2,067 ms |
| idle clone | 964 ms | 1,032 ms | 959 ms | 889 ms | 943 ms |

The fetch moved in all three runs by more than runs of one tree differ (wall 94 to 97 ms down to
70 to 75, CPU 104 to 111 down to 56 to 71), and so did the ls-remote's CPU (35 to 41 down to 26 to
29). The push's wall time is under every run before it (66 to 71 against 78 to 90); its CPU and the
clone's read 75 and 324 in the second run, inside what the runs before spread over, so those two
rows are a gain in two runs of three. A single row's CPU still moves by a third between runs of one
tree, and each change was also measured alone, below; rows a change does not reach moved in those
runs as much as the ones it does (a fetch's CPU read 189, 140 and 243 ms and a push's 120 and 133 in
single runs of trees that had not touched them, which nobody has explained).

**`gitRoute` over a kept connection** (`kept-routes.ts`, docs/design.md). Every git request asks
the namespace actor `gitRoute`: twice for an ls-remote or a push, three times for a fetch or a
clone. On a local engine on this Mac (RivetKit 3.1.1, 300 calls a figure, three rounds, the machine
busy) one call as a stateless action took 0.77 to 1.16 ms of wall time and about 1.1 ms of CPU
(0.47 ms in the actor's process, 0.27 ms in the engine, 0.3 ms in the caller); the same action over
an open connection took 0.35 to 0.40 ms and about 0.45 ms of CPU (0.33, 0.03 and 0.1). The request
to the repository's actor through the gateway took 1.4 to 1.9 ms by its key and 1.2 to 1.4 ms by its
actor id, which the front door does not know without asking. Alone on the server, twice: ls-remote
37 / 35 and 37 / 35 ms of wall, 31 / 18 and 26 / 17 of CPU; fetch 85 / 57 and 85 / 59, 83 / 31 and
89 / 32; geometric means 1.168 / 2.339 and 1.134 / 2.167. That was the connection without a
deadline; the merged one drops a connection that has not answered in 2 s, rejects with something
that is not the namespace's answer, or is reported lost, and asks statelessly. Against a local
engine with the merged code: an unknown repository answered `user`/`NOT_FOUND` over the connection
and `git ls-remote` of it through the front door said "repository not found"; a wrong token got no
access; after 75 s without a request the namespace actor had slept (its generation went from 15 to
16), the next request was a stateless action of 37 ms and the one after went over a new connection
in 1.5 ms. RivetKit logs a warning of its own ("unhandled action promise rejection") for every
action a connection rejects, the not-found among them.

**A fetch with common commits reads the trees on the paths that changed, and its want/have walk
reads ahead** (docs/design.md, "The paths", Fetch). Before, such a fetch read every tree of the
commit at the border of what the client has before it chose what to send, and its walk from the
refs to the client's haves read one commit a statement: git's first 16 haves cost 17 statements.
Now the client's trees are read only beside a tree to send under the same path, a depth a
statement, as git's own `pack-objects --sparse` walks them, and the walk asks the parents index for
the nearest ancestors and reads them with the commits asked, each charged to the request's meter as
it is read. Alone on the server, four runs (the first an earlier version of the selection): fetch
wall 90 / 59, 74 / 58, 86 / 57 and 82 / 61 ms; CPU 93 / 32, 189 / 32, 78 / 32 and 80 / 31. The
second run's 189 ms, beside the fastest wall time of the four, is one of the unexplained figures
above.

Where a fetch's time goes on Rivet, on a Mac with a local engine (medians of 30 fetches of one new
commit into a clone of express, with this change and before the kept connection, timed in the front
door and in the actor): of about 80 ms of `git fetch`, the three requests take about 15 ms in grove
and the rest is git's own client (its helper, `unpack-objects`, the connectivity check and
`maintenance`, about 10 ms a process). A GET of `info/refs` takes 3.7 ms, 2.2 of it `gitRoute`;
`ls-refs` 3.9 ms (`gitRoute` 1.6, the actor's `gitHttp` 0.6, the hop the rest); the fetch itself
7.5 ms (`gitRoute` 1.7, `gitHttp` 3.9, the hop and the pack's bytes the rest). The actor's log of
the selection and plan read 4 to 5 ms before the change and 2 to 3 after. With the machine loaded
by other work, two pairs of runs: the actor's `gitHttp` for the fetch 25.6 and 20.5 ms before, 11.7
and 5.4 after. Each statement is a turn through RivetKit's SQLite, and its cost grows with the load.

With the store behind `gitHttp` on `node:http` and `node:sqlite` in one process, the release
addon, real `git fetch` of one new commit into a full clone, medians of 10 or 12:

| | before | after |
|---|---|---|
| expressjs/express (68 directories): statements of the fetch request | 35 | 15 |
| express: the fetch request | 4.9 ms | 2.8 ms |
| express: the process's CPU over `git fetch` | 9.1 ms | 7.1 ms |
| 4,040 directories, 39,156 objects, 321 commits, a file at the root changed: statements | 41 | 14 |
| 4,040 directories: the fetch request | 30.3 ms | 2.6 ms |
| 4,040 directories: `git fetch`, wall; the process's CPU | 96 ms; 37.3 ms | 67 ms; 6.6 ms |
| 4,040 directories, a file four directories down changed: statements | 48 | 21 |
| 4,040 directories, four down: the fetch request | 31.4 ms | 3.6 ms |
| 4,040 directories, four down: `git fetch`, wall; the process's CPU | 100 ms; 36.9 ms | 74 ms; 7.5 ms |

The second repository is made for the measurement: 40 packages of 50 modules, a `src` of three
files in each, 20 commits of one file and 300 of 25 changed files. What the fetch read of the
client's trees grew with the repository's directories and no longer does; every fetch of these
runs ended in a clone that passes `git fsck --strict` and holds the pushed tip.

**A small push in one transaction.** A build that timed the repo actor (not kept; a local engine on
this Mac, 40 one-commit pushes of express each way) showed `receive` at a median of 15.3 ms (mean
18.2) with the pack's end and the ref moves in two transactions and 10.5 ms (mean 10.8) with both
in one: a transaction there cost 8.8 to 10 ms, of which its statements were 1.3 to 3.8.
`gcAfterWrite`, which the push's answer waits for, was one statement and 0.9 ms while a gc alarm is
pending, and no call to the engine, so it stays where it is. Alone on the server, twice: push wall
76 / 66 and 84 / 66 ms, CPU 72 / 36 and 77 / 37, which overlaps the two runs before it: the 5 ms
the local engine shows is less than one run of the benchmark differs from the next.

**A clone's side-band packets framed straight from the shared run** (`SendOptions.shared`,
docs/design.md, "Stored packs"). A clone of a stored pack copied each 256 KiB of a shared run for
the fetch, joined four copies into 1 MiB and framed that into side-band packets: three allocations
of the pack's size. Now the framing reads the shared run where it lies, and its packets are the
fetch's one copy. Alone on the server, twice, and twice more with `STREAM_CACHE_BYTES` back at the
4 MiB it had before 16:

| | before | after | after, `STREAM_CACHE_BYTES` 4 MiB |
|---|---|---|---|
| clone, awake: wall | 651 / 631, 654 / 626 ms | 664 / 635, 669 / 648 ms | 672 / 634, 669 / 631 ms |
| clone, awake: server CPU | 373 / 117, 315 / 115 ms | 285 / 111, 279 / 111 ms | 371 / 112, 411 / 113 ms |
| grove's process 5 s after the push | 227, 228 MiB | 223, 227 MiB | 225, 231 MiB |
| 10 clones at once: container peak | 394, 382 MiB | 394, 406 MiB | 401, 420 MiB |

So the larger cache is worth 90 to 130 ms of a clone's CPU on the server, in two runs.

Where a clone's CPU is, on this Mac with a local engine (20 clones, `ps` and `process.cpuUsage`; the
machine was busy, so shares more than times): grove's process 112 ms a clone and the engine 25 before,
103 and 18 after. Of grove's 112, the main thread was 44 and V8's four worker threads 12 each, which a
sample of the process shows in `ConcurrentMarking` and the sweeper. V8 counts the buffers allocated
since its last mark-compact against the old generation's limit, which left 12 MiB of room over a heap
of 36 MiB, so a clone that allocated 44 MiB of buffers (33 in the actor, 11 the front door's reads of
the same bytes back from the engine) started 2.9 mark-compacts of the whole heap, and one that
allocates 22 starts 2.1 (`--trace-gc`, 29 and 21 in 10 clones). On the main thread's profile of a
clone (39 ms): the collector 9.5, SHA-1 of the pack 6, the side-band framing 1.3, the rest in the
streams of three requests. The engine's CPU does not depend on the size of the pieces it is handed:
packets written 64 KiB, 256 KiB and 1 MiB at a time cost it 18, 18 and 19 ms a clone.

## A git request in two calls through the engine, and a small push in two transactions (2026-12-10, `33ebf74` against the changes; the Hetzner server, grove on Rivet beside plain git)

express pushed to grove on Rivet and to git-http-backend, then four small operations five times
each: wall and the container's CPU, grove / plain git, medians. The changes, measured together and
twice, one run after the other: the front door's one `gitRoute` call with the actor taking its
`x-grove-access`, the front door answering protocol 2's capability request, the pack's end in one
transaction, the push's answer not waiting for `lastPushAt`, a request's settings read in one
statement, and the 16 MiB of streamed runs of the section below.

| | before | after, first run | after, second run |
|---|---|---|---|
| clone, awake: wall ms | 728 / 628 | 651 / 631 | 654 / 626 |
| fetch, one new commit: wall ms | 119 / 55 | 94 / 59 | 97 / 59 |
| ls-remote: wall ms | 66 / 32 | 46 / 33 | 43 / 34 |
| push, one small commit: wall ms | 120 / 60 | 90 / 64 | 78 / 64 |
| clone, awake: CPU ms | 435 / 114 | 373 / 117 | 315 / 115 |
| fetch, one new commit: CPU ms | 129 / 29 | 111 / 30 | 104 / 33 |
| ls-remote: CPU ms | 79 / 15 | 41 / 17 | 35 / 17 |
| push, one small commit: CPU ms | 110 / 34 | 89 / 37 | 77 / 37 |
| geometric mean of the ratios, wall / CPU | 1.793 / 4.124 | 1.340 / 2.876 | 1.276 / 2.466 |
| grove's process 5 s after the push | 227 MiB | 227 MiB | 228 MiB |
| the push: container peak | 378 MiB | 375 MiB | 369 MiB |
| 10 clones at once: container peak | 416 MiB | 394 MiB | 382 MiB |
| the whole push | 2,186 ms | 2,103 ms | 2,138 ms |
| idle clone | 1,010 ms | 964 ms | 1,032 ms |

A build that timed every statement of the repo actor (not kept; a local engine on this Mac) showed
a one-commit push's `receive` taking 38 ms, 25 of them in the commits of five transactions (the
pack's row, its one chunk, its length, its three index rows, the refs: about 5 ms a commit, 0.2 ms
a statement), and each git request paying three more calls through the engine than the request
itself: the front door's `repoId` to the namespace (6 ms) and `resolve` of the actor (2.5 ms), and
the actor's `checkToken` (6 ms), beside a request of 6 ms. A request is now `gitRoute` and the
request by the actor's key, and protocol 2's first request is `gitRoute` alone; a small push ran
two transactions with this change (`PackWriter.end`; one since the section above) and its answer no longer waits 7 to 10 ms for the namespace to
record `lastPushAt`. A single run's CPU figures move by more than a tenth between runs that changed
nothing on a path (the push's 110 ms was also seen at 98, 141 and 236), so the two runs above are
one measurement of the whole and not of any one change.

## A repository keeps 16 MiB of the runs its fetches streamed, where it kept 4 (2026-12-10, `33ebf74` against the change; the Hetzner server, grove on Rivet beside plain git)

An awake clone of expressjs/express (an 11 MiB pack, 32,576 objects) read every chunk of the pack
from SQLite again, as hex text of twice its bytes: the 4 MiB the repository kept of streamed runs
(`STREAM_CACHE_BYTES`) held the last four of the pack's eleven. With 16 MiB the clone after the
first reads none (`test/packed-reads.test.ts`). Medians of 5 runs, grove / plain git, one run of the
benchmark each:

| | 4 MiB | 16 MiB |
|---|---|---|
| clone, awake: wall | 728 / 628 ms | 665 / 637 ms |
| clone, awake: server CPU | 435 / 114 ms | 361 / 119 ms |
| grove's process 5 s after the push | 227 MiB | 230 MiB |
| 10 clones at once: container peak | 416 MiB | 411 MiB |
| idle clone | 1,010 ms | 969 ms |

A CPU profile of 20 clones on this Mac (a loaded machine, so shares and not times): reading and
decoding the chunks (`#readRun`, `hexWrite`) was 13% of the main thread's work before and absent
after. What is left of a clone in grove's process is mostly V8's collector: the bytes a clone
allocates outside the heap (each piece's own copy, its side-band frames, and the front door's reads
of the same bytes back from the engine, 33 MiB a clone) start 2.6 mark-compacts a clone, and four
of the process's helper threads used 14 to 18 ms a clone each beside the main thread's 75. Tried and
not kept: handing the framing a view of the shared run in place of a copy (26 mark-compacts in 10
clones became 23), which gives up the copy each fetch is handed (`docs/design.md`, "Stored packs").

## A push's check offered the pack's commits and trees as they are read (2026-12-09, the changes below against the same with offers; a Linux container on this Mac)

The method and the container of the section below, with `--max-semi-space-size=4` and
`MALLOC_MMAP_THRESHOLD_=65536`. Before, the push kept up to 64 MiB of commit and tree bodies in
JavaScript (`PUSHED_BODY_BYTES`, gone) until the check asked for each, and read the rest back from
the stored pack; now each is offered to the check when the reader hands it over (`Check::offer`),
and the check asks only for what was not offered. MiB at the peak, each run listed.

| | kept and read back | offered |
|---|---|---|
| workerd: push | 185, 185, 184, 185, 196 | 131, 140, 137, 136 |
| workerd: push, ms | 9,443 9,394 9,818 10,160 9,849 | 8,007 7,766 7,851 7,907 |
| workerd: push, statements | 862 | 506 |
| workerd: held after the push, collected | 123, 125, 122, 126, 134 | 75, 81, 79, 80 |
| workerd: one clone, after the push | 168, 162, 160, 168, 181 | 122, 118, 109, 112 |
| workerd: held at the end, collected | 86, 90, 85, 90, 98 | 54, 58, 56, 57 |
| express: push | 85, 85, 84 | 85, 85, 85 |
| express: push, ms | 1,089 1,126 1,152 | 1,018 993 981 |
| express: push, statements | 245 | 243 |
| express: held after the push, collected | 65, 64, 64 | 55, 55, 54 |

Express's commits and trees are 9 MiB and fitted in what the push kept, so its peak does not move.
With the allowance raised so that nothing was read back and every body kept (a measurement only),
workerd's push took 8,096, 7,978, 8,036 and 7,951 ms and 506 statements at 230 to 233 MiB: the
offered check has that time at 95 MiB less. A push's admission reservation falls by the 64 MiB,
293,061,248 bytes to 225,952,384 under Cloudflare's limits.

Tried on the Rust side and not kept: fat LTO with one codegen unit (workerd's push 9.3 to 9.6 s
against 9.1 to 9.5 s); `zlib-rs` as flate2's backend with it (8.9 to 9.2 s, about 3%, and a
dependency AGENTS.md says to ask about).

## What four clones at once hold on Rivet (2026-12-10)

Four clones at once of cloudflare/workerd (`main`, an 80 MiB pack here, 94 MiB on the server) peaked
the benchmark's container at 699 MiB. Where the store's process held it, on this Mac (arm64, Node
24.22.0) against a local engine (`packages/rivet/src/server.ts` with the three test limits raised,
the VFS page cache at 1,024 pages, the block cache at 32 MiB, `--max-semi-space-size=4`,
`scripts/perf/memory.cjs` recording `process.memoryUsage()` every 100 ms), and on `node:sqlite`
without Rivet (`bench:serve`, with `process.memoryUsage()` added at the sampled peak):

| at the peak of four clones | MiB |
|---|---|
| `node:sqlite`, no Rivet: ArrayBuffers (the 16 MiB of shared runs, a run being framed and a framed run a fetch) | 43, 52 |
| `node:sqlite`, no Rivet: heap used / total | 21 to 23 / 88 to 90 |
| Rivet: ArrayBuffers, three runs | 317, 320, 338 |
| Rivet: ArrayBuffers just before and just after a forced collection, 0.3, 0.7 and 1.0 s into the clones | 98 and 107, 197 and 205, 307 and 292 |
| Rivet: ArrayBuffers 0.4 s later, the four responses ended | 23 |
| Rivet: heap used | 38 to 42 |
| Rivet: the front door's buffers (the upstream response's `readableLength`, the client response's and its socket's `writableLength`) | 0, 0, 0 at every 100 ms sample |
| Rivet: bytes the actor's stream had handed to RivetKit and the front door had not yet read from the engine | 22 to 25 |

So the store read no further ahead than one framed run a fetch, the front door queued nothing, and
the ArrayBuffers were the four packs whole (4 × 79 MiB = 316), alive, and released together at the
end: RivetKit 3.1.1's response pump keeps every chunk it has read reachable until the response ends
([rivet-notes](rivet-notes.md#a-streamed-response-keeps-every-chunk-until-it-ends),
`repros/11-response-chunks.mjs`). Backpressure does reach the read from SQLite: with the four git
clients stopped (`SIGSTOP`) 0.45 s into the clones, the fetches had handed over 78 MiB and the front
door had written 53, and both figures stood still for the 4 s the clients were stopped. Those 25 MiB,
about 6 a fetch, are in RivetKit's native channel (16 chunks of 64 KiB), the engine and the sockets.

The actor now hands the pump each response in one buffer it writes again (`packages/rivet/src/pumped.ts`,
docs/design.md "Known limits"). The same four clones, locally:

| | before | after |
|---|---|---|
| ArrayBuffers at their highest | 317, 320, 338 MiB | 66, 59 MiB |
| the process's resident memory, from a fresh start to the peak of the first four clones (macOS, whose allocator keeps what it freed) | 160 to 811 MiB | 162 to 451 MiB |
| four clones at once | 4,303 4,187 4,520 ms | 4,162 4,080 ms |
| one clone: ArrayBuffers at their highest | | 37, 41 MiB |

Measured again later on the same Mac while three other agents' engines ran (so the times are not
comparable), each from a fresh start of the process: ArrayBuffers at their highest 321 MiB without
the change and 70 MiB with it, and the process's resident memory 160 to 750 MiB and 160 to 479 MiB.

On the benchmark server (`scripts/bench.sh`'s `cloudflare` part, one run a column):

| | before | after | after | after |
|---|---|---|---|---|
| 4 clones at once: container anon peak | 699 MiB | 485 MiB | 444 MiB | 444 MiB |
| 5 s after the push: container anon | 519 MiB | 457 MiB | 513 MiB | 484 MiB |
| 4 clones at once: total | 16,080 ms | 15,493 ms | 16,097 ms | 16,004 ms |
| 4 clones at once: server CPU | 7,821 ms | 6,283 ms | 7,902 ms | 6,714 ms |
| clone, awake | 6,525 ms | 6,489 ms | 6,479 ms | 6,522 ms |
| clone, awake: server CPU | 2,416 ms | 2,529 ms | 2,390 ms | 2,320 ms |

Ten clones of express at once peaked the container at 366 and 362 MiB (416 before the climb, about 400 since).
What remains at the clones' peak is what the push before them left (the container held 457, 513 and 484
MiB 5 s after it) and the engine. Locally the engine's resident memory rose from 124 to 328 MiB over
the first four clones after its start and stayed there over the next four.

## What the store's process holds during a push and clones, before and after five changes and two settings of its process (2026-12-08, `33ebf74` against the changes; a Linux container on this Mac)

`pnpm --filter grove-git bench:serve <bare repository> [branch] [clones at once]`
(`packages/git/scripts/serve-bench.ts`): the store behind `gitHttp` on `node:http`, its database a
file `node:sqlite` writes, the event loop turned before each statement as a host whose SQL is
asynchronous turns it; real `git push`, `git clone` (and `git fsck --strict` of the clone) and clones
at once against it. It samples the process's anonymous memory (`RssAnon`, Linux; resident memory
elsewhere) every 10 ms and forces a collection before each part. Run here in
`node:24-bookworm-slim` with git added, `MALLOC_ARENA_MAX=2`, 3 GiB, the release addon built in
`rust:1.99.1-slim-bookworm`, in Docker's Linux VM on this Mac (arm64), the script bundled with esbuild
since the container cannot run this Mac's `tsx`. No RivetKit, no engine and no pager cache are in
these figures: they are the store's own share, and the Rivet figures above are not remeasured.
expressjs/express `master` (32,576 objects, an 11 MiB pack) and cloudflare/workerd `main` (140,304
objects, an 80 MiB pack; its limits raised as in the run above). MiB at the peak, each run listed.

The middle column is the code changes with Node's and glibc's defaults; the last adds
`--max-semi-space-size=4` and `MALLOC_MMAP_THRESHOLD_=65536`, which `scripts/dev.sh` now passes.

| | before | the changes | the changes and the settings |
|---|---|---|---|
| express: push | 120, 119, 125 | 102, 95, 95 | 85, 85, 84 |
| express: held after the push, collected | 114, 114, 110 | 92, 85, 82 | 65, 64, 64 |
| express: one clone | 142, 141, 138 | 112, 111, 111 | 106, 95, 98 |
| express: 10 clones at once | 272, 267, 278 | 148, 163, 150 | 148, 141, 129 |
| express: held at the end, collected | not recorded | 124, 157, 144 | 69, 68, 69 |
| express: 10 clones at once, statements | 240 | 150 | 150 |
| workerd: push | 389, 385, 384, 383, 387, 384, 390, 387, 391 | 335, 340, 341 | 184, 185, 196 |
| workerd: held after the push, collected | 347, 322 | 297, 298, 300 | 122, 126, 134 |
| workerd: one clone, after the push | 425, 414, 410, 421, 418, 380, 413, 420, 419 | 323, 337, 322 | 160, 168, 181 |
| workerd: 4 clones at once | 314, 290, 316, 325, 314 | 198, 199, 208 | 136, 126, 164 |
| workerd: held at the end, collected | 213, 250 | 164, 167, 174 | 85, 90, 98 |
| workerd: 4 clones at once, statements | 360 | 164 to 211 | 191 to 255 |
| workerd: push, ms | 9,938 9,746 | 9,353 9,914 9,503 | 9,818 10,160 9,849 |
| express: push, ms | 965 to 1,040 | 1,064 1,082 1,067 | 1,089 1,126 1,152 |

The settings alone, on `33ebf74`, two runs: workerd's push 266 and 275 MiB, one clone 272 and 268,
four at once 255 and 284; express's push 95 and 94, ten clones at once 202 and 202.

Times: the settings cost express's push about 5% in this session (1.07 s to 1.12 s, three runs
each); workerd's push shows 9.6 s and 9.9 s at the medians, which earlier sessions' spread (9.0 to
11.3 s on one build) does not resolve. A young heap of 1, 2, 4 and 16 MiB a half gave workerd's push
250, 243, 247 and 276 MiB (the changes before the hand-over, glibc's defaults, two runs each); Node
24's default gave 353 to 362.

Where the memory was, by `process.memoryUsage()` at the peak of workerd's push before the settings
and the hand-over: V8's heap 190 MiB with 90 in use, array buffers 93, 356 in all; collected after
the push the process held 288 with 9 MiB of heap in use and 17 of array buffers. `malloc_stats`
after the push with the settings: glibc's main arena 70 MiB, 28 in use; `malloc_trim` then returned
35 MiB, which nothing in Node calls.

What changed:

- **What the addon hands JavaScript is copied into a buffer V8 allocates** (`into_js_uint8_array`).
  A vector moved across as an external buffer is freed by a finalizer Node runs from the event loop,
  after the collection that found it dead, and cost about five small allocations beside its bytes
  (`malloc_history` on this Mac, workerd's check, the debug addon: 435,145 live allocations and 32 MiB
  under `create_arraybuffer_with_data` for about 90,000 buffers). With this Mac's `node:sqlite`
  answering synchronously, so that the loop never turned during the check, the check ended holding
  296,106 live allocations and 233 MiB in the allocator; with the loop turned before each statement,
  63,026 and 130 MiB (the release addon, a batch's bodies already in one buffer, `vmmap -summary`).
- **A push's commit, tree and tag bytes cross only while they fit in what the push keeps**
  (`PackStream.handBodiesWithin`, `PUSHED_BODY_BYTES`), a batch's in one buffer. Before, every such
  body crossed in a buffer of its own and the ones past 64 MiB were dropped at once, to wait for a
  collection.
- **Fetches streaming the same stored pack share each run of four chunks** (`PackCache.streamed`, 4
  MiB, and a read under way is waited for): ten clones at once read a pack's chunks about once, and
  each chunk's hex text, twice its bytes, is made once. Each fetch is handed its own copy, 256 KiB at
  a time.
- **A piece of 64 KiB or more is framed for the side band by itself** (`SIDEBAND_ALONE_BYTES`),
  where four chunks were joined into 1 MiB first.

- **A body handed to the push's check is dropped from what the push keeps**
  (`PushedObjects.handOver`): the 64 MiB of kept commits and trees shrink as the check's own graph
  and the ids it returns grow, where both were held to the end. With the settings, workerd's push
  232, 238 and 234 MiB before it and 199, 183 and 186 after, the push's time unchanged (9.5 to 9.8 s
  both). A check that starts over after a limit reads a dropped body back from the stored pack.
- **The server's process runs with a young heap of 4 MiB a half** (`--max-semi-space-size=4`):
  V8's heap at the peak of workerd's push fell from 190 MiB to 63 with the same 50 to 90 MiB in use;
  the hex text of each chunk read is garbage as soon as it is decoded, and the default young heap let
  it pile up.
- **glibc maps every allocation of 64 KiB or more by itself** (`MALLOC_MMAP_THRESHOLD_=65536`),
  and so returns it when freed. Unset, the threshold rises to the largest block freed (up to 32 MiB),
  and the push's buffers then come from the heap, which keeps them. Thresholds of 32 and 16 KiB held
  116 to 119 and 110 MiB after workerd's push against 122 to 134; not taken, the peak unchanged.

Tried and not kept: copying the kept bodies into 256 KiB slabs in JavaScript (no change in the peak
once bodies past the allowance stopped crossing); handing a fetch each shared run whole, 1 MiB a
piece (V8's heap at the peak of ten clones fell from 60–110 to 25–34 MiB, the process's memory did
not, each clone holding 1 MiB pieces in flight). A CPU profile of workerd's push on this Mac found no
JavaScript worth changing: 3.1 s in the core's `feed` (inflating and hashing 2.5 GiB of blobs), 2.6 s
in SQLite, 0.7 s in the check's answers. A smaller `PUSHED_BODY_BYTES`, with the hand-over and the
settings: 8 MiB 162 and 166 MiB at 11.1 and 11.3 s and 2,957 statements, 16 MiB 177 and 181 at 10.6
and 10.7 s, 32 MiB 180 and 182 at 10.2 and 10.4 s, against 64 MiB's 184 to 196 at 9.8 to 10.2 s and
862 statements: the check's part of the push becomes the peak. Debian 12's jemalloc preloaded in place of
glibc's allocator: 307 MiB at the peak of workerd's push and 246 held after it.

## The workspace before and after the layer-2 work, one session (2026-12-06, `4e3c45b` against `50efe88`)

`workspace-actor-bench.ts` (Rivet), then with `--sqlite` (the file), on the Hetzner host of the sections
below, each revision in its own container built by `scripts/dev.sh build` and `start` from a clean
export, one after the other in the same hour, each run below 0.5 one-minute load and under the shared
benchmark lock. `4e3c45b` is the first revision with the benchmark; `50efe88` is after the API
changes, the read and write paths and every review fix. Medians, one run of each; n as in the
sections below. Statements are the file adapter's.

| Operation | Rivet ms | `node:sqlite` ms | Statements |
|---|---:|---:|---:|
| First tree, 10,000 files | 1,909 → 1,810 | 966 → 959 | 173 → 165 |
| Commit of 1 to 5 files | 33.0 → 24.5 | 16.9 → 13.4 | 34 → 14 |
| Read small file at tip | 8.80 → 7.28 | 1.02 → 0.69 | 8 → 6 |
| Read 4 MiB at tip | 655 → 66.0 | 15.1 → 13.4 | 8 → 6 |
| List 20 files | 7.62 → 7.75 | 1.05 → 0.66 | 7 → 5 |
| List root | 5.98 → 4.93 | 0.54 → 0.23 | 4 → 2 |
| Stat a file | 8.03 → 7.31 | 1.23 → 0.68 | 8 → 6 |
| Log 50 commits | 25.1 → 10.4 | 6.91 → 2.08 | 52 → 3 |
| Log 50, offset 500 | 26.2 → 11.6 | 7.32 → 2.88 | 53 → 4 |
| Diff 100 commits back, 308 paths | 256 → 55.0 | 101 → 38.4 | 588 → 7 |
| Fork | 93.4 → 115 | 67.5 → 73.4 | 1 → 1 |
| First commit on the fork | 504 → 469 | 19.3 → 19.1 | 34 → 14 |
| Read small file after idle | 63.0 → 61.2 | 1.78 → 2.62 | 8 → 6 |
| Read 4 MiB after idle | 896 → 153 | 18.3 → 12.8 | 8 → 6 |

The fork's ranges overlap (87 to 160 ms before, 106 to 167 after, n = 5) and it runs no statement of
the store's that changed; its difference was not investigated. The first commit on a fork gained less
here than in the write path's own runs (22% there, 7% here): the review fix that hands the check only
the objects a commit inserted added a statement, and five samples of a cold fork spread widely
(465 to 678 ms before, 429 to 579 after). On Rivet a small read or list still costs about 5 to 7 ms
with 2 to 6 statements: the action's own round trip, which the store does not control.

## File and history reads on Hetzner (2026-12-06)

The before revision is `4e3c45b` and the after revision is `76655e0`. The warm results use the
10,000-path, 1,000-commit workspace in the next section. RivetKit 3.1.1 and the matching
`node:sqlite` file runs both use Node 22.23.5.
The unscaled `grove-store` workspace runs use Node 24.22.0 and Git 2.53.0. All runs use the release
addon on the same four-vCPU arm64 host. Each run starts below 0.5 one-minute load and holds the
shared benchmark lock. Each actor run creates a fresh namespace on the same benchmark volume.
The three before medians after idle come from the earlier run below.

From the isolated server checkout, the commands inside the actor container are
`npx tsx scripts/workspace-actor-bench.ts` in `/w/packages/rivet` for Rivet and the same command
with `--sqlite` for the file. The intermediate runs use `--warm-only`. The unscaled command is
`pnpm --filter grove-store bench:workspace`, run on the host. A separate probe runs `readMany`
and `exportFiles` on 400 files in 100 sibling directories named `d000` through `d099`. Each
directory has `file0` through `file3`, each containing its own path and a newline repeated 50
times. Temporary actions on the same repo actor return the file and byte counts. The probe
checks those counts and times nine calls after one warmup for each operation and backend.

### Read latency and statement counts

Times and statement counts are before and after medians. Statement counts come from the file
adapter. Each after-idle actor sample follows 35 s without a call to the source repository.

| Operation | Rivet ms | `node:sqlite` ms | SQLite statements |
|---|---:|---:|---:|
| Read small file at tip | 8.16 → 7.12 | 1.05 → 0.909 | 8 → 6 |
| Read small file 500 commits back | 7.52 → 6.97 | 0.965 → 0.864 | 7 → 6 |
| Read 4 MiB at tip | 667 → 68.2 | 17.2 → 14.4 | 8 → 6 |
| List 20 files | 8.05 → 7.49 | 1.03 → 0.882 | 7 → 5 |
| List root | 6.09 → 5.38 | 0.545 → 0.341 | 4 → 2 |
| Stat a file | 7.66 → 7.06 | 1.2 → 1.04 | 8 → 6 |
| Log 50 commits | 22.1 → 10.5 | 6.57 → 2.38 | 52 → 3 |
| Log 50, offset 500 | 25.3 → 11.4 | 7.37 → 2.93 | 53 → 4 |
| Diff 100 commits back, 308 paths | 247 → 51.8 | 96.4 → 38.3 | 588 → 7 |
| Read small file at tip after idle | 66.2 → 71.2 | 1.58 → 1.43 | 8 → 6 |
| Read small file 500 back after idle | 62.7 → 74.9 | 1.32 → 1.22 | 7 → 6 |
| Read 4 MiB after idle | 898 → 159 | 17.6 → 14.3 | 8 → 6 |
| `readMany`, 400 files | 195 → 38.5 | 68.1 → 19.1 | 502 → 5 |
| `exportFiles`, 400 files | 184 → 166 | 60.7 → 56.1 | 502 → 403 |

In the final unscaled workspace, the 4 MiB read falls from 18 to 14 ms, the 50-commit log
from 6.30 to 1.99 ms, and the 294-path diff from 79 to 28 ms. Over the pushed history, the log
falls from 13 to 1.65 ms and the diff from 152 to 22 ms.

### One change at a time

Each row compares a change with the preceding stage. The unscaled fixture has 294 changed paths
in its diff. The matching actor fixture has 308.

| Change | Operation | Rivet ms | `node:sqlite` ms | Unscaled store ms |
|---|---|---:|---:|---:|
| Native base64 | Read 4 MiB at tip | 667 → 70.9 | 17.2 → 15.9 | 18 → 18 |
| Tree batches | Diff 100 commits back | 273 → 48.9 | 97.9 → 36.3 | 71 → 29 |
| First-parent pages | Log 50 commits | 24.1 → 10.3 | 6.86 → 2.50 | 6.13 → 2.30 |
| First-parent pages | Log 50, offset 500 | 26.0 → 12.4 | 7.63 → 3.38 | 6.53 → 2.87 |
| Ref and tip together | Read small file at tip | 8.36 → 7.38 | 0.980 → 0.897 | 1.09 → 0.87 |
| Typed id lookup | Read small file 500 commits back | 7.85 → 7.32 | 0.988 → 0.925 | 0.93 → 0.76 |
| Ref and tip together | List 20 files | 8.55 → 7.50 | 1.08 → 0.966 | 1.11 → 0.88 |
| Ref and tip together | List root | 6.57 → 5.07 | 0.532 → 0.389 | 0.62 → 0.37 |
| Ref and tip together | Stat a file | 8.01 → 7.58 | 1.24 → 1.20 | 1.21 → 1.06 |
| Owned inflate buffer | Read 4 MiB at tip | 67.2 → 70.8 | 15.9 → 12.4 | 20 → 14 |

Native base64 sends 5,592,419 B for the 4 MiB result, down from 5,592,432 B. The larger gain comes
from avoiding RivetKit's byte-by-byte string construction. In the earlier profile, the action took
23.8 ms of a 744 ms client call and garbage collection accounted for 86% of non-idle server V8
samples. This change only affects the actor transport. The SQLite results on that row show the
variation between runs of the same store code.

The tree batch reduces the matching SQLite diff from 588 to 9 statements. The unscaled run over
packed history also improves, from 152 to 22 ms. The log page drops from 52 to 4 statements and
the offset page from 53 to 5. Opening a loose ref and its tip together removes two statements from
read, list, and stat at the branch. A historical read by id saves one statement.

In the bulk probe, the direct path for a one-commit log reduces the median from 8.65 to 5.73 ms
on Rivet and from 0.814 to 0.359 ms on the file. The file adapter counts two statements, down
from three. `readMany` uses five statements for 400 files, down from 502. The export keeps a
read meter per file and uses 403 statements, also down from 502.

In a separate Mac run with Node 26.14.0, decoding, inflating, and reading back the same 4 MiB
fixture took 6.26 ms with 1 MiB inflate chunks and a caller copy, or 5.97 ms with the fresh inflate
buffer. Across 15 samples apiece the median increase in `process.memoryUsage().arrayBuffers`
during the call fell from 14,734,003 to 5,296,820 bytes. Each sample started after an explicit
collection and compared the whole result with the input.

### RivetKit costs that remain

The repo actor keeps the hex projection for SQLite bodies. In the probe, RivetKit 3.1.1 returned
the 1.10 MB compressed body as a JavaScript `Array`. Selecting the BLOB and converting
that result to a `Buffer` took 233 ms. Selecting `hex(z)` and decoding it took 15.3 ms. Both
actions returned just the byte count. Returning a typed byte buffer from SQLite would let the
store use the BLOB directly and remove the hex expansion and decode.
On `node:sqlite`, selecting the BLOB took 0.828 ms and selecting and decoding hex took 5.17 ms.

The native base64 response still expands the file by about one third. A binary action value in
RivetKit's BARE and CBOR path could send the raw file bytes. Small reads still pay for each
SQLite call across the bridge. The earlier quiet `SELECT 1` probe measured 0.220 ms per call
without any VFS page requests. The same probe found 135 `get_pages` calls in a batch of 200
small slices after actor sleep. [Rivet notes](rivet-notes.md#sqlite-execute-latency-with-no-vfs-page-requests-and-after-actor-sleep)

## The write path, made faster (2026-12-06, `16a43da`–`9ec966a`)

Each figure is the median of one full `workspace-actor-bench.ts --warm-only` run (Rivet, then
`--sqlite`), with minimum and maximum in parentheses, on the Hetzner VM and container setup of the
section below (a fresh `scripts/dev.sh build`, container and data volume for each commit; every run
held `/root/grove-bench.flock` and began below 0.5 one-minute load). `[n]` is the SQLite statement
count of the `node:sqlite` run. First tree n=3, small commits n=1000, first commit on a fork n=5.
Where a commit was run three times (A/B below), each run's median is listed.

| Commit | First tree, Rivet / `node:sqlite` ms | Small commit, Rivet / `node:sqlite` ms | First commit on fork, Rivet / `node:sqlite` ms |
|---|---|---|---|
| `4e3c45b` before | 1,881 / 968 [173] | 33.1 (21.5–62.2) / 17.0 (10.5–30.2) [34] | 545 (499–679) / 19.3 [34] |
| `16a43da` statement cache in the `node:sqlite` adapters | 1,789 / 965 [173] | 33.3 / 13.5 (8.2–22.7) [34] | 516 / 14.9 [34] |
| `266c8dd` the edit reads its trees a level at a time | 1,915 / 983 [173] | 29.0 (20.4–53.4) / 13.0 [22] | 608 / 15.9 [22] |
| `51682de` the check gets what the commit stored | 1,723 / 920 [142] | 25.2 (18.1–67.8) / 12.5 [17] | 499 / 15.2 [17] |
| `b1a3a7b` covering `objects_type` lookup | 1,760 / 906 [142] | 26.9 / 13.3 [17] | 550 / 16.2 [17] |
| `e890057` four statements fewer (3 runs) | 1,810, 1,731, 1,809 / 952, 966, 939 [138] | 25.0, 25.1, 24.6 / 13.9, 13.3, 13.2 [13] | 527, 399, 511 / 17.7, 17.3, 15.8 [13] |
| `9ec966a` `needsGc` in one statement (2 runs) | 1,733, 1,787 / 936, 970 [138] | 25.0 (16.9–50.5), 24.6 (16.4–51.1) / 12.7, 12.8 [13] | 401 (362–572), 439 (395–541) / 17.4, 17.8 [13] |

From before to `9ec966a`: a small commit is 25% faster on Rivet (33.1 to 24.8 ms) and on
`node:sqlite` (17.0 to 12.8 ms, 34 statements to 13); the first commit on a fork is 23% faster on
Rivet (545 to about 420 ms) and 9% on `node:sqlite`; a first tree is 6% faster on Rivet (1,881 to
about 1,760 ms) and 2–3% on `node:sqlite`.

- The statement cache matters only where a statement is prepared on each call: `node:sqlite` small
  commits fell from 17.0 to 13.5 ms; RivetKit prepares its own statements, and its figures did not move.
- Reading the edit's trees a level at a time took a five-file commit from 24 statements of tree reads
  to 4, and Rivet's small commit from 33.3 to 29.0 ms.
- Handing the check what the commit stored took a small commit's check from six lookups to one (its
  parent and inherited entries), and the first tree's from 31 lookups to none, whose bodies it no
  longer read back: Rivet 29.0 to 25.2 ms and 1,915 to 1,723 ms.
- The covering index is a trade. A/B over three runs each of `e890057` against the same commit without
  `b1a3a7b` (`240f73c`, not kept): the first commit on a fork took 527, 399 and 511 ms with the index
  against 659, 489 and 658 without (about 22% less); a small commit took 25.0, 25.1 and 24.6 against
  24.3, 24.0 and 24.3 ms on Rivet and 13.9, 13.3 and 13.2 against 12.5, 12.6 and 12.7 on `node:sqlite`
  (0.7 and 0.9 ms more, for the second index each new object updates); a first tree 1,810, 1,731 and
  1,809 against 1,741, 1,712 and 1,745 ms on Rivet. The index stays, since the fork's first write was
  the case to fix; dropping `b1a3a7b` undoes the trade.
- Four statements fewer in each commit took Rivet's small commit from 26.9 to about 24.9 ms.
  `needsGc`, which Rivet runs after every write, went from five statements to one; its effect on the
  small commit's median (24.9 to 24.8 ms) is inside the half millisecond the medians move from run to run.

The unscaled `grove-store` benchmark (`pnpm --filter grove-store bench:workspace`, Node 24.22.0 on
the host, one run each of `4e3c45b` and `9ec966a`): its 79.2 MiB first tree took 1,774 ms
(1,665–1,979) and 1,758 ms (1,652–2,065), a commit of 1 to 5 files 7.90 ms (4.83–44) and 4.58 ms
(2.46–15), the first commit on a file clone 11 ms (10–16) and 7.32 ms (5.41–9.44). Peak RSS after the
first trees was 454 and 434 MiB. The database file at the end was 38.6 and 39.9 MiB, the index's
3.4%. Its reads got faster too (a small file at the tip 1.00 to 0.77 ms), since its `sqliteFile` keeps
prepared statements.

**After the review (2026-12-06).** A correctness review of these commits found that the check,
handed the commit's in-memory copies, approved them for ids the commit's `INSERT OR IGNORE` had
skipped because a row (of another type, or a quarantined tree whose body names a missing blob) was
already stored, so a branch could move onto a graph SQLite does not hold. The commit now asks, before
it writes, which of its ids are already stored loose or in a live pack (`storedAlready`, one statement
for each 400 ids) and hands the check only the rest: a small commit runs 14 statements instead of 13,
and the first tree 165 instead of 138 (counted on `node:sqlite`). The same review made the edit's
prefetch skip a directory an earlier change replaced (a file written over a directory of 42,000
entries had asked for 904 MiB of a 100 MiB budget), dedupe shared tree ids with a set, keep no
statement in the `node:sqlite` adapters' caches that bound over 16 KiB (they had held about 10 MiB of
a commit's file bytes after it released them), and drop those caches after DDL or a rollback. The
unscaled `grove-store` benchmark on this Mac, Node 24.22.0, in the two runs of four (alternating
`e6284e7` and the fixes) that ran on a quiet machine (the others ran under a load average of 12 to
24 and were 1.5 to 4 times slower throughout, `cp` included): the first tree took 1,239 ms
(1,224–1,299) before and 1,247 ms (1,245–1,361) after, a commit of 1 to 5 files 4.81 ms (2.49–8.05) and
4.88 ms (2.47–9.07), the first commit on a file clone 26 and 23 ms. The gains above survive on
`node:sqlite`; on Rivet the extra statement costs one more bridge call a commit (about 0.3 ms warm),
not measured on Hetzner.

**Where a fork's first commit goes.** A build that timed every statement in the actor (not kept)
showed, before the index, the check's one lookup taking 436 ms of a 581 ms transaction: about 150
inherited ids (the 50 entries of `src`, ten of each `pkg`, twenty of each `mod` on the changed paths,
less what changed), each a cold page or two that RivetKit fetches from the parent, at 1.5 to 3.5 ms a
page. Its first index made no difference, because the lookup's packed half asked the primary-key index
whether each id was loose, touching as many cold pages again; with both halves on `objects_type` the
lookup took 160–280 ms, while the object insert, which now updates a second index on cold pages, went
from 36 to 50–100 ms. What remains is one page fetch for each inherited entry, which the check must
look up (`test/committed.test.ts`), and the pages each new object's two index entries land on.

**Tried and dropped.** Compressing through the core (the addon calling `grove-format`'s
`zlib::deflate`, flate2's pure-Rust backend at level 2, `4ddc7bf`, not kept). On Hetzner, 10,000
objects of the first tree took 307–363 ms through Node's `deflateSync` at level 1, 281 ms through a
fresh miniz compressor per object at level 2 (259 ms reused; level 1: 202–224 ms fresh, 183 ms
reused, output 7% larger) and 689–837 ms through Node's asynchronous `deflate` 64 at a time on its
thread pool. In the store the first tree got slower with it: 1,832 ms on Rivet and 1,003 ms on
`node:sqlite` against 1,760 and 906 for the commit before. On this Mac the addon took 280 ms where
`deflateSync` took 245 ms over the same objects, whether it returned an external buffer or a copy. A
compressor kept across calls would save the 22 ms a fresh one costs, not the difference.

The profile's 32% for "zlib's synchronous wrapper" in the first tree is mostly deflate's own work: in
the first-tree windows of `actor.cpuprofile`, compression was 1,447 ms inclusive across three trees,
1,096 ms of it native (`writeSync`), about 480 ms a tree, of which roughly 120 ms is the wrapper's
per-call cost for 10,000 small objects.

**What RivetKit would have to change for more.** A fork's cold page costs 1.5–3.5 ms and engine CPU
(5.9 CPU seconds for five fork-and-commit pairs in the earlier profile); fetching a fork's pages in
batches, or prefetching an index's leaves, would cut the first commit on a fork, which SQLite cannot
do through a VFS that reads one page at a time. On warm pages a statement costs 0.3 ms or more through
the native bridge: in the timed build (`4ddc7bf`, 22 statements in a commit action, before the last
two commits removed eight of them) statements took a median 11.4 ms of each action and the
transaction 18.6 ms, of the client's 25 ms; a batch of statements in one call would save the bridge's
per-statement cost.

## The store as an agent's workspace on Rivet (2026-12-06, `d06c93c`)

The command now called `pnpm --filter grove-rivet bench:workspace --repository` called the repository and namespace actors through
RivetKit 3.1.1 on the embedded engine. `pnpm --filter grove-rivet bench:workspace --sqlite` runs
matching changes and reads on a `node:sqlite` file in rollback-journal mode. Both ran on the same
Hetzner VM (4 Neoverse-N1 arm64 vCPUs, 7,720 MiB RAM, Ubuntu 26.04.1, ext4), with Node 22.23.5
and the release addon. `scripts/dev.sh build` and `start` set the actor's 2 GiB container limit,
1,024 VFS cache pages, and 32 MiB engine block cache. Each run began below 0.5 one-minute load
and held `/root/grove-bench.flock`.

The first tree keeps `bench:workspace`'s 10,000 paths, 20 files per leaf directory, and its 4 and
3 MiB files. It divides the other initial sizes by eight to fit RivetKit's 32 MiB action limit.
The resulting 16,848,035 bytes of text go in one commit, followed by 1,000 commits that change
1 to 5 files each (3,062 paths changed across those commits). Diff across the last 100 commits
lists 308 paths. The two small reads use fixed paths so the awake and after-idle calls read the
same bytes. Rivet forks through the namespace action. SQLite forks with `VACUUM INTO`.

Times are medians, with minimum and maximum in parentheses. The byte counts are medians of the
BARE HTTP action bodies the client sends and reads. SQLite statement counts are calls to
`execute`, excluding the adapter's transaction boundaries. Each Rivet after-idle sample follows
35 s without a call to the source repository. The lifecycle hooks logged a sleep and a wake for all
nine reads. The corresponding SQLite sample includes closing and reopening the database handle
with the operating system's file cache in place.

| Operation | n | Rivet ms | `node:sqlite` ms | Actor request / response (bytes) | SQLite statements |
|---|---:|---:|---:|---:|---:|
| First tree, 10,000 files | 3 | 1,882 (1,855–2,050) | 972 (933–1,141) | 17,153,589 / 137 | 173 |
| Commit 1–5 files | 1000 | 32.8 (21.4–74.5) | 16.7 (11.2–29.7) | 13,539 / 178 | 34 (26–42) |
| Read small file at tip | 50 | 7.47 (6.49–13.2) | 1.01 (0.95–3.74) | 36 / 676 | 8 |
| Read small file 500 back | 50 | 7.72 (6.37–9.71) | 1.02 (0.92–5.85) | 74 / 964 | 7 |
| Read 4 MiB at tip | 10 | 636 (572–770) | 14.4 (12.7–22.6) | 32 / 5,592,432 | 8 |
| List 20 files | 50 | 7.54 (6.33–18.1) | 1.06 (0.92–7.38) | 24 / 1,563 | 7 |
| List root | 50 | 5.89 (4.90–7.67) | 0.54 (0.48–0.72) | 10 / 73 | 4 |
| Stat a file | 50 | 8.43 (7.01–15.8) | 1.19 (1.08–6.15) | 37 / 72 | 8 |
| Log 50 commits | 20 | 23.6 (20.7–30.4) | 6.91 (6.33–13.2) | 20 / 13,407 | 52 |
| Log 50, offset 500 | 20 | 25.1 (22.7–29.6) | 7.59 (7.26–14.0) | 30 / 13,406 | 53 |
| Diff 100 commits back | 20 | 256 (242–274) | 96.9 (92.6–109) | 88 / 15,907 | 588 |
| Fork | 5 | 98.4 (95.9–160) | 64.8 (62.4–65.5) | 18 / 274 | 1 |
| First commit on fork | 5 | 582 (503–739) | 19.0 (17.5–22.6) | 17,754 / 178 | 34 (34–42) |
| Read tip after idle | 3 | 66.2 (52.2–85.4) | 1.58 (1.48–2.08) | 36 / 676 | 8 |
| Read 500 back after idle | 3 | 62.7 (61.4–79.9) | 1.32 (1.30–1.59) | 74 / 964 | 7 |
| Read 4 MiB after idle | 3 | 898 (892–911) | 17.6 (12.9–18.9) | 32 / 5,592,432 | 8 |

The first 100 and last 100 small commits took 35.5 ms (24.6–74.5) and 32.5 ms (21.4–54.5)
on Rivet. On SQLite they took 17.9 ms (12.6–26.6) and 17.0 ms (11.8–23.9).

The unscaled `grove-store` benchmark also ran on the same host, with Node 24.22.0 and Git 2.53.0.
It completed in 44 s. Its 79.2 MiB first tree took 1,772 ms (1,698–1,913, n=3), small commits
took 16 ms (9.05–76, n=1,000), and the 4 MiB read took 14 ms (13–40, n=10). Its diff of 294
paths took 69 ms (67–101, n=20). `VACUUM INTO` took 131 ms (124–144, n=5), and the first commit
on the file clone took 41 ms (37–42, n=5). Process peak RSS was 163 MiB with the input tree held,
447 MiB after its three first commits, and 595 MiB at the end of the run.

A separate probe wrapped SQLite `execute` and the transaction callback on each backend and sampled
V8 stacks. The figures below come from that probe. Statement shares use summed statement time
divided by summed action or store-call time.

- The first tree ran 182 statements on Rivet and 173 on the file. Statements took a median
  559 ms and 211 ms, or 30% and 19% of the call. Each backend bound a median of 5,826,211 bytes
  of compressed objects across 53 insert statements.
- Small commits ran 39 statements (31–47) on Rivet. Their median statement time was 18.6 ms
  (10.9–49.1), 62% of the action. Starting and finishing transactions took 4.52 ms (3.14–43.1),
  15%. On the file those stages took 6.08 ms (3.59–13.2) and 5.77 ms (4.28–16.3), 34% and 32%
  of the call. The file adapter prepares each statement on each call.
- Awake reads, lists, and stat ran the same statement counts in the actor as on the file. The
  actor's small tip read spent 3.13 ms in eight statements, 73% of the action. `log` ran 52
  statements and 53 with offset 500. The SQLite time was 18.0 and 18.9 ms, or 73% and 76% of the
  actor action. Each log fetched 50 commit bodies individually.
- Diff ran 588 statements on both backends, 586 for loose objects. Statements took 201 ms
  (187–227) on Rivet and 55.3 ms (51.4–73.8) on the file, 71% and 44% of the call. The probe
  counted the untimed call that verifies the result length as well as the 20 timed diffs.
- The namespace fork ran nine statements. The fork's wake hook ran five and its seal ran 12.
  The first commit on the fork ran 39 (39–47). In that commit the actor spent 662 ms (590–869)
  in statements, 98% of action time. Object-candidate queries accounted for 87%. Finishing the
  transaction took 4.08 ms (3.47–5.63). Across the five forks and first commits, the server
  process used 1.10 CPU seconds and the engine used 5.90 over 4.25 s of wall time.

The probe's 4 MiB awake read took 744 ms (629–772, n=10) at the client and 23.8 ms (21.2–26.3)
inside the actor action. The statements returned 2,209,442 characters of hex, including the
commit and tree bodies. The store decodes the hex, inflates the blob, and copies the result for
the caller. RivetKit's BARE action wraps CBOR, whose compatibility encoder converts the returned
bytes to base64. The server's V8 profile put 86% of non-idle samples in garbage collection and
8.7% in base64 encoding, including its callees. The server process used 8.45 CPU seconds and
the engine used 0.51 across the ten reads. In the first-tree phase, zlib's synchronous wrapper
accounted for 32% of the server's non-idle samples. On the SQLite file, zlib's synchronous chunk
processing accounted for 31% during the first tree, and `prepare`, `all`, and `exec` accounted
for 20%, 13%, and 22% during small commits.

In one profiled read of each size and ref after sleep, the wake hook ran five statements and
took 2.0–2.5 ms. The small tip and historical reads spent 31.4 and 26.0 ms in their own
statements, out of 102 and 70.3 ms at the client. The large read spent 46.5 ms in statements,
out of 935 ms at the client.

The actor's process RSS, sampled about every 10 ms, rose from its starting value to the
sampled peak by a median 103 MiB (39–129, n=3) during a first tree. For small commits the
median rise was 0 MiB (0–1.12, n=1,000). In those small commits V8's heap grew by a median
1.01 MiB between entry and return on both backends. The range was −49.7 to +1.84 MiB in the
actor and −32.1 to +1.66 MiB on the file, with collections during the run. The file adapter's
process RSS rose by 16.9 MiB (7.05–29.6, n=3) between entry and return of the first tree. During
the 4 MiB reads, actor process RSS rose to a sampled peak a median 17.3 MiB above its value
at the start of the call (2.11–129, n=10). These process readings include reused allocator
memory and have no allocation-by-request attribution.

## Where a push's memory goes on Rivet (2026-11-24, `34e05ee`)

One workerd-sized push (`/root/grove-work/workerd.git`, `main`, 132,563 objects, 94 MiB of packs) on a
fresh instance on the server of step 4 (4 vCPU arm64, 7,720 MiB; Node 22.23.5 in
`docker.io/library/node:22-bookworm-slim`), `scripts/dev.sh` with the three test limits raised, 3 GiB,
`MALLOC_ARENA_MAX=2` and the VFS page cache at 1,024 pages. The timeline below used RivetKit's engine
defaults; after this change set `GROVE_ENGINE_DEFAULTS=1` when starting that instance. At a requested
interval of 100 ms: `/proc/<pid>/smaps_rollup` of grove's process and of the engine's, the
container's `memory.stat`, and in grove's process `process.memoryUsage()` (`scripts/perf/memory.cjs`,
commands `record` and `stop`; the recorder writes synchronously and can perturb the process).
RivetKit's own gauges (`registry.routes.prometheusMetrics()`: its pager cache and VFS page buffer)
every 2 s, and the engine's (its `/metrics`, on the guard port + 10). The phases are log lines a
measuring build added and that were then removed. Snapshot and debugger intervention runs are separate
from this timeline. MiB, except gauges in decimal MB where marked; from the second of two such runs
(the first agreed within 12 MiB up to 5 s after the push; its release and sleep came a few seconds
earlier); "anon" is the anonymous memory of a process.

| phase (s from the client's start) | grove RSS / anon | grove heap used / total | grove external (of it ArrayBuffers) | RivetKit pager cache | engine anon | container anon |
|---|---|---|---|---|---|---|
| before | 129 / 63 | 23 / 25 | 4 (0) | 0 | 13 | 135 |
| commands read (1.3) | 150 / 84 | 40 / 54 | 10 (6) | 0 | 13 | 157 |
| storing, midway (7.5) | 417 / 351 | 62 / 93 | 84 (16) | 57 | 310 | 721 |
| stored, the check begins (11.9) | 450 / 384 | 82 / 110 | 98 (25) | 79 | 457 | 893 |
| the check, midway (15.5) | 498 / 432 | 99 / 127 | 111 (21) | 85 | 409 | 899 |
| checked (17.6) | 515 / 449 | 98 / 124 | 115 (21) | 87 | 374 | 868 |
| ref transaction done, answered (18.5) | 511 / 445 | 101 / 131 | 112 (19) | 87 | 371 | 876 |
| 5 s after | 513 / 447 | 104 / 133 | 115 (21) | 87 | 360 | 868 |
| 40 s after (pager cache released at 30 s, then the actor slept) | 178 / 112 | 38 / 41 | 4 (0) | 0 | 366 | 540 |
| 70 s after | 191 / 125 | 43 / 45 | 4 (0) | 0 | 367 | 553 |

Sampled peaks: grove 522 / 456 at 18.0 s, the engine 468 anon at 11.4 s (storing), the container
970 at 27.8 s, after the push. The two pushes took 18.6 and 18.5 s.

**Approximate attribution near the end of the check** (449 MiB anon in the clean timeline). The
following are cross-run estimates from a post-GC heap snapshot during the check (`memory.cjs
snapshot`, which collects first), allocator diagnostics (glibc's `malloc_stats()` and
`malloc_trim(0)` called from a debugger) and subsystem gauges. They are not a disjoint measurement of
resident bytes at one instant; residual uncertainty is about 20 MiB.

| MiB | what | how it is known |
|---|---|---|
| 63 | the process before the push: Node, two V8 isolates (25 + 12), RivetKit's runtime | the "before" row; a baseline, not the same allocations at the peak |
| 64.0 | grove: commit and tree bodies kept for the check (`PUSHED_BODY_BYTES`, full; 44,130 buffers) | snapshot: backing stores retained by `PushedObjects` |
| 30.9 | grove: `PushedObjects`' map, one entry for each of the 132,563 pushed objects | snapshot: the rest retained by `PushedObjects` |
| 16.9 | grove: the repository's chunk and object caches (8 MiB each) | snapshot: retained by `Lru` |
| 2.0 | grove: the walk driver's answer buffer | snapshot |
| about 16 | residual live data above baseline, mostly grove | snapshot total 156 MiB, less the above and the start's 26 |
| 87 + 4 | RivetKit: SQLite's process-wide pager cache, its VFS page buffer | RivetKit's gauges (accounted bytes, 2 s sampling) |
| about 50 | heap capacity above post-GC live size (garbage plus free capacity; residency not isolated) | heap total 124 against about 73 live |
| about 30 | external accounting not identified in the snapshot; garbage versus addon state not resolved | external 115 against 83 live |
| 24–57 | free allocator arena capacity in two diagnostic runs; resident share not isolated | `malloc_stats()`, system minus in use |
| about 45 | approximate unassigned remainder, uncertainty about ±20 | |

The diagnostic snapshot suggests roughly 130–135 MiB of incremental live data during the check,
including 64 MiB of kept bodies, about 31 MiB of object-index entries and 17 MiB of repository
caches; those named buffers fit their design limits, but this is not a proof of a total memory
bound. The snapshot gives each body's backing store as its byte length; whether the allocations
behind them are larger was not measured. Of the 31 MiB, the entries of the 88,433 blobs and other
objects kept without a body hold a `{ type }` object each (the snapshot's plain objects average
35 B), about 3 MiB; a shared object per type would save about that, not built. Making the kept
bodies 16 MiB lowers the peak by 53 MiB and makes the check 9.2–9.3 s against 6.7–7.3 s and the push
21.7 s against 18.9 (three runs, below): not made.

**+5 s after the push, a separate diagnostic run**: approximate incremental survivors and bytes
reclaimed by interventions, in the order they were made; counters are not directly interchangeable
with anonymous residency. MiB; glibc's figures in decimal MB.

| s after the client started | step | grove anon | heap used / total | external | glibc in use / system (MB) |
|---|---|---|---|---|---|
| 22.8 | 3 s after the push | 455 | 99 / 131 | 116 | 253 / 317 |
| 24.5 | just before the first `malloc_trim(0)` | 457 | 102 / 133 | 119 | |
| 25.5 | after the first `malloc_trim(0)` | 411 | 102 / 133 | 119 | 260 / 311 |
| 29.5 | just before a forced GC | 425 | 107 / 138 | 125 | |
| 31.5 | 1 s after a forced GC | 399 | 39 / 72 | 20 | 132 / 313 |
| 34.5 | just before a second `malloc_trim(0)` | 401 | 41 / 73 | 20 | |
| 35.5 | after a second `malloc_trim(0)` | 301 | 42 / 74 | 20 | 132 / 293 |
| 38.5 | after V8 shrank its heap | 218 | 37 / 39 | 20 | |

Across the samples on either side of each trim, anonymous memory fell by 46 MiB at the first trim
(457 to 411) and by 100 MiB at the second (401 to 301). Between those trims, forced GC was followed by
heap used falling from 107 to 39 MiB and external accounting from 125 to 20 MiB; the ledger does not
identify the bytes the second trim returned as those external buffers, nor separate the GC from other
work in between. A later sample after V8's heap shrink showed another 83 MiB decline in anonymous
memory. After it,
the estimated increment above baseline is about 30 MiB ((37 heap used + 20 external) − (23 + 4)), of
which the two caches are 16. RivetKit's pager cache (87 MiB in the clean run at this stage) was still
held: its idle release had not come. After all of it the process held 218 MiB: the baseline 63, the
about 30 above, the pager cache and page buffer (91 by the clean run's gauges) and about 34 MiB not
assigned.

Left alone, V8 collected on its own 23 and 35 s after the push in these two runs, and RivetKit's idle
release (`RIVETKIT_SQLITE_OPT_IDLE_RELEASE_MS`, 30 s) and the actor's sleep came at about 30 s;
between them grove's anon fell from about 450 MiB to 112 to 118, and 70 s after it held 118 to 125.
This is the observed timing, not a bound. Asleep, glibc holds 39 MB in use (37 MiB), and a forced trim
gives back 1 MiB (RivetKit trims after a database closes). The difference between the 51 MiB arena
reading and reported in-use memory is consistent with allocator overhead and fragmentation; this
experiment did not isolate it.

**A clone** (awake, after the push; 6.6 to 8.4 s over all runs below): grove's anon 121 → 327 MiB,
external up to 98, the pager cache 80 MiB. In a separate mid-clone snapshot run, collection reduced
external accounting from 128 to 41 MiB; reachable data included 16.3 MiB of caches and 17 MiB of
chunks held by pending promises. This establishes substantial reclaimable external memory, not an
attribution of all clone growth. **Four clones at once**: sampled maxima of grove's anon 568 MiB, its
external 291, the container 1,115 and the engine 503, not at one instant. Memory fell after the
clones completed and collection ran; a full native/live attribution was not obtained. **Idle**: in
this run a settled fresh process used about 122 MiB RSS and 56 MiB anon, with about 64 MiB
file-backed (node 48, RivetKit's napi module 13.5); startup RSS was about 179 MiB and declined within
a minute. This suggests a startup transient contributes to the 171–177 MiB starting RSS in the
earlier benchmark.

**The engine.** The separate engine retains a process-wide cold-store cache across actor sleep. Its
block-cache gauge read 234 MB after one push and 537 MB (approximately its 512 MiB capacity) after
three pushes and clones; metadata gauges read 6 and 22 MB. Unflushed memtables grew while storing
and later fell to approximately zero. Engine anon remained 367 MiB at +70 s after one push and
783–793 MiB after the later workload; its growth was not fully attributed
([rivet-notes](rivet-notes.md#the-engines-block-cache-keeps-what-was-written)).

Settings: two fresh instances each for A and B, one for each of the others; each instance ran three
pushes to new repositories (the first on the fresh instance, the others after it), three clones 5 s
apart and four concurrent clones. Each instance's runs in order, ms:

| setting | pushes | clones | 4 clones | grove anon peak, push 1 | engine anon 5 s after push 1 / push 3 |
|---|---|---|---|---|---|
| A: RivetKit's engine defaults (`dev.sh` before this change) | 19,185 18,862 18,931; 18,752 18,864 19,097 | 7,995 7,435 7,329; 7,788 7,169 7,346 | 18,864; 18,980 | 458; 459 | 362, 364 / 811, 805 |
| B: block cache 32 MiB and unflushed budget 64 MiB together | 19,888 18,976 19,739; 18,750 18,010 19,171 | 7,768 6,554 7,210; 7,779 7,167 7,021 | 19,040; 19,010 | 458; 459 | 146, 152 / 186, 192 |
| block cache 32 MiB alone (now `dev.sh`'s) | 18,518 18,344 18,887 | 7,857 7,498 7,176 | 19,496 | 457 | 155 / 192 |
| unflushed budget 64 MiB alone | 18,455 18,236 18,965 | 7,785 7,176 7,035 | 18,565 | 463 | 379 / 825 |
| C: `PUSHED_BODY_BYTES` 16 MiB | 22,549 20,943 21,695 | 8,433 7,379 7,263 | 18,896 | 405 | 414 / 816 |
| D: `GROVE_LOW_MEMORY=1` (pager caches 1 MiB and 32 MiB) | 19,693 20,187 19,823 | 7,985 8,123 7,669 | 19,793 | 407 | 386 / 819 |
| E: `RIVETKIT_SQLITE_OPT_IDLE_RELEASE_MS=5000` | 19,019 18,660 18,862 | 7,788 7,733 7,503 | 19,374 | 461 | 356 / 809 |

Across six pushes per configuration, uncapped times ranged 18.8–19.2 s and capped (B) times
18.0–19.9 s; the medians were 18.9 and 19.1 s. Clone medians were 7.39 and 7.19 s (six each; ranges
7.17–8.00 and 6.55–7.78); these runs do not establish equivalence for larger or sustained
workloads. In one instance with the block cache capped alone, engine anon was 155 MiB after push 1
and 192 MiB after push 3, compared with 146–152 and 186–192 MiB with both caps. Its three pushes took
18.3–18.9 s and three clones 7.18–7.86 s. In one instance with the unflushed budget capped alone, no
reduction was observed: engine peak anon was 492 MiB versus 481 MiB in the default comparison, and
anon after pushes 1 and 3 was 379 and 825 MiB.
`dev.sh` now caps the block cache alone for its embedded engine: SlateDB pauses writes while
unflushed bytes exceed their budget, and capping it showed no memory reduction in this workload (one
instance; not a finding of zero effect). The others are
reported, not made, as observed differences in three runs each: the 16 MiB bodies measured 15% more
per push; the low-memory pager caches measured 5% more per push and 8% per clone for 51 MiB less at
the peak; a 5 s idle release freed the pager cache 25 s sooner (grove's anon fell by 137 MiB at it)
with clones 4.6% slower when they came more than 5 s apart.

## Five gaps of the store closed, and the format benchmarks against stored packs (2026-11-24, this Mac only)

An Apple M4 Pro, Node v24.22.0, the release addon, with other work on the Mac (load 3.5 to 9).

**A commit's objects in batches** (`bench:workspace`, five runs before at `ef6ca0c` and five after at
`94c74c4`; each figure the median of the five runs' own medians, the runs' range after it):

| | before | after |
|---|---|---|
| commit a first tree of 10,000 files, 79.2 MiB | 1,457 ms (1,440 to 1,660) | 1,114 ms (1,054 to 1,264) |
| a commit of 1 to 5 files, all 1,000 | 4.16 ms (4.05 to 4.62) | 3.98 ms (3.57 to 4.70) |
| statements: a first tree of 10,000 files (a probe in `node:sqlite` memory) | 31,726, 21,108 of them inserts | 173, 108 of them inserts |
| statements: a commit of 3 files on 10,000 | 61, 26 of them inserts | 27, 4 of them inserts |

A small commit's time did not move beyond the runs' spread here, where a statement costs microseconds;
on Rivet, where one costs about 0.2 ms (rivet-notes.md, entry 9), 34 fewer are about 7 ms a commit, and
31,553 fewer about 6 s for the first tree (estimated from that cost, not measured on Rivet). The row of
`bench:workspace` that committed 60,000 files under Artifacts' limits now reports the commit refused
before a statement runs (60,102 objects over 50,000), in 160 ms.

**`log` with an offset**: 50 commits at offset 500 of 1,000 file-API commits, in `node:sqlite` memory,
20 calls: 552 statements and 10.6 ms a call before (`94c74c4`), 53 statements and 1.5 ms after
(`5761c0b`).

**A cold read through 1,000 small pushes** (`bench:repack pushes 1000`, one run each, the median of 30
cold reads): before gc, refused ("the request inflates to over 64 MiB") before (`5761c0b`); 74.9 ms
and 2,092 statements at `44fefa1`, which looked each pack's length up once; 73.6 ms and 2,055
statements at `713d625`, which reserves a whole chunk and gives back what it does not store, with no
lookup. After gc joined the packs, 15.96 ms and 87 statements before, 15.73 ms and 88 at `44fefa1`,
15.32 ms and 87 at `713d625`.

**After the review's fixes** (`713d625`; a commit counts the distinct objects it makes in a first pass
over its edited tree, encoding each tree twice): `bench:workspace`, five runs, medians of the runs'
medians: a first tree of 10,000 files 1,074 ms (1,059 to 1,141), a commit of 1 to 5 files 3.74 ms
(3.59 to 3.83), a log of 50 commits at offset 500 1.79 ms (1.75 to 1.89; 14 ms before, 14 to 16 over
five runs at `ef6ca0c`). Statements did not change: 173 for the first tree, 27 for a commit of 3 files.

**The lookup's preparation.** RivetKit 3.1.1 prepares every statement too (`sqlite3_prepare_v2` in
`query_statement`, finalized on return), so a lookup's preparation is paid on Rivet as well. Prepared
5,000 to 10,000 times on the walk's store: the lookup 39 to 43 µs, its loose half 16, its packed half
34, a plain join of `json_each` and `located` 5. Split in two statements it would cost more (16 + 34);
no clause dominates the packed half (without its `GROUP BY` 22 µs, without its columns' `CASE`s and
subqueries 16, in a noisy run). Turning its three `IN (SELECT oid FROM quarantine)` into a `LEFT JOIN`
saved 3.5 µs a prepare (38.5 to 39.7 against 42.0 to 43.3), but the walk took 3,575 to 3,733 ms with it
against 3,536 to 3,580 without (three runs each), so the query was left as it is.

**The format benchmarks** at `44fefa1`, three runs each, against the figures of 2026-11-20 below, when
pushes were stored as loose objects. None finished before `4b83525`: the tests' SQLite copied a stored
database's tables but not its indexes, so with no `located_oid` index every lookup of a packed object
scanned the 152,000 rows of `located` (2,000 of the walk's statements took 49 s). That was the
benchmarks' setup, not the walks. `check-bench.ts` also held nothing as the push's own (it read the
`objects` table, which pushes no longer write) and checked every body from the stored pack; it now
holds the stored pack's bodies, in quarantine, as a push does.

| | 2026-11-20 (loose) | 2026-11-24 (packs) |
|---|---|---|
| `bench-walk.sh`: time, statements | 1,494 to 1,514 ms, 100,001 | 3,533 to 3,632 ms, 50,031 |
| walk: peak RSS, held at the last statement, the walk's own bytes | 215.5 to 216.5 MiB, 0.2 MiB, 1.37 MiB | 341.5 to 356.9 MiB, 23.7 MiB, 1.37 MiB |
| `bench-select.sh` clone: time, held, own bytes | 1,035 to 1,085 ms, 0.5 to 0.7 MiB, 13.25 MiB | 1,914 to 1,949 ms, 33.4 MiB, 13.25 MiB |
| `bench-select.sh` fetch: time, held, own bytes | 7 ms, -0.3 to 0.1 MiB, 0.04 MiB | 15 to 16 ms, 0.5 to 0.7 MiB, 0.04 MiB |
| `bench-gc.sh`: time, held, own bytes | 2,926 to 2,939 ms, 0.0 MiB, 5.89 MiB | 8,080 to 8,167 ms, 23.4 MiB, 5.89 MiB |
| `bench-check.sh`: time, held, own bytes | 263 to 274 ms (156 to 169 batched, Node 23.10), 3.5 to 3.7 MiB, 6.29 MiB (6.03 batched) | 304 to 306 ms, 3.7 MiB, 6.03 MiB |

The walks' own bytes did not change, and the walk makes half the statements it did: bodies now come
from the chunks a read keeps. Its time is the lookups: 50,000 of them took 2.6 s of the 3.7, 49 µs
each, of which `node:sqlite` compiling the larger lookup of a packed object took 40 (9 µs prepared once,
49 prepared each call, as the tests' adapter does). gc's 8.3 s is half statements (the same lookups,
50,003 of them 3.0 s) and half resolving the pushed trees' deltas, which loose objects never needed; in
its profile `Lru.put` (`packs.ts`) took 10% of the CPU, not looked into further. What the runs hold
after them grew by 23 to 33 MiB for the walk, the select and gc; not measured further (a read keeps at
most 16 MiB of chunks and objects, `PackCache`, which may be part of it). gc's held figure is taken at
its first page of `objects`, which a store of packs leaves empty.

## Step 3 of the storage redesign: the streamed push (2026-11-23, this Mac only)

A push is now read as it arrives (`docs/design.md`, "Push"). Measured on this Mac (Apple M4 Pro,
Node 24.22, git 2.50.1, the release addon, a `node:sqlite` file in a temp directory), not on the
server: nothing here ran there. The packs are what git pushes for `main` of expressjs/express
(32,576 objects, 9.5 MiB) and of cloudflare/workerd (132,655 objects, 68.5 MiB, past the push
meter's 1 GiB, so pushed with a larger meter and no other limit raised), fed 64 KiB at a time.

**The base cache.** `pnpm --filter grove-format-napi bench:ingest` (the core alone, read-backs
answered from memory):

| cache | express: time, entries read back | workerd: time, entries read back |
|---|---|---|
| 8 MiB | 379 ms, 2,640 (0.8 MiB) | 3,174 ms, 7,657 (13.7 MiB) |
| 16 MiB | 371 ms, 2,599 (0.7 MiB) | 3,117 ms, 6,711 (7.6 MiB) |
| 32 MiB | 375 ms, 2,547 (0.6 MiB) | 3,082 ms, 6,297 (4.2 MiB) |
| 64 MiB | 364 ms, 2,388 (0.6 MiB) | 3,067 ms, 6,153 (2.8 MiB) |
| 256 MiB | 357 ms, 0 (peak 162 MiB) | 3,108 ms, 5,905 (1.6 MiB) |
| none | 361 ms, 0 (peak 162 MiB) | 3,354 ms, 0 (peak 2,468 MiB) |

In the order git writes a pack, a delta's base is usually an older object of a chain other objects
have passed since, so a cache of recently used objects catches few more of them as it grows: 256 MiB
still reads back 94% of what 32 MiB does. Through the store (`pnpm --filter grove-git bench:push`),
when the writer held only the 8 MiB batch it had not yet written, storing workerd at 8, 16, 32 and 64
MiB of cache sliced 3,387, 3,173, 3,146 and 3,141 chunks (with the check's slices, at 16 MiB of kept
bodies), and the push took 7.8, 7.7, 7.6 and 7.6 s. Express's peak RSS grew 100, 124 and 145 MiB at 8, 16 and 32
MiB, its time 893 to 898 ms at each. With no cache at all, workerd's chains are read back again and
again until the push passes 8 GiB of inflated bytes and is refused. The cache is 16 MiB.

**What the writer holds for read-backs.** Each read-back that reaches SQLite is a query, which on
Rivet costs far more than on this Mac. Counting the queries a push sends while storing:

| the writer holds | express | workerd: queries, storing (log) |
|---|---|---|
| the batch not yet written (before) | 525 | 3,049, 4,892 ms |
| a window of the last 8 MiB written | 0 | 2,983, 4,854 ms |
| a window of the last 16 MiB | 0 | 2,952, 4,888 ms |
| a window of the last 32 MiB | 0 | 2,817, 4,846 ms |
| a window of the last 64 MiB | 0 | 0, 4,696 ms |
| 16 MiB of blocks last written or read, 4 rows a query (chosen) | 0 | 2, 4,620–4,697 ms |
| the same, 56 blocks and the query's text in the 16 MiB | 0 | 3, 3,087–3,205 ms (the row above, rerun in that session: 2, 3,062–3,065 ms) |

Express's pack is 9.5 MiB, so any window holds nearly all of it. Workerd's read-backs are of bases
the stream's cache let go, and the cache already holds the ones it used last, so they reach far back
and a window of recent bytes catches few until it holds the whole pack (64 MiB of a 68.5 MiB pack),
which is a buffer that grows with the pack. But they fall in few places: the 2,983 that missed the 8
MiB window fell in 8 of the pack's rows. So the writer keeps one set of 16 MiB of 256 KiB blocks,
those it is writing and the rows read-backs fetched, and drops the one used longest ago that is
already stored. That is the 2 × 8 MiB the reservation counted for the batch and its copy before, so
the reservation is unchanged. Ordering or batching read-backs so one query serves many would need
the stream to ask for several at once; with 3 left, it isn't worth it.

**The push, against main (`bcef442`, the same method)**, fresh process each run:

| | main | step 3 |
|---|---|---|
| express: push | 892–894 ms | 849–864 ms |
| express: storing (log) | 638–673 ms | 612–627 ms |
| express: read back from SQLite while storing | | 0 queries |
| express: heap + external + array buffers, peak over the start | 61 MiB | 54–57 MiB |
| express: peak RSS of the process | 259 MiB | 263 MiB |
| workerd: push | 7,325–7,351 ms | 6,776–6,849 ms |
| workerd: storing (log) | 5,097–5,118 ms | 4,620–4,697 ms |
| workerd: the check (log) | 2,160–2,203 ms | 2,143 ms |
| workerd: read back from SQLite while storing | | 3 queries |
| workerd: heap + external + array buffers, peak over the start | 291 MiB | 145–146 MiB |
| workerd: peak RSS of the process | 932–950 MiB | 842 MiB |

The addon reports what it holds to V8, so "external" includes the stream's index and cache. Both
measuring scripts hold the pack and the body they send (twice workerd's 68.5 MiB) for the whole run,
which the RSS includes. The bodies kept for the check decide workerd's check: at 16 MiB of them it
took 2.73–2.81 s and the push 7.6 s, at 32 MiB 2.59 s, at 64 MiB 2.2 s, so they stay at 64 MiB.
Express's RSS is higher than main's though its counted memory is not: the cache churns through
express's 158 MiB of inflated objects in small allocations, and RSS followed the cache's size
above. What a server's push costs in time and in RSS through Rivet was not measured.

## The store as an agent's workspace (2026-11-22, `cdf61fd`)

`pnpm --filter grove-store bench:workspace` (`packages/store/scripts/workspace-bench.ts`), with the release addon: the store alone, with no git transport and no actor, on a `node:sqlite` file in a temp directory through the example's adapter (`examples/workspace/sqlite.ts`, rollback-journal mode).
The first tree is 10,000 files, 79.2 MiB in all: most 1 to 8 KiB, 303 of 100 KiB, one of 4 MiB and one of 3 MiB.
Then 1,000 commits each change 1 to 5 small files, the count drawn once a commit (3.04 files on average).
Apple M4 Pro (12 cores, 24 GiB), macOS 26.6.1, APFS, Node v24.22.0.
The Mac was shared with other work (load average 9 to 12). The second column is the first of three runs (17 to 18 s each); the third gives the range of that row's figure over all three.
A timed row says its statistic: a median of n samples with the fastest and slowest, where the median of an even n is the mean of the two middle samples; `n=1` is a single timing.

| What | First run | Over 3 runs | For an agent |
|---|---|---|---|
| Commit a first tree of 10,000 files | 1,432 ms (1,245 to 1,686, n=3) | 1.40 to 1.62 s | Importing a project takes about a second and a half, once. |
| A commit of 1 to 5 files, the first 100 | 4.20 ms (2.08 to 24, n=100) | 3.5 to 4.2 ms | |
| A commit of 1 to 5 files, the last 100 | 3.79 ms (1.92 to 14, n=100) | 3.8 to 4.5 ms | Over these 1,000 commits the cost did not grow; an ordinary commit reads no history. |
| A commit of 1 to 5 files, all 1,000 | 4.11 ms (1.92 to 28, n=1000) | 3.7 to 4.1 ms | About 240 commits a second from one writer. |
| Read a small file by path at the tip | 0.22 ms (0.18 to 0.96, n=50) | 0.22 to 0.23 ms | Thousands of reads a second. |
| Read a small file by path, 500 commits back | 0.20 ms (0.17 to 0.37, n=50) | 0.20 to 0.21 ms | An old commit reads as fast as the tip, given its id. |
| Read the 4 MiB file at the tip | 10 ms (7.68 to 20, n=10) | 9.5 to 12 ms | About 400 MiB/s. |
| List a directory of 20 files | 0.19 ms (0.16 to 0.53, n=50) | 0.19 ms | About 0.2 ms a directory. |
| List the root | 0.08 ms (0.07 to 0.18, n=50) | 0.08 ms | |
| `stat` a file | 0.19 ms (0.17 to 0.44, n=50) | 0.19 to 0.21 ms | As cheap as a listing. |
| `log` of 50 commits | 1.21 ms (1.12 to 1.59, n=20) | 1.19 to 1.25 ms | Recent history is cheap. |
| `log` of 50 commits, offset 500 | 15 ms (13 to 22, n=20) | 14 to 17 ms | Paging back costs every commit skipped: see below. |
| `diff` of the tip and 100 commits back (294 paths) | 22 ms (20 to 28, n=20) | 22 to 24 ms | It skips subtrees that did not change and reads every entry of each directory that did. |
| `Db.ancestors` of the tip (1,001 ids, one query) | 1.46 ms (1.40 to 1.72, n=20) | 1.4 to 1.9 ms | Not on a workspace's path; see below. |
| Fork: clone the 38.5 MiB file with `cp -c` | 3.66 ms (3.04 to 4.18, n=5) | 3.7 to 5.3 ms | Mostly the cost of starting `cp`: the next row. |
| Fork: `cp -c` of an empty file | 3.78 ms (3.65 to 4.15, n=5) | 3.8 to 6.3 ms | Starting `/bin/cp`, with nothing to clone. |
| Fork: copy the file with `copyFileSync` | 44 ms (32 to 174, n=5) | 42 to 60 ms | Node copies every byte on macOS: grows with the database. |
| Fork: `VACUUM INTO` a new file | 107 ms (78 to 136, n=5) | 107 to 179 ms | The safe copy in any journal mode (what the example does): it rewrites the database. |
| Fork: the first commit on the clone | 25 ms (18 to 45, n=5) | 25 to 28 ms | The clone's first write pays for its copy-on-write. |
| Fork: the next commit on the original, after each fork | 5.73 ms (3.28 to 7.14, n=5) | 5.7 to 9.2 ms | |
| The database file at the end | 38.5 MiB, 0 pages free | the same | 1,006 commits' 22,669 objects: 97.7 MiB, 30.5 MiB compressed. |
| gc after deleting a branch of 100 commits | 312 ms (n=1), 1,291 objects deleted | 275 to 447 ms | Throwing away a failed attempt costs a fraction of a second. |
| The file before and after that gc | 39.7 MiB, then 39.8 MiB, 309 pages free | the same | gc frees pages inside the file; the file does not shrink. |
| SQLite's `VACUUM` after it (outside the store) | 325 ms (n=1), 38.4 MiB | 325 to 463 ms | The host shrinks the file when it wants the space back. |
| A commit of 60,000 files under Artifacts' limits, in its own process | accepted, 3,139 ms (n=1), 60,102 objects | 3.1 to 4.1 s | A push of these objects would be refused at 50,000: see below. |
| That process's peak RSS | 111 MiB before the commit, 368 MiB after | 344 to 381 MiB after | |
| Peak RSS of the benchmark's own process | 164 MiB holding the first tree, before any commit; 511 MiB after the first trees; 513 MiB at the end | 513 to 567 MiB at the end | The benchmark keeps its 79 MiB tree to the end; see below for the commit's share. |

What the weak figures come from, measured with a CPU profile and by counting the statements each call runs (through `spied` from `test/sqlite.ts`, in scripts not kept). These probes used their own trees and changes, not the benchmark's workload:

- **The first tree: one statement pair for each object.** Committing 10,000 files ran 21,172 statements, 21,107 of them single-row `INSERT`s: `writeCommit` (`commit.ts`) stores each blob and tree with its own `putObject`, which runs `Tx.putObjects` with one row (a quarantine insert, then an object insert), though `putObjects` takes 200 rows a statement. In a profile of 10,000 files of 4.5 KiB (842 ms), SQLite running statements took 199 ms, preparing them 115 ms (the adapter prepares every statement anew), the addon's native code about 50 ms, and V8's garbage collection 48 ms. I would collect a commit's new blobs and trees and write them through `putObjects` in batches, as a push does, and cache prepared statements in the adapter.
- **Peak memory during the first tree: about three times its size.** A commit of an 80 MiB tree raised a process from 104 to 345 MiB of RSS. When the commit returned, `process.memoryUsage().arrayBuffers` was 119 MiB, and after a timer tick and a forced collection, 0. That much is measured. The likely reading: most of it was each blob's `Buffer` copy and its compressed body, which nothing held after the commit. Whether writing in batches would let them be freed sooner is untested.
- **A small commit: about 40 statements and a sync.** A commit of 2 files ran 40 statements (19 inserts: two for each new blob, tree and commit; 7 object reads; 6 lookups for the check). In a profile of 300 such commits (4 ms each), running statements took 1.4 ms of each commit, `BEGIN` and `COMMIT` 1.1 ms (the commit's write to disk), and preparing 0.3 ms. An ordinary commit reads its branch's tip and the trees on the changed paths, never older history.
- **`log` with an offset: one query for each commit skipped.** `log` (`history.ts`) walks first parents and reads and inflates every commit it skips: 50 commits at offset 500 ran 552 queries. The `parents` index could skip them in one recursive query, as `Db.ancestors` does, but it does not record which parent is first (its key is `(oid, parent)`), so it would need the parent's position.
- **`Db.ancestors`: the whole history in one result.** It is not on a workspace's path: only a fetch's selection calls it (`format/selected.ts`), which splits the result into pages after the query has returned all of it. Its `LIMIT` comes from the meter: 100 bytes charged an id, so up to about 43 million ids under a fetch's 4 GiB. Over 1,001 commits it cost 1.5 ms. I would bound the query by the walk's own budget, or read it in rounds of levels, so a long history is never held in one result.
- **`diff`: one query for each tree that differs.** 241 paths 100 commits apart (an earlier workload) ran 209 queries. `diffTrees` skips subtrees whose ids match and reads every entry of each directory whose id differs, so a one-file change in a wide directory costs that directory's width.
- **The 4 MiB read.** The query returns the compressed body as hex (RivetKit returns a BLOB as an array of numbers, "Storage" in design.md), so the bytes cross twice their size and are decoded before they are inflated.
- **The fork.** `cp -c` of 38.5 MiB took about what `cp -c` of an empty file did, so the clone itself costs little next to starting the process. A new connection on the same file is not slower (3.1 ms against 3.2 ms, measured once); the first commit on a cloned file is. APFS gives the clone its own blocks as they are written, and the new file's pages are not yet in the cache. That is the shape of Rivet's fork too: the cost moves to the first touch. Node's `copyFileSync` with `COPYFILE_FICLONE` copies every byte on macOS (libuv clones only on Linux; `COPYFILE_FICLONE_FORCE` fails with `ENOSYS`). A copy of the file alone is a fork only if nothing writes from before the copy starts until it ends, and then only in rollback-journal mode, or in WAL mode after a `PRAGMA wal_checkpoint(TRUNCATE)` that returned `busy` = 0. In WAL mode committed pages not yet checkpointed are in the `-wal` file, and the checkpoint reports `busy` = 1 without failing while another connection holds a read snapshot: a copy made then is corrupt. `VACUUM INTO` is safe in either mode, at the cost of rewriting the database, and is what the example does.
- **gc does not give space back.** It deleted 1,291 objects and left 309 free pages (1.2 MiB) inside a file that grew by 0.1 MiB. Later writes reuse those pages. Only `VACUUM` shrinks the file, and it rewrites the whole database. I would leave that to the host, or create the database with `auto_vacuum = INCREMENTAL` and have gc run `incremental_vacuum`.
- **`commit` counts no objects.** `checkCommit` (`commit.ts`) charges a commit's bytes against `maxPushBytes` and each file against `maxFileBytes`, but never compares the number of new objects with `maxObjects`. Under Artifacts' limits, a commit of 60,000 one-line files was accepted (60,102 objects), where a push of the same objects is refused at 50,000. I would count the blobs and trees `editTree` writes against `maxObjects`.

What using the API this way showed missing or awkward (not changed here):

- With the default limits (`unlimited`), a commit of a 70 MiB file is accepted, but `read` and `readBlob` refuse it ("the request inflates to over 64 MiB"): nothing can read the file back through the file API.
- A commit's time is the time of the call in whole seconds, so commits differ in id across seconds, and two identical commits (the same tree, parents, author and message) made within one second get the same id. The example's test blanks the ids out.
- `diff` names paths and their status only. To see what changed in a file, an agent reads both versions.
- A branch is made with `updateRefs` and a full ref name (`refs/heads/try`), while `commit` takes the short name (`try`).

## What the writer's blocks save on Rivet (2026-11-23, `06a76f0`)

Same server and scripts' build (`scripts/dev.sh`, its settings), with the three limits raised for
both repositories. Each mode got a fresh process and an empty data directory once a round; in it,
express was pushed, then workerd's size, each to a new repository. The four modes ran in the same
order every round, three rounds; medians, with the range of the three runs. "Without" holds only the
8 MiB batch not yet written and reads each stored part of a read-back with one `substr`, as the first
build of step 3 did: it compares two ways of reading back, not a cache against none in SQLite. The
stream asked for 2,515 read-backs storing express and 6,718 storing workerd's size in every run.

| the writer holds | express: storing | its SQLite reads | workerd: storing | its SQLite reads | workerd: engine CPU, whole push |
|---|---|---|---|---|---|
| 56 blocks, 16 MiB with the query's text (as it is) | 1,430 ms (1,410–1,446) | 0 | 10,079 ms (9,951–10,088) | 2 queries, 12 ms | 9,240 ms (9,200–9,290) |
| 40 blocks, 12 MiB | 1,458 ms (1,444–1,510) | 0 | 10,209 ms (10,127–10,266) | 8 queries, 36 ms | 9,220 ms (9,210–9,280) |
| without | 1,719 ms (1,674–1,744) | 525 slices, 259 ms | 12,186 ms (11,982–12,322) | 3,078 slices, 1,827 ms | 9,320 ms (9,180–9,340) |
| without, and `GROVE_LOW_MEMORY=1` | 1,731 ms (1,720–1,740) | 525 slices, 264 ms | 12,138 ms (12,087–12,195) | 3,078 slices, 1,753 ms | 9,680 ms (9,630–9,710) |

Whole pushes: express 2,574 ms (2,574–2,617) as it is and 2,895 ms (2,772–2,930) without; workerd's
size 17,299 ms (17,199–17,459) and 19,405 ms (19,274–19,467).

Without the blocks, storing took longer in every round: express by 228, 334 and 289 ms (the medians
differ by 289 ms, 20%), workerd's size by 2,031, 2,234 and 2,107 ms (21%). Its 3,078 slice calls
had a median total of 1,827 ms, about 0.59 ms per slice. The engine's CPU over the whole push had medians 80 ms apart, with
overlapping ranges; the slices' pages were not counted in these pushes. `repros/09-small-reads.mjs`
counts them outside grove: with the actor awake, slices of rows it wrote made no VFS page request,
and batch median statement latencies remained about 0.2 ms or more under defaults ([rivet-notes.md](rivet-notes.md#sqlite-execute-latency-with-no-vfs-page-requests-and-after-actor-sleep)).
The blocks stay at 56: 40 stored workerd's size slower in every round (by 176, 178 and 130 ms; the
medians differ by 130 ms), with 8 queries for 2, to save 4 MiB of the 279 MiB a push reserves under
the default limits.

## The core as WebAssembly against the native addon (2026-11-23, `06a76f0`)

grove's Rust core is reached from Node through a native addon. The same core was built as a WebAssembly
module with the addon's interface (wasm-bindgen 0.2.129, `wasm32-unknown-unknown`) and measured against
it through real Rivet actors on the server, the two alternating, each on a fresh container with empty
data, two rounds pooled. The module was not kept: clones, fetches, reads and small pushes cost the same
through either, and a whole push is 12% slower on express and 31% slower on a repository of workerd's
size, in time and in server CPU. Most of that is SHA-1, which in WebAssembly has none of the processor's
SHA instructions: hashing 1 MiB blobs took 3.2 times as long (1,805 ms a GiB against 567), and `+simd128`
changed nothing. The module is one 620 KB file for every platform where the addon is 1.3 to 1.4 MB for
each; it copies every input in and every output out where the addon reads JavaScript's buffers in place;
its memory only grows (the idle process rested 24 to 34 MiB higher); and a panic would leave the one
instance unusable for the whole process. What it would buy is loading in runtimes that take no native
code, and grove runs on none today.

**express**

`RUNS=5 BIG_RUNS=3 SLEEP_RUNS=2 CONC_RUNS=2`, so 10 or 6 or 4 runs per binding pooled, as the second column says.

| metric | runs | addon | WebAssembly | wasm / addon |
|---|---|---|---|---|
| push, whole repository | 6, 6 | 2,530.5 ms | 2,823 ms | 1.12 |
| push, whole repository, server cpu | 6, 6 | 3,719 ms | 4,081.5 ms | 1.10 |
| push: storing objects (log) | 6, 6 | 1,452.5 ms | 1,780.5 ms | 1.23 |
| memory after a push: process | 6, 6 | 296.5 MiB | 300.5 MiB | 1.01 |
| memory after a push: container | 6, 6 | 427 MiB | 409 MiB | 0.96 |
| clone, awake | 10, 10 | 708.5 ms | 711 ms | 1.00 |
| clone, awake, server cpu | 10, 10 | 430 ms | 423.5 ms | 0.98 |
| clone, asleep | 4, 4 | 976 ms | 949.5 ms | 0.97 |
| ls-remote, asleep (first request after wake) | 4, 4 | 147.5 ms | 147.5 ms | 1.00 |
| ls-remote, awake | 10, 10 | 81.5 ms | 83.5 ms | 1.02 |
| push, one small commit | 10, 10 | 122.5 ms | 125 ms | 1.02 |
| fetch, one new commit | 10, 10 | 138.5 ms | 139 ms | 1.00 |
| fetch, one new commit, server cpu | 10, 10 | 153 ms | 151.5 ms | 0.99 |
| 10 clones at once: total | 4, 4 | 3,828.5 ms | 3,876.5 ms | 1.01 |
| 10 clones at once, server cpu | 4, 4 | 3,135.5 ms | 3,189.5 ms | 1.02 |
| 10 clones at once: peak memory (container) | 4, 4 | 582 MiB | 567.5 MiB | 0.98 |
| fork (server's forkMs) | 10, 10 | 75 ms | 80.5 ms | 1.07 |

**workerd**

`/root/grove-work/workerd.git`, a copy with raised limits as in step4-run.sh (`maxPushBytes` 128 MiB, `maxObjects` 250,000, `PUSH_BYTES` 8 GiB), `RUNS=3 BIG_RUNS=1 SLEEP_RUNS=1 CONC=4 CONC_RUNS=1`:

| metric | runs | addon | WebAssembly | wasm / addon |
|---|---|---|---|---|
| push, whole repository | 2, 2 | 17,937 ms | 23,517 ms | 1.31 |
| push, whole repository, server cpu | 2, 2 | 26,878 ms | 35,161 ms | 1.31 |
| push: storing objects (log) | 2, 2 | 10,190.5 ms | 15,328.5 ms | 1.50 |
| memory after a push: process | 2, 2 | 515.5 MiB | 525.5 MiB | 1.02 |
| clone, awake | 6, 6 | 6,621.5 ms | 6,622 ms | 1.00 |
| clone, awake, server cpu | 6, 6 | 2,455.5 ms | 2,363.5 ms | 0.96 |
| clone, asleep | 2, 2 | 7,184 ms | 7,216 ms | 1.00 |
| ls-remote, asleep (first request after wake) | 2, 2 | 150.5 ms | 168.5 ms | 1.12 |
| ls-remote, awake | 6, 6 | 86.5 ms | 99 ms | 1.14 |
| push, one small commit | 6, 6 | 131 ms | 136 ms | 1.04 |
| fetch, one new commit | 6, 6 | 183.5 ms | 177.5 ms | 0.97 |
| 4 clones at once: total | 2, 2 | 16,707 ms | 16,645.5 ms | 1.00 |
| 4 clones at once, server cpu | 2, 2 | 7,479 ms | 7,534.5 ms | 1.01 |
| 4 clones at once: peak memory (container) | 2, 2 | 1,053 MiB | 1,033.5 MiB | 0.98 |

The 12 to 14 ms more for workerd's ls-remote is plausibly its advertisement of many refs being copied into and out of the module. That is only two and six runs.


## After step 4 of the storage redesign (2026-11-23, `efe8d0c`)

gc rewrites a pack half of whose bytes are dead and joins more than 16 packs under 1 MiB; the
`deltas` layout is gone. Same server and scripts; the figures are from the branch at `e4e2913`.

| | step 3 | step 4 |
|---|---|---|
| express push, whole repository | 2,446 ms | 2,503 ms |
| express clone, awake / asleep | 720 / 960 ms | 713 / 942 ms |
| express: 10 clones at once | 3.9 s | 3.9 s |
| workerd's size: push | 18,971 ms | 18,043 ms |
| workerd's size: clone, awake / asleep | 6.7 / 7.1 s | 6.5 / 7.1 s |
| workerd's size: process after the push | 509 MiB | 524 MiB |
| a session's small push, p50 / p99 | 303 / 472 ms | 266 / 397 ms |
| a session's clone, p50 | 240 ms | 235 ms |
| forks a second, 8 at once | 24 | 25 |
| disk a session | 204 KiB | 222 KiB |

Nothing on the paths a client waits for changed, and the numbers say so. An earlier run of the same
step measured 373 KiB of disk a session where this one measured 222: the data dir is the engine's,
and when it compacts moves that figure more than grove does. What the step buys is measured by
`pnpm --filter store bench:repack`, on plain SQLite on a Mac:

| after | before gc repacked | after |
|---|---|---|
| 100 small pushes | 101 packs, a clone 108 statements | 1 pack, 8 statements |
| 1,000 small pushes | 1,001 packs, a cold file read refused at 64 MiB | 1 pack after 4 gc runs, the read 87 statements |
| 50 rounds of 5 commits and an amended force-push | 101 packs, 1.14 MiB | 17 packs, 1.00 MiB |
| 30 side branches pushed and deleted | 3.22 MiB, 2.77 of it dead | 0.43 MiB |
| one pack, 30 MiB live and 31 MiB dead | 61.2 MiB | 30.1 MiB, in 170 ms |

Objects the file API writes stay loose: packed, 1,000 commits took 3.80 MiB where they took 4.25, and
a file read took 0.48 ms where it took 0.19, with log and diff two to three times slower.

## After step 3 of the storage redesign (2026-11-23, `23fdcb7`)

A push is read as it arrives and nothing a client sends is gathered first. Same server and scripts;
the figures are from the branch at `3bf0f85`, and what changed after it is charging, not work.

| | step 2 | step 3 |
|---|---|---|
| express push, whole repository | 2,293 ms | 2,446 ms |
| express push: storing objects | 1,273 ms | 1,438 ms |
| express: process after a push | 288 MiB | 290 MiB |
| workerd's size: push | 19,773 ms | 18,971 ms |
| workerd's size: storing objects | 10,016 ms | 10,636 ms |
| workerd's size: process after the push | 582 MiB | 509 MiB |
| a session's small push, p50 / p99 | 281 / 429 ms | 303 / 472 ms |
| memory a push reserves | 469 MiB | 279 MiB |

Clones, forks and sessions' clones are as after step 2. The step buys a reservation 190 MiB smaller,
so more pushes run at once, and memory that does not grow with the pack; it costs a few percent on
small pushes. The branch's first build read delta bases back from SQLite 525 times for express and
3,049 times for the large pack and stored 25 to 37% slower here than step 2, where a local file
showed no difference. A later experiment (the section above) measured 0.59 ms a slice in the actor's
process and little change in the engine's CPU over the push. The writer now holds
16 MiB of blocks last written or read, and those counts are 0 and 3.

## After step 2 of the storage redesign (2026-11-23, `bcef442`)

A clone of a clean repository now sends its stored packs as they are, and the walk sends stored
entries in stored order (`docs/design.md`). Same server and scripts; the figures are from the
branch's first build (`50417b2`), and what changed after it is not on the measured paths.

| express | before the redesign | step 1 | step 2 | plain git |
|---|---|---|---|---|
| clone, awake | 2,804 ms | 3,884 ms | 731 ms | 643 ms |
| clone, asleep | 8,992 ms | 4,147 ms | 979 ms | |
| 10 clones at once | 20,152 ms | 21,486 ms | 3,972 ms | 2,977 ms |
| 10 clones at once: peak memory | 1,268 MiB | 628 MiB | 531 MiB | 21 MiB |
| push, whole repository | 6,513 ms | 2,263 ms | 2,293 ms | 1,005 ms |

| workerd's size (132,563 objects) | before | step 1 | step 2 | plain git |
|---|---|---|---|---|
| clone, awake | 17,311 ms | 43,194 ms | 6,692 ms | 6,493 ms |
| clone, asleep | 109,259 ms | 49,427 ms | 7,499 ms | |
| 4 clones at once | 52,906 ms | 111,398 ms | 17,561 ms | 15,127 ms |
| 4 clones at once: peak memory | 1,461 MiB | 1,168 MiB | 970 MiB | 16 MiB |
| push | 87,392 ms | 17,922 ms | 19,773 ms | 8,689 ms |
| disk: data dir growth | 2,866 MiB | 271 MiB | 266 MiB | 73 MiB |

Cloudflare's talk on Artifacts gave 27 s for this push and 8 s for this clone. The clone is now the
client's own `index-pack` (7.5 s for this pack on this server, with nothing in the way).

Sessions and forks, as in the section below: push p50 281 ms, clone p50 260 ms, 220 KiB a session;
23 forks a second, the slowest of 300 at 1,089 ms; a clone of a fork of express 1,157 ms (26,497 ms
before the redesign). No operation failed.

## After step 1 of the storage redesign (2026-11-23, `25b53a7`)

A push is now kept as the pack it arrived as (`docs/design.md`, "Stored packs"). Same server, same
scripts as the rerun below; express is medians of 3 to 5 runs, the repository of workerd's size is
one push and three clones with the three limits raised as before.

| express | before (`a6f997d`) | step 1 | plain git |
|---|---|---|---|
| push, whole repository | 6,513 ms | 2,263 ms | 970 ms |
| push: storing objects | 5,467 ms | 1,251 ms | |
| clone, awake | 2,804 ms | 3,884 ms | 643 ms |
| clone: planning the pack | | 2,173 ms | |
| clone, asleep | 8,992 ms | 4,147 ms | |
| 10 clones at once | 20,152 ms | 21,486 ms | 2,995 ms |
| 10 clones at once: peak memory | 1,268 MiB | 628 MiB | |
| process after a push | 352 MiB | 286 MiB | |
| disk: data dir growth | 124 MiB | 20 MiB | 10 MiB |

| workerd's size (132,563 objects) | before | step 1 |
|---|---|---|
| push | 87,392 ms | 17,922 ms |
| push: storing objects | 73,356 ms | 9,332 ms |
| clone, awake | 17,311 ms (the first after a push 44,287 to 81,641) | 43,194 ms |
| clone: planning the pack | 5,886 ms | 9,576 ms |
| clone, asleep | 109,259 ms | 49,427 ms |
| 4 clones at once | 52,906 ms, peak 1,461 MiB | 111,398 ms, peak 1,168 MiB |
| process after the push | 658 MiB | 580 MiB |
| disk: data dir growth | 2,866 MiB | 271 MiB |

Pushes and disk improved as the design estimated. A warm clone is slower: the fetch still walks every
object and rebuilds a pack out of the stored one, and it now resolves trees through delta chains to
do it. Step 2 replaces that path.

Two workloads Cloudflare names for Artifacts, 8 clients at once, no operation failed in either run:

| | before (`f1e4e1c`) | step 1 |
|---|---|---|
| 400 sessions of 15 pushes and 3 clones: push p50 / p99 | 232 / 359 ms | 261 / 402 ms |
| the same: clone p50 / p99 | 232 / 326 ms | 236 / 327 ms |
| disk a session | 348 KiB | 202 KiB |
| 300 forks of express: forks a second | 12 | 27 |
| fork, whole call: p50 / max | 389 / 6,090 ms | 239 / 950 ms |
| disk a fork | 426 KiB | 133 KiB |
| clone of a fork | 26,497 ms | 5,062 ms |

## The rerun (2026-11-22, `a6f997d`)

The same method as every run since the first ("How it was measured" below): an isolated instance
(`grove-perf`, its own engine, 1,500 MiB, test hooks off) beside plain git over HTTP on the same
VPS (4 vCPU arm64, 8 GB), expressjs/express (32,576 objects, 9.9 MiB pack), medians of 5 runs,
3 for the clone asleep and for 10 clones at once. Load at the start 1.4.

| What | grove | plain git | grove / git |
|---|---|---|---|
| Push, whole repository | 6,513 ms | 962 ms | 6.8x |
| Push: storing objects (log) | 5,467 ms | | |
| Push, one small commit | 118 ms | 69 ms | 1.7x |
| Clone, awake | 2,804 ms | 634 ms | 4.4x |
| Clone: planning the pack (log) | 1,026 ms | | |
| Clone, asleep | 8,992 ms | | |
| 10 clones at once: total | 20,152 ms | 2,984 ms | 6.8x |
| 10 clones at once: peak memory | 1,268 MiB | 21 MiB | 60x |
| Fetch, one new commit | 138 ms | 60 ms | 2.3x |
| ls-remote | 86 ms | 39 ms | 2.2x |
| Fork (server's forkMs) | 146 ms | | |
| Fork (api call, wall) | 1,681 ms | | |
| Memory after a push: process | 352 MiB | | |
| Disk: objects and deltas (logical) | 55 MiB | 10 MiB | 5.5x |
| Disk: data dir growth | 124 MiB | | |

Against the run at `a650156` below: the whole push 8.8 s to 6.5 s, the clone awake 3.3 s to
2.8 s, the process after a push 430 MiB to 352 MiB.

### A repository of cloudflare/workerd's size (2026-11-22, `a6f997d`, three limits raised)

cloudflare/workerd's `main`: a 94 MiB pack of 175,319 objects, 72 MiB as a bare repository. grove
refuses it as it stands, at each of three limits in turn: the push's 64 MiB, its 50,000 objects,
and the 1 GiB a push may inflate to (`PUSH_BYTES`). The figures below are from a test instance
with those raised to 128 MiB, 250,000 objects and 8 GiB, and nothing else changed; one push, 3
runs of the small operations, 4 clones at once.

| What | grove | plain git | grove / git |
|---|---|---|---|
| Push, whole repository (n=1) | 87,392 ms | 8,689 ms | 10x |
| Push: storing objects (log, n=1) | 73,356 ms | | |
| Push, one small commit | 130 ms | 85 ms | 1.5x |
| Clone, awake | 17,311 ms | 6,493 ms | 2.7x |
| Clone: planning the pack (log) | 5,886 ms | | |
| Clone, asleep (n=1) | 109,259 ms | | |
| 4 clones at once: total (n=1) | 52,906 ms | 15,127 ms | 3.5x |
| 4 clones at once: peak memory (n=1) | 1,461 MiB | 16 MiB | 91x |
| Fetch, one new commit | 176 ms | 79 ms | 2.2x |
| ls-remote | 104 ms | 39 ms | 2.7x |
| Fork (server's forkMs) | 1,746 ms | | |
| Memory after a push: process (n=1) | 658 MiB | | |
| Disk: objects and deltas (logical) | 713 MiB | 73 MiB | 9.8x |
| Disk: data dir growth | 2,866 MiB | | |

What it shows: the small operations stay within 1.5x to 2.7x of git at this size, while
everything that touches every object does not. 73 of the push's 87 s are storing objects; each
object is kept whole in its own row, which is also the tenfold disk. The clone asleep reads all of
it back through the actor's cold storage.

## Now (2026-11-18, commit a650156)

Measured through the former TypeScript format layer, the only one then. The Rust core, now the
only format layer, was measured against it in "The two format layers in turn on the server" below.

An isolated instance (`grove-mem`, its own engine, 1,500 MiB, test hooks off, dev.sh's default
SQLite settings) on the VPS, plain git beside it. 1-minute load during the run: min 0.92, median
2.08, max 4.59. Medians of 5 runs (3 for the asleep and the concurrent clones), the range in brackets.

| metric | grove | plain git | grove / git |
|---|---|---|---|
| push, whole repository | 8.8 s (8.8–9.3) | 1.00 s (0.98–1.09) | 8.9x |
| push, whole repository: server CPU | 14.2 s (13.4–16.8) | 1.36 s (1.26–1.38) | 10.5x |
| push: storing objects (grove's log) | 6.9 s (6.7–7.1) | | |
| push, one small commit | 126 ms (116–140) | 71 ms (69–80) | 1.8x |
| clone, awake | 3.3 s (3.1–4.0) | 0.66 s (0.66–0.66; 0.77 s before `git gc`) | 5.0x |
| clone, awake: server CPU | 4.0 s (3.7–4.8) | 0.11 s (0.11–0.14) | 37x |
| clone: planning the pack (grove's log) | 1.5 s (1.4–1.9) | | |
| clone, asleep (after 45 s idle) | 9.3 s (9.0–9.4) | no such state: 0.66 s | 14x |
| clone, asleep: server CPU | 12.0 s (11.9–12.1) | | |
| fetch, one new commit | 141 ms (134–153) | 66 ms (64–76) | 2.1x |
| fetch, one new commit: server CPU | 136 ms (123–144) | 28 ms (25–29) | 4.9x |
| ls-remote | 94 ms (86–107) | 43 ms (36–47) | 2.2x |
| 10 clones at once: total | 22.2 s (22.1–23.2) | 3.0 s (3.0–3.0) | 7.4x |
| 10 clones at once: server CPU | 35.3 s (35.3–36.8) | 0.84 s (0.83–0.86) | 42x |
| 10 clones at once: peak memory (container: grove and its engine) | 1,322 MiB (1,292–1,339) | 21 MiB | 63x |
| fork (server's `forkMs`) | 145 ms (134–149; 1.7 s through `api.ts`, mostly npx) | none | |
| memory after a push | container 859 MiB (552–1,097), process 428 MiB (389–478) | under 1 MiB | |
| disk a repository takes | 56 MiB logical; the data dir grew 113 MiB | 10 MiB | 5.6x (logical) |

Against the table before (below, `15223ed`, a load about as high): push 11.4 → 8.8 s, clone
4.2 → 3.3 s, asleep clone 11.6 → 9.3 s, ten clones 28.7 → 22.2 s. Memory did not move: the
process after a push 422 → 428 MiB, ten clones 1,378 → 1,322 MiB. Why is the next section.

## A push's memory, its delta bases, and inflating walk bodies in Rust (2026-11-21)

On a Mac laptop shared with other builds, Node 24.22, the release addon; three runs each.

**A push of a 64 MiB pack** (64 blobs of 1 MiB of random bytes, read through `ingestPack` with a
sink that keeps nothing; the process holds 150 MiB with the pack loaded). Peak RSS of the process:
270.0, 270.5, 269.9 MiB before; 200.9, 205.0, 200.2 MiB once the reader keeps no copy of the pack.

**Delta bases held at once** (`bench:ingest`, a repository's whole history as `git push` sends it
to grove, with ofs-deltas), against `BASE_BYTES`, now 128 MiB:

| repository | pack | objects | bases held at most |
|---|---|---|---|
| grove | 3.3 MiB | 7,475 | 5.8 MiB |
| lawful | 43.4 MiB | 14,526 | 55.1 MiB |
| next-scriptc | 167.9 MiB | 9,317 | 5.4 MiB |
| agentos | 595.1 MiB | 246,781 | 12.5 MiB |

Reading times did not move without the copy (before → after, ms): grove 623–630 → 631–635, lawful
1,463–1,542 → 1,469–1,492, next-scriptc 2,225–2,368 → 2,189–2,249, agentos 20,853–27,425 →
20,124–21,902.

**Walk bodies inflated in Rust, tried and not kept.** The drivers handed the stored stream to the
addon, which inflated it (`flate2`, the pure-Rust backend):

| bench | Node's zlib (kept) | Rust, a decoder a body | Rust, one decoder a batch |
|---|---|---|---|
| `bench-walk.sh`, ms (peak RSS MiB) | 1,477–1,514 (211–268) | 1,636–1,673 (180) | 1,659–1,687 (180–182) |
| `bench-select.sh` clone, ms (peak RSS MiB) | 1,014–1,028 (399–420) | 1,296–1,318 (277–306) | 1,109–1,212 (280–287) |
| `bench-gc.sh`, ms | 3,180–3,224 | 3,641–3,697 | |
| `bench-check.sh`, ms | 229–231 | 230–232 | |

It held less, and was slower: 51,000 commit-sized streams inflate in 205 ms in `flate2` against
95–98 ms in Node's zlib (a scratch benchmark of the two alone). The check's bench pushes its
history, whose bodies the check walks in memory, so it did not change.

## Dynamic Apps demo (2026-11-18)

[demo-result.txt](../demo/dynamic-apps/demo-result.txt) records one timed run on the VPS,
4 vCPU arm64, 8 GB, with the demo container limited to 2 GB and 2 CPUs. It does not record a commit.

| Operation or cost | Measurement |
|---|---|
| Deploy starter / changed version | 53.3 s / 52.0 s |
| Rollback / remix / first remix response | 96 / 82 / 318 ms |
| Server / container after run | 131 MiB RSS / 1.40 GB |

Deploy includes source storage, build and publish; nearly all of it is Dynamic Apps' build.
Rollback and remix do not build; the first remix response was fetched separately.
Server heap after the run was 34 MiB. Container memory includes build sandboxes and page cache.

## Where the memory is (2026-11-18)

Measured with `scripts/perf.sh memory` (grove started with `scripts/perf/memory.cjs` preloaded)
on a fresh `grove-mem`, at `a650156`, load about 2: each V8 heap of grove's process apart (RivetKit
runs a worker thread with a heap of its own, about 10 MiB, beside the main thread, where the
actors run), external and ArrayBuffer memory, the process's RSS and its anonymous part, and the
engine's process apart. Peaks are sampled every 25 ms in the process, every 50 ms from outside.
MiB; "heap" is used / total of the main thread's heap.

| when | grove RSS (anon) | heap | ArrayBuffers | other external | engine RSS |
|---|---|---|---|---|---|
| idle | 161 (98) | 20 / 40 | 0 | 4 | 60 |
| peak of express's push | 385 (319) | 91 / 107 | 75 | 4 | 304 |
| 5 s after it, after a forced GC | 372 (306) | 34 / 52 | 27 | 26 | 213 |
| peak of one clone | 379 (313) | 66 / 78 | 27 | 4 | 330 |
| peak of ten clones at once | 567 (501) | 145 / 166 | 173 | 4 | 248 |
| after them, after a forced GC | 458 | 36 / 72 | 0 | 143 | 240 |
| 45 s idle: the actor asleep | 171 (105) | 36 / 40 | 0 | 4 | 237 |
| peak of a clone after sleep | 300 (233) | 55 / 71 | 19 | 4 | 320 |

Where it goes:

- **grove's own live data is small.** V8's sampling heap profiler at a push's peak (heap 88 MiB
  used) found 10 MiB live; the push holds its pack (10 MiB) and its commits' and trees' bodies for
  the check (about 15 MiB) besides. At the peak of ten clones it found about 70 MiB live; a heap
  snapshot after them and a GC, 38 MiB, with no large buffer in it. The rest of the heap and of the
  ArrayBuffers at a peak is garbage V8 has not collected yet: a push makes about 160 MiB of inflated
  objects and 150 MiB of deflated ones, and V8 collects ArrayBuffers once some 64 MiB of them
  accumulate. Cutting copies did not lower the peaks (below, "tried, not kept").
- **The awake actor's native memory is RivetKit's.** After a push and a forced GC the process's
  anonymous memory is 306 MiB against 98 idle, while its heaps hold about 60 MiB: some 150 MiB
  more is native, and goes when the actor sleeps (105 MiB, 30 s after its last request). Part of it
  V8 counts as "other external": memory RivetKit's native module reports, not an ArrayBuffer, not
  in a heap snapshot, which survives a GC and grows with the requests under way (16 MiB after one
  clone, 143 after ten at once) until the actor sleeps. glibc's thresholds
  (`MALLOC_MMAP_THRESHOLD_`, `MALLOC_TRIM_THRESHOLD_`) changed nothing: the memory is held, not
  cached by the allocator.
- **The engine is a process of its own** (RivetKit's, started in the container; on the self-hosted
  setup, rivet-cp): 60 MiB idle, 300 to 480 MiB once a repository is written and read, and it stays
  there when the actor sleeps. The container's numbers in the table above include it.
- **Node and RivetKit idle are 161 MiB RSS** (64 of it mapped files: node and RivetKit's native
  module). So the goal of a process under 150 MiB at a push's peak is under grove's idle size, and
  ten clones under 400 MiB is not reachable while RivetKit holds what it holds per request; neither
  is a change in grove's code. What would move it: RivetKit giving back its per-request native
  memory when the request ends, and a knob for it; the actor sleeping sooner (RivetKit's 30 s) at
  the price of asleep clones (9.3 s against 3.3 s).

## What the memory and speed pass gained (2026-11-18)

Each fix on its own, A then B on the same isolated instance (`perf.sh`'s grove half, 3 runs
each) or with an in-memory store bench (express's pack into `node:sqlite`, A and B interleaved,
4 runs each, one CPU).

| fix | metric | before | after |
|---|---|---|---|
| a commit's ids copied out of its bytes, not sliced (`cd2dbbb`) | live heap of 10 planned clones (bench) | 62.1 MiB | 45.6 MiB |
| dot-name checks skip names with no `.` or `~` (`ccc6201`) | push; its check | 12.08 s; 4.06 s | 11.32 s; 3.47 s |
| ... and only names that start with `.`, `g`, `~`, a non-ASCII byte, or hold `\` (`82b91ac`) | push; its check | 12.49 s; 3.68 s | 10.40 s; 2.51 s |
| one query a table brings a batch's sizes and small bodies to send (`d29e5db`) | clone; its sending | 4.44 s; 2.51 s | 3.80 s; 1.93 s |
| delta bases 4,096 ids a query (`0755581`) | clone; its planning | 3.69 s; 1.84 s | 3.43 s; 1.51 s |

Tried, not kept:

- **Fewer copies of a clone's bytes** (entries gathered 1 MiB at a time, each side-band group
  written once): bench clone −3%; at ten clones the ArrayBuffer peak 177 → 162 MiB and RSS
  567 → 578 MiB, noise.
- **Deflating delta results on libuv's thread pool**: every result, push +19% and CPU +84%
  (bench, 3 CPUs: the per-call cost of 18,500 small calls); only those of 32 KiB or more, push
  −4.9% and CPU +8%.
- **Inflating each pack entry once**: not built. express's pack inflates to 16 MiB (10 whole,
  5.5 of deltas), under 1% of a push. The zlib cost is deflating the 148 MiB that deltas resolve
  to, which only a change to what an `objects` row holds would remove (keep a delta's result
  undeflated, resolve it on read): a storage change, left.
- **RivetKit's pager caches at 1 MiB a database and 32 MiB a process** (dev.sh's
  `GROVE_LOW_MEMORY=1`) as the default (`59b436e`, reverted in `a650156`): the process 5 s after
  a push 415 → 364 MiB, but a clone right after its push 3.41 → 7.49 s, and the first clones after
  another repository's push 3.2 → 10.2 and 7.4 s. Its staging-cache TTL of 1 s changes nothing
  measured; `RIVETKIT_SQLITE_OPT_IDLE_RELEASE_MS=2000` no clear change.
- **Node's `--max-semi-space-size=2`**: the push's heap total 112 → 95 MiB, RSS within noise.

## The walk's set of ids against a JavaScript Set (2026-11-20)

`scripts/bench-idmap.sh` on an Apple M4 Pro, Node v24.22.0, a release build: a million SHA-1
ids built in batches of the size given, then three million lookups, every other one a hit.
Rust is `walk::IdMap` (sorted runs with a fan-out table each, `crates/format/src/walk/idmap.rs`),
its bytes as it counts them against its limit; Node is a `Set` of fresh 40-character hex
strings, its heap's growth after a forced GC (the Set and the strings it keeps). Each side's
build times the inserts alone: Rust's ids are made as 20 bytes and Node's strings from them
before the clock starts, so Node's build does not include the hex conversion a parse would
do. Each row makes its strings afresh, the lookups' too, so no string comes to a row with the
hash V8 computed and kept for it in an earlier one. Medians of three runs; no number moved by
more than 9% between them.

| batch | Rust build | Node build | Rust 3M lookups | Node 3M lookups | Rust bytes an id | Node bytes an id |
|---|---|---|---|---|---|---|
| 1 | 488 ms | 232 ms | 382 ms (127 ns each) | 1,125 ms (375 ns) | 24.3 | 77.1 |
| 400 | 244 ms | 225 ms | 287 ms (96 ns) | 979 ms (326 ns) | 24.3 | 77.0 |
| 100,000 | 150 ms | 224 ms | 205 ms (68 ns) | 1,083 ms (361 ns) | 28.7 (one batch's scratch kept) | 77.0 |
| 400, ids ground to share their first 32 bits | 503 ms | | 1,297 ms (432 ns) | | 24.3 | |

The first version of this benchmark built the lookups' strings once for all rows and timed
Node's hex conversion inside its build: it put Node's build at 396 to 408 ms, and its lookups
after the first row at 445 and 625 ms, from strings whose hashes V8 had kept from the first
row. Measured fairly, Node builds a Set faster than Rust builds its runs at batches of 1 and
400 (2.1 and 1.1 times), and Rust looks up 2.9 to 5.3 times faster.

The last row is the worst a pusher can make it: every id in one place of every fan-out table,
so each lookup is a binary search of each run. A `Set` has no such bound. Without the fan-out
tables, the first version measured 7.3 s, 3.6 s and 1.7 s for the 3M lookups: 6.5, 3.7 and 1.6
times Node's as measured here, so past the gate of 5 times the walk's design set at a batch of
1. With them, the ground ids cost 1.3 times Node's lookups at a batch of 400.

## A fetch's want/have walk, the former TypeScript's and the Rust's (2026-11-20, historical)

Measured when both format layers existed. `reached` (`packages/store/src/format/reached.ts`) for an
id no ref reaches, so that the walk reads the whole history: a store of 51,000 commits (50,000 on
main made by `git fast-import`, a side commit merged every 50th), pushed through
`Repository.receive` into the tests' in-memory SQLite and saved, then read into a fresh process for
each run. `scripts/bench-walk.sh` ran it (`packages/store/scripts/walk-bench.ts`), three runs each.
Each run walked once to warm the pages and the code, then timed a second walk on a meter with no
bound, then walked a third time to measure what is held at its last statement. A release build of
the addon on an Apple M4 Pro, Node v24.22.0.

| | time | peak RSS of the process | held at the last statement | the Rust walk's own bytes |
|---|---|---|---|---|
| TypeScript | 1,455 to 1,459 ms | 248.3 to 249.2 MiB | 4.1 MiB | (none) |
| Rust | 1,494 to 1,514 ms | 215.5 to 216.5 MiB | 0.2 MiB | 1.37 MiB |

What each number is:

- **time**: the second walk's wall time.
- **peak RSS of the process**: `/usr/bin/time -l`'s maximum resident set size, for the whole
  process. That includes the store read into memory (a database file of 29 MiB) and all three
  walks, so it does not isolate the walk. In these runs the Rust's process peaked about 32 MiB
  lower.
- **held at the last statement**: the heap in use plus the external memory, after a forced
  collection and the finalizers it queues (`--expose-gc`), as the walk's last statement starts,
  above the same before the walk. For the TypeScript this is the walk's `Set` of 51,000 hex ids
  and its levels.
- **the Rust walk's own bytes**: Node 24's `process.memoryUsage()` does not count what the addon
  tells V8 of (`napi_adjust_external_memory`): a walk of 1,000,000 refs raised RSS by 63 MiB and
  `external` by 0.2 MiB. So the walk's own bytes are measured apart, as counted against its limit:
  the least `maxBytes` the walk of this store finishes within, found by halving to 1 KiB, in a
  process of its own. What the Rust holds when the walk ends is about 1.6 MiB (0.2 MiB of heap
  and 1.37 MiB of its own), against 4.1 MiB for the TypeScript.

The time is the database's: both make the same 100,001 statements (the refs, then a lookup and a
read of bodies a level; the history is nearly a line) and inflate each body with Node's zlib. The
Rust's driver adds 3 percent, its crossings and the packing of its answers. These are timings of a
release build: a debug build of the addon makes the Rust's walk about 69% slower (2,516 to
2,568 ms on this store). `scripts/dev.sh` deploys a release build.

An earlier version of this section gave the heap and external memory at their peak, sampled every
millisecond: 27.6 to 28.1 MiB for the TypeScript and 7.3 to 7.7 MiB for the Rust. Those could not
be reproduced. The 1 ms timer never fires during a walk on an in-memory database, since nothing
yields to timers. Sampling at each statement gives about 200 MiB for both, mostly garbage. The
Rust's figure could not include its walk's own bytes, as it claimed. And 51,000 hex ids are about
5 MiB, so a saving of 20 MiB was not plausible. The table above replaces them.

## A fetch's selection and plan, the former TypeScript's and the Rust's (2026-11-20, historical)

Measured when both format layers existed. `selected` (`packages/store/src/format/selected.ts`, then
wired through the format switch): the choice of what a fetch sends and the plan of its pack, every
entry handed out, but no pack written. On the store of 51,000 commits `scripts/bench-walk.sh` makes
(each commit with a tree and a blob of its own), a clone of main (152,000 objects) and a fetch by a
client 100 commits behind on main's first parents (304 objects), thin. `scripts/bench-select.sh`
ran it (`packages/store/scripts/select-bench.ts`), three runs each in a fresh process; each run
chose once to warm, once timed, and once to measure what is held once the plan is made, as the pack
would begin to stream. A release build on an Apple M4 Pro, Node v24.22.0.

| | time | peak RSS of the process | held once the plan is made | the Rust's own bytes at their largest |
|---|---|---|---|---|
| clone, TypeScript | 1,148 to 1,199 ms | 402.2 to 409.4 MiB | 10.9 MiB | (none) |
| clone, Rust | 1,035 to 1,085 ms | 398.4 to 403.3 MiB | 0.5 to 0.7 MiB | 13.25 MiB |
| fetch, TypeScript | 7 ms | 141.8 to 142.6 MiB | -0.3 to 0.1 MiB | (none) |
| fetch, Rust | 7 ms | 142.2 to 143.1 MiB | -0.3 to 0.1 MiB | 0.04 MiB |

The numbers are what the walk's table's are: peak RSS is the whole process's, the store read into
memory included; held is the heap and external memory after a forced collection, above the same
before, which does not count what the addon tells V8 of; and the Rust's own bytes are found apart,
the least `maxBytes` the choice finishes within, by halving to 4 KiB. So for a clone the Rust
holds about 14 MiB (0.5 to 0.7 MiB of heap and 13.25 MiB of its own: the selection's map of ids
and flags, then the plan's 28 bytes an object), against 10.9 MiB of heap for the TypeScript's
lists, sets and maps of hex ids: the Rust holds more, not less, once its own bytes are counted. A
clone's time is mostly the database's (the same statements in both, and Node's zlib); the Rust's
is 6 to 10 percent less. The incremental fetch is too small to tell the two apart.

## gc's marking, the former TypeScript's and the Rust's (2026-11-20, historical)

Measured when both format layers existed. gc (`packages/store/src/gc.ts`) with each marking
(`packages/store/src/format/marked.ts`) over a store of 200,225 objects: 50,000 commits on main
made by `git fast-import` after a first of 200 files in 20 directories, each changing one file (a
commit, its tree, a directory's tree and a file each), and a branch of one commit, deleted. Pushed
through `Repository.receive` into the tests' in-memory SQLite and saved, then read into a fresh
process for each run. `scripts/bench-gc.sh` ran it (`packages/store/scripts/gc-bench.ts`), three
runs each. Each run timed one gc on a fresh copy of the store, then ran a second on another copy to
measure what the marking held as gc paged the objects (its walk done, its live set held). A release
build of the addon on an Apple M4 Pro, Node v24.22.0.

| | time of a gc | kept, deleted | held as gc pages the objects | the Rust walk's own bytes |
|---|---|---|---|---|
| TypeScript | 3,433 to 3,455 ms | 200,222, 3 | 15.7 MiB | (none) |
| Rust | 2,926 to 2,939 ms | 200,222, 3 | 0.0 MiB | 5.89 MiB |

- **time of a gc**: the whole gc, its walk, its pages of the three tables and its few deletes;
  the walk is most of it. Both read the same rows with the same queries (`lookUp`, then the bodies a
  run at a time) and inflate each body with Node's zlib; the Rust's took 15 percent less, where the two differ only
  in who parses the trees, commits and tags and keeps the set (not profiled further).
- **held as gc pages the objects**: the heap in use plus the external memory, after a forced
  collection and the finalizers it queues (`--expose-gc`), as gc's first page of the objects is
  read, above the same before gc. For the TypeScript this is its `Set` of 200,222 hex ids, about 82
  bytes an id; for the Rust nothing of the heap.
- **the Rust walk's own bytes**: what the walk holds counted against its limit, as for the fetch's
  walk above: the least `maxBytes` its gc finishes within, found by halving to 1 KiB, in a process
  of its own. About 31 bytes an id (its sorted runs, 24 bytes an id, and its levels and scratch
  space): against 15.7 MiB, 5.89 MiB.

## A push's check, the former TypeScript's and the Rust's (2026-11-20, historical)

Measured when both format layers existed. A push's check before its ref moves
(`packages/store/src/format/checked.ts`), through each implementation, on a first push of 48,222
objects: 12,000 commits on main made by `git fast-import` after a first of 200 files in 20
directories, each changing one file (a commit, its tree, a directory's tree and a file each): the
history `scripts/bench-gc.sh` makes, cut to what one push may bring (50,000 objects; express's
history was not at hand offline). Pushed as one pack through `Repository.receive` with no ref to
move, so that every object is stored in quarantine, and saved; each run read it into a fresh
process, held every object as the push's own (`PushedObjects`, as a push holds what it read), and
moved main to the tip through `moveRefs` with one check or the other. `scripts/bench-check.sh` ran
it (`packages/store/scripts/check-bench.ts`), three runs each. An Apple M4 Pro, Node v24.22.0.

| | time of the check | held once settled | the Rust check's own bytes |
|---|---|---|---|
| TypeScript | 827 to 840 ms | 28.1 MiB | (none) |
| Rust | 263 to 274 ms | 3.5 to 3.7 MiB | 6.29 MiB |

- **time of the check**: `moveRefs` in its transaction: the walk in memory, each body's fsck, the
  special files' verdicts, and publishing 48,222 ids. At the time of the comparison the driver
  called the addon once to ask for each id and again to answer it.
- **held once settled**: the heap in use plus the external memory, after a forced collection,
  when the move's check has settled and before the call closes it, above the same before: for the
  TypeScript its `Graph` (about 610 bytes an object, its names in arrays of numbers), for the Rust
  the driver's buffers (its answers' run).
- **the Rust check's own bytes**: the least `maxBytes` its check settles within, found by halving to
  1 KiB, in a process of its own: about 137 bytes an object here, with what each names (its node,
  its place in the map of ids, four bytes a name). Node's `memoryUsage()` does not count it.

The driver now asks for up to 400 ids per call. On the same 48,222-object workload,
`scripts/bench-check.sh` on Node v23.10.0 measured 191–218 ms with single-id calls and
156–169 ms with batching. Both held 3.7 MiB after settling. The minimum Rust check budget fell
from 6.42 MiB to 6.03 MiB.

## The two format layers in turn on the server (2026-11-20, `bd34fb1`, historical)

Measured when both format layers existed. `scripts/perf.sh` on the server's separate instance (its
own engine, 1,500 MiB), once with the former TypeScript format layer and once with Rust per round
for five rounds, alternating order across rounds so that neither side's runs sat together in time.
Each run pushed express (`BIG_RUNS=1`), with `RUNS=1 SLEEP_RUNS=1 CONC_RUNS=1`. The median of the
five, and the least and the most.

| | TypeScript | Rust | |
|---|---|---|---|
| push, whole repository | 9,638 ms (9,487 to 9,792) | 8,013 ms (7,766 to 8,539) | 17% less; every Rust run under every TypeScript run |
| push, whole repository, server cpu | 14,886 ms (14,728 to 15,599) | 12,154 ms (11,945 to 12,427) | 18% less; no overlap |
| push: storing objects (log) | 7,324 ms (7,257 to 7,412) | 6,319 ms (6,158 to 6,736) | 14% less; no overlap |
| memory after a push: process | 387 MiB (373 to 394) | 330 MiB (323 to 333) | 57 MiB less; no overlap |
| clone, awake | 3,448 ms (3,251 to 3,507) | 3,371 ms (3,296 to 3,415) | the same: the ranges overlap |
| clone, awake, server cpu | 4,135 ms (3,989 to 4,313) | 3,880 ms (3,663 to 4,062) | 6% less; the ranges overlap |
| clone: planning the pack (log) | 1,552 ms (1,485 to 1,591) | 1,529 ms (1,493 to 1,540) | the same |
| push, one small commit | 146 ms (141 to 166) | 142 ms (135 to 145) | the same |
| fetch, one new commit | 168 ms (157 to 181) | 165 ms (159 to 180) | the same |
| 10 clones at once: total | 24,962 ms (23,179 to 25,324) | 23,980 ms (23,218 to 24,489) | 4% less; the ranges overlap |
| 10 clones at once: peak memory | 770 MiB (730 to 785) | 769 MiB (739 to 786) | the same |
| clone, asleep | 11,967 ms (9,848 to 13,621) | 12,450 ms (10,707 to 14,503) | the same: both rose round by round |

Plain git pushed the same repository in 1,049 ms (997 to 1,080) beside the TypeScript's runs.

What it says: through the Rust a large push is about a sixth faster and takes about a sixth less
of the server's CPU, in every round, whichever mode ran first; everything else is the same within
the runs' spread. The push's gain is the pack's reading and the object checks (steps 1 and 2);
the requests' parsing (step 3) and a fetch's want/have walk (step 6) are too small a part of any
of these operations to show. The clone from sleep rose in both modes as the rounds went on (the
disk filled from 5.9 to 4.2 GB free), so its rounds are not comparable with each other, only the
two modes within a round, which do not differ in one direction. The runs are in
`/root/grove-alt/<mode>-<round>/runs.tsv` on the server.

## Process admission under 15 concurrent max-size pushes (2026-11-21)

`npx tsx packages/git/scripts/admission-memory.ts` on macOS (`darwin` `arm64`), Node `v26.13.1`,
streaming 15 concurrent 63.01 MiB pushes (about 341 MiB push worst case under Cloudflare's 64 MiB limit)
into 15 separate file-backed `node:sqlite` repositories in a fresh child process per mode.
`process.resourceUsage().maxRSS` is reported by Node in **KiB** on macOS and Linux (divided by
1,024 for MiB; verified against `process.memoryUsage().rss` at 49,312 KiB = 48 MiB).

| mode (budget) | admitted pushes at once | baseline maxRSS | peak maxRSS | ok / busy | elapsed |
|---|---|---|---|---|---|
| `none` (unbounded) | 15 | 98 MiB | 1,679 MiB | 15 / 0 | 5,278 ms |
| `3072` (default 3 GiB) | 9 | 97 MiB | 1,237 MiB | 15 / 0 | 4,931 ms |
| `1056` | 3 | 97 MiB | 751 MiB | 15 / 0 | 4,197 ms |

Before the pack reader stopped keeping its own copy of the pack and `BASE_BYTES` went from 256 to
128 MiB, a push reserved 528 MiB and the same run peaked at 2,199 MiB with no budget, 1,307 MiB at
`3072` (5 at once) and 824 MiB at `1056` (2 at once).

## Earlier runs

The runs that decided the fixes, kept with their numbers.

### Before the memory and speed pass (2026-11-18, `15223ed`)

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
  chunked; a CGI needs its length), allows up to 1 GiB (`server.max-request-size = 1048576`, in
  KiB), and streams responses.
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
GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 scripts/dev.sh sh 'PERF_REPO=/root/grove-work/express scripts/perf.sh'
# the phase breakdown: restart grove with the profiler preloaded, then
GROVE_ENV="-e NODE_OPTIONS=--require=/w/scripts/perf/profiler.cjs" GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 GROVE_MEMORY=1500m GROVE_TEST_HOOKS=0 scripts/dev.sh
GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 scripts/dev.sh sh 'PERF_REPO=/root/grove-work/express scripts/perf.sh profile'
GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 scripts/dev.sh sh 'scripts/perf.sh clean'
# where the memory is: restart grove with memory.cjs preloaded, then
GROVE_ENV="-e NODE_OPTIONS=--require=/w/scripts/perf/memory.cjs" GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 GROVE_MEMORY=1500m GROVE_TEST_HOOKS=0 scripts/dev.sh
GROVE_CONTAINER=grove-perf GROVE_DIR=/root/grove-perf GROVE_PORT=8793 scripts/dev.sh sh 'PERF_REPO=/root/grove-work/express MEM_PUSHES=1 scripts/perf.sh memory'
```

`perf.sh` writes `runs.tsv` (every run), `table.md` (medians and factors), `notes.txt` and
`load.txt` to `PERF_OUT` (default `/tmp/grove-perf-<time>`); `profile` writes per operation a
`.cpuprofile`, its summary (`scripts/perf/cpuprofile.mjs`), CPU per thread and `perf` reports;
`memory` writes `memory.txt`.
Run counts: `RUNS`, `BIG_RUNS`, `SLEEP_RUNS`, `CONC_RUNS`; it refuses the main instance (`grove`)
unless `PERF_ON_MAIN=1`.
