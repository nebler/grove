# Memory during ten concurrent clones

**Use two arenas by default on Linux with up to four CPUs. Keep the
setting optional on larger hosts.** For ten concurrent express clones, the embedded engine's
two-arena setting lowered the sampled server peak in all twelve pairs
on each host. Most of the difference was present before cloning.

- **Eight server CPUs on Docker Desktop.** `GROVE_LOW_MEMORY=engine`
  saved 120.9 MiB at the paired median. The server used 125.5 ms more
  CPU per batch and nine batches took longer. The largest slowdown
  within a round was 1,288 ms. The longest batch took 2,977 ms with
  the opt-in and 2,208 ms with defaults.
- **Four shared CPUs on Linux.** The automatic setting saved 38.4 MiB at
  the paired median. Memory rose 16.9 MiB more above the lower starting
  point. Four batches took longer.

The batch time intervals include both faster and slower runs. Twelve
starts per setting give little information about rare stalls. These
figures describe warm express clones on two hosts. We did not benchmark
clones on five CPUs or determine an optimal cutoff.

## Reading the results

Each experiment used twelve rounds per host. We started a fresh server
for each setting in each round. Each server took an express push, served
one warm-up clone, then served ten concurrent clones three seconds after
the warm-up checks finished. Across both experiments, all 1,320 clones
matched the pushed tip and passed `git fsck --full --strict` outside
the timers. Each server had a 3 GiB memory limit and a 32 MiB block cache.

In each table of medians, the first numeric column gives the median with jemalloc defaults.
Each other column gives the **median paired change** for that arena count.
We subtracted the default in the same round before taking the median.
Negative values mean fewer MiB or milliseconds. All tuned settings use 500 ms dirty decay and zero muzzy decay.

Brackets show the third and tenth smallest of twelve differences. This
is a sign-test interval for the median with 96.1% nominal coverage if
the rounds are independent and the differences continuous. Shared host
load can affect adjacent rounds. We made several comparisons, so the
coverage applies to a single interval. Each batch contributes one
observation. Its slowest client is also its nearest-rank p95.

The timing table shows the longest batch for each setting. Those
batches can fall in different rounds. The largest paired change compares
each batch with the default in the same round and takes the largest
of those twelve differences.

Memory is server cgroup anonymous memory. Peak above start subtracts
each server's pre-clone sample from its sampled peak. Sampling can miss
brief spikes. Server CPU includes counter reads. On the desktop the client
container was already running when we started counting. The interval
includes starting the client process, but its CPU is charged to a
separate cgroup. The VM's CPU sets are disjoint logical CPUs. They
share a physical host. Neither experiment recorded allocator lock waits.

## Grove startup policy at fd50ad3

We reversed the order each round. Both servers used the same release
addon. The [startup settings](development.md#memory-settings) reached
the running engine in every trial. We read `_RJEM_MALLOC_CONF` from
the engine process after each push on Linux and on both sides of each
timed batch on Docker Desktop.

### Eight server CPUs with the opt-in

On Docker Desktop we compared leaving the allocator unset to setting
`GROVE_LOW_MEMORY=engine`. We used the same CPU sets, Git versions and
sampling method as in the [arena comparison](#eight-server-cpus-on-docker-desktop).
The runner added a sampling hook after registry startup. The longest
gap was 121 ms.

| Measure | Default median | Two arenas |
| --- | ---: | ---: |
| Before, MiB | 362.5 | -124.4 [-148.7, -109.3] |
| Peak, MiB | 397.2 | -120.9 [-133.3, -102.9] |
| Peak above start, MiB | 40.6 | -0.5 [-10.7, +17.9] |
| After, MiB | 350.9 | -121.3 [-136.8, -98.4] |
| Batch, ms | 1490.0 | +61.5 [-41.0, +160.0] |
| Server CPU, ms | 1398.0 | +125.5 [+52.0, +251.0] |
| Median client, ms | 1363.8 | +84.0 [-65.5, +240.5] |
| Slowest client, ms | 1479.0 | +58.0 [-56.0, +150.0] |

| Setting | Longest batch, ms | Slower rounds | Largest paired change, ms |
| --- | ---: | ---: | ---: |
| Default | 2208 | — | — |
| Two arenas | 2977 | 9 of 12 | +1288 |

### Four CPUs with the automatic setting

On the Linux host the server, Git and the external sampler shared all
four CPUs. We left the environment alone to test automatic selection
at the cutoff. The control explicitly set `_RJEM_MALLOC_CONF` to an
empty string. Node and Git matched the [two-CPU run](#two-server-cpus-on-linux).
The longest sampling gap was 47 ms.

| Measure | Default median | Two arenas |
| --- | ---: | ---: |
| Before, MiB | 273.8 | -53.5 [-64.2, -44.8] |
| Peak, MiB | 309.7 | -38.4 [-49.4, -29.7] |
| Peak above start, MiB | 35.2 | +16.9 [+0.6, +23.5] |
| After, MiB | 243.3 | -22.3 [-45.4, +12.7] |
| Batch, ms | 3437.5 | -28.0 [-81.0, +8.0] |
| Server CPU, ms | 2445.0 | -21.5 [-203.0, -1.0] |
| Median client, ms | 3364.0 | -38.8 [-120.0, +32.0] |
| Slowest client, ms | 3433.0 | -29.0 [-79.0, +9.0] |

| Setting | Longest batch, ms | Slower rounds | Largest paired change, ms |
| --- | ---: | ---: | ---: |
| Default | 3676 | — | — |
| Two arenas | 3588 | 4 of 12 | +34 |

## Direct allocator comparison

We also tested the settings independently of the large-host opt-in.
On Docker Desktop, all three arena counts lowered the peak in every
round. The largest slowdown came with eight arenas. On Linux, two
arenas lowered the peak in every round but the batch ran slower nine
times. The paired median increase above the lower starting memory was
17.4 MiB larger there. These measurements include an older Grove build
on the desktop. Compare settings within one experiment on one host.

### Eight server CPUs on Docker Desktop

| Measure | Default median | Two arenas | Four arenas | Eight arenas |
| --- | ---: | ---: | ---: | ---: |
| Before, MiB | 359.2 | -112.8 [-148.4, -105.7] | -117.3 [-144.1, -101.2] | -104.5 [-138.8, -84.1] |
| Peak, MiB | 399.1 | -119.2 [-128.6, -102.8] | -110.0 [-121.2, -97.7] | -85.7 [-102.5, -75.3] |
| Peak above start, MiB | 41.5 | +13.1 [-15.2, +36.4] | +10.1 [+1.7, +32.6] | +12.5 [-0.5, +39.7] |
| After, MiB | 336.2 | -99.2 [-143.2, -81.7] | -91.5 [-129.5, -69.3] | -84.0 [-122.0, -67.9] |
| Batch, ms | 1696.5 | -93.0 [-613.0, +140.0] | +42.5 [-697.0, +379.0] | -128.0 [-1021.0, +183.0] |
| Server CPU, ms | 1733.5 | -139.5 [-250.0, +40.0] | +24.0 [-467.0, +426.0] | -146.5 [-703.0, +279.0] |
| Median client, ms | 1600.0 | -44.5 [-618.5, +121.0] | +48.5 [-924.0, +372.0] | -107.0 [-1074.5, +217.0] |
| Slowest client, ms | 1680.5 | -93.0 [-607.0, +144.0] | +33.0 [-686.0, +374.0] | -128.5 [-1024.0, +179.0] |

| Setting | Longest batch, ms | Slower rounds | Largest paired change, ms |
| --- | ---: | ---: | ---: |
| Default | 4264 | — | — |
| Two arenas | 5575 | 5 of 12 | +3989 |
| Four arenas | 2424 | 7 of 12 | +541 |
| Eight arenas | 6907 | 5 of 12 | +5321 |

The server used Linux CPUs 0–7 in a twelve-CPU arm64 VM on an M4 Pro.
A separate client container used CPUs 8–11 and shared the server's
network namespace. The Mac pushed with Git 2.50.1. Git 2.39.5 cloned
inside the VM. We used Node 22.24.0 and set the allocator directly
on Grove `12dee74` for comparison with the
[earlier eight-CPU run](perf.md#embedded-engine-memory-on-eight-cpus-2026-12-12).
We sampled on Node's event loop every 25 ms between probes. The longest
observed gap was 98 ms. Each setting ran three times in each position.
Each ordered pair of settings appeared next to each other three times
within rounds.

### Two server CPUs on Linux

| Measure | Default median | Two arenas |
| --- | ---: | ---: |
| Before, MiB | 267.7 | -45.7 [-53.6, -34.2] |
| Peak, MiB | 305.9 | -25.3 [-33.6, -21.2] |
| Peak above start, MiB | 34.5 | +17.4 [+8.3, +27.6] |
| After, MiB | 228.1 | -25.8 [-38.7, +2.4] |
| Batch, ms | 5372.5 | +29.0 [-103.0, +57.0] |
| Server CPU, ms | 2287.5 | +22.5 [-162.0, +84.0] |
| Median client, ms | 5278.2 | +17.8 [-67.5, +57.5] |
| Slowest client, ms | 5369.0 | +23.0 [-107.0, +56.0] |

| Setting | Longest batch, ms | Slower rounds | Largest paired change, ms |
| --- | ---: | ---: | ---: |
| Default | 5488 | — | — |
| Two arenas | 5474 | 9 of 12 | +103 |

A four-CPU arm64 Linux VM ran Grove `fd50ad3` on CPUs 0–1 with Node
22.23.5. Git 2.53.0 and the external sampler shared CPUs 2–3. The
sampler aimed for 25 ms between reads. The longest gap was 61 ms.
We reversed the order each round. The default arm set
`_RJEM_MALLOC_CONF` to an empty string. The other set
`GROVE_LOW_MEMORY=engine`. We checked the value inherited by the
running engine after every push. Grove already uses two arenas on a
two-CPU server, so this measures the small-host policy. The hosts
differ in CPU count, clients, sampling and Grove revision. Compare
settings within a host.

## Verify the startup option

Seven separate functional checks ran `fd50ad3` on eight Linux CPUs
under Docker Desktop without instrumentation in Grove. After each push
we read the allocator setting from the child engine. Each case then
cloned the repository, matched the pushed tip and passed strict fsck.
These checks run Node directly. The shell launcher's SQLite overrides
are covered by the [launcher tests](../packages/rivet/test/bench-scripts.test.ts).

| `GROVE_LOW_MEMORY` | Other server setting | Engine inherited |
| --- | --- | --- |
| Unset | None | Unset |
| `engine` | None | `dirty_decay_ms:500,muzzy_decay_ms:0,narenas:2` |
| `engine` | `_RJEM_MALLOC_CONF=` | Empty string |
| `engine` | `_RJEM_MALLOC_CONF=narenas:4` | `narenas:4` |
| `engine` | `GROVE_ENGINE_DEFAULTS=1` | Unset |
| `1` | None | Unset |
| `pager` | None | Unset |

## Check the figures

Run `python3 scripts/perf/clone-pairs.py` with Python 3.10 or later.
It checks SHA-256 digests of the rows and runners for the
[startup policy](engine-choice-2026-12-12.json),
[direct comparison](clone-memory-2026-12-12.json) and
[seven startup checks](engine-startup-2026-12-12.json). It verifies
the startup readings and rejects incomplete rounds. For two settings
it checks that each round reverses the order. For four it checks that
each position and each ordered pair of neighbors occur equally often.
It prints paired differences and worst batch times for all four runs.
Run `python3 -B -m unittest discover -s scripts/perf` to test the order checks.

The desktop probes store anonymous
memory and peak in nested samples. The external Linux sampler
writes the same measures at the top level.

### Repeat a run

Use the [container build and express fixture](perf.md#reproduce-the-comparison).
Replace the revision in the `git archive` command with `fd50ad3` for
all runs except the direct desktop comparison, which uses `12dee74`.
The data include scripts and exact image IDs. Review the selected
script before running it. From the Grove root export `W` as an absolute
scratch directory and `HOST` as `desktop` or `linux`. Set `RUN` to
`engine-choice` for the startup policy, `clone-memory` for the direct
comparison or `engine-startup` for the functional checks.

```sh
python3 - <<'PYTHON'
import json, os
from pathlib import Path
w = Path(os.environ["W"])
data = json.loads(Path("docs", os.environ["RUN"] + "-2026-12-12.json").read_bytes())
group = data if os.environ["RUN"] == "engine-startup" else data[os.environ["HOST"]]
(w / "clone-run.py").write_text(group["script"])
if "modes" in group:
    (w / "modes").write_text(" ".join(row["mode"] for row in group["rows"]))
PYTHON
```

On Docker Desktop use [this setup](perf.md#repeat-on-docker-desktop)
with express and twelve CPUs. Put the built checkout at `$W/choice`
for both startup runs or `$W/mac` for the direct comparison.
For the seven functional checks run only
`python3 "$W/clone-run.py" "$W/choice" "$W/express.git"`.
For either timed desktop run use a client image with Node 24, Git
and `sleep`. A rebuild may pick up a newer Git.

```sh
export CLIENT_IMAGE=grove-clone-client
docker build -t "$CLIENT_IMAGE" - <<'DOCKER'
FROM node:24.22.3-bookworm-slim
RUN apt-get update -qq && apt-get install -y --no-install-recommends git ca-certificates
DOCKER
python3 "$W/clone-run.py" 8 $(cat "$W/modes")
```

On Linux use Podman, cgroup v2 with CPU sets enabled and loopback port
39781 free. Set `BASELINE` to the built checkout and `EXPRESS_REPO` to
the express repository.

```sh
if [ "$RUN" = clone-memory ]; then
    taskset -c 2,3 python3 "$W/clone-run.py" "$BASELINE" "$EXPRESS_REPO" $(cat "$W/modes")
else
    python3 "$W/clone-run.py" "$BASELINE" "$EXPRESS_REPO" $(cat "$W/modes")
fi
```
