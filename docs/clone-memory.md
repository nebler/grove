# Memory during ten concurrent clones

With two arenas and faster page release, the Grove server
container used less memory at the clone peak in **all 12 rounds on
each host**. The median paired saving was **119.2 MiB** on Docker
Desktop with eight server CPUs and **25.3 MiB** on Linux with two.
Most of the difference was present before the timed clones. On Linux
the median paired increase above the lower baseline was 17.4 MiB
larger.

The batch time intervals include both faster and slower runs. On the
desktop, one two-arena batch took almost four seconds longer than its
control. Twelve starts cannot establish tail latency. Keep the automatic
setting on small Linux hosts and the `GROVE_LOW_MEMORY=engine` opt-in
above four CPUs. This is a memory tradeoff for a warm express repository.
It says little about a cold workerd clone or the cost of a single clone.

## Reading the results

On each host we started a fresh server for each setting in each of
twelve rounds. Each server took an express push, served one warm-up
clone, then served ten concurrent clones three seconds after the warm-up
checks finished. All 792 clones matched the pushed tip and passed
`git fsck --full --strict` outside the timers. Each server had a 3 GiB
memory limit and a 32 MiB block cache.

The first numeric column gives the median with jemalloc defaults.
Each other column gives the **median paired change** for that arena count.
We subtracted the default in the same round before taking the median.
Negative values mean fewer MiB or milliseconds. All three tuned settings
use 500 ms dirty decay and zero muzzy decay.

Brackets show the third and tenth smallest of twelve differences. This
is a sign-test interval for the median with 96.1% nominal coverage if
the rounds are independent and the differences continuous. Shared host
load can affect adjacent rounds. We made several comparisons, so the
coverage applies to a single interval. Each batch contributes one
observation. Its slowest client is also its nearest-rank p95.

Memory is server cgroup anonymous memory. Peak above start subtracts
each server's pre-clone sample from its sampled peak. Sampling can miss
brief spikes. Server CPU includes the counter reads. On the desktop it also covers
the interval used to start the client process in its separate container. Neither experiment
recorded allocator lock waits.

## Eight server CPUs on Docker Desktop

| Measure | Default median | two | four | eight |
| --- | ---: | ---: | ---: | ---: |
| Before, MiB | 359.2 | -112.8 [-148.4, -105.7] | -117.3 [-144.1, -101.2] | -104.5 [-138.8, -84.1] |
| Peak, MiB | 399.1 | -119.2 [-128.6, -102.8] | -110.0 [-121.2, -97.7] | -85.7 [-102.5, -75.3] |
| Peak above start, MiB | 41.5 | +13.1 [-15.2, +36.4] | +10.1 [+1.7, +32.6] | +12.5 [-0.5, +39.7] |
| After, MiB | 336.2 | -99.2 [-143.2, -81.7] | -91.5 [-129.5, -69.3] | -84.0 [-122.0, -67.9] |
| Batch, ms | 1696.5 | -93.0 [-613.0, +140.0] | +42.5 [-697.0, +379.0] | -128.0 [-1021.0, +183.0] |
| Server CPU, ms | 1733.5 | -139.5 [-250.0, +40.0] | +24.0 [-467.0, +426.0] | -146.5 [-703.0, +279.0] |
| Median client, ms | 1600.0 | -44.5 [-618.5, +121.0] | +48.5 [-924.0, +372.0] | -107.0 [-1074.5, +217.0] |
| Slowest client, ms | 1680.5 | -93.0 [-607.0, +144.0] | +33.0 [-686.0, +374.0] | -128.5 [-1024.0, +179.0] |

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

## Two server CPUs on Linux

| Measure | Default median | two |
| --- | ---: | ---: |
| Before, MiB | 267.7 | -45.7 [-53.6, -34.2] |
| Peak, MiB | 305.9 | -25.3 [-33.6, -21.2] |
| Peak above start, MiB | 34.5 | +17.4 [+8.3, +27.6] |
| After, MiB | 228.1 | -25.8 [-38.7, +2.4] |
| Batch, ms | 5372.5 | +29.0 [-103.0, +57.0] |
| Server CPU, ms | 2287.5 | +22.5 [-162.0, +84.0] |
| Median client, ms | 5278.2 | +17.8 [-67.5, +57.5] |
| Slowest client, ms | 5369.0 | +23.0 [-107.0, +56.0] |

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

## Check the figures

Run `python3 scripts/perf/clone-pairs.py` with Python 3.10 or later.
It checks the SHA-256 digests of the [rows and runners](clone-memory-2026-12-12.json),
checks each round for missing settings or clients and prints both tables.

### Repeat a run

Use the [container build and express fixture](perf.md#reproduce-the-comparison),
substituting `12dee74` on Docker Desktop or `fd50ad3` on Linux in the
`git archive` command. The data include scripts and exact
image IDs. Review the selected script before running it. Run from the
Grove root. Export `W` as an absolute scratch directory and `HOST` as
`desktop` or `linux`.

```sh
python3 - <<'PYTHON'
import json, os
from pathlib import Path
w = Path(os.environ["W"])
group = json.loads(Path("docs/clone-memory-2026-12-12.json").read_bytes())[os.environ["HOST"]]
(w / "clone-run.py").write_text(group["script"])
(w / "modes").write_text(" ".join(row["mode"] for row in group["rows"]))
PYTHON
```

On Docker Desktop use [this setup](perf.md#repeat-on-docker-desktop)
with express and twelve CPUs. Use a client image with Node 24, Git and
`sleep`. A rebuild may pick up a newer Git.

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
taskset -c 2,3 python3 "$W/clone-run.py" "$BASELINE" "$EXPRESS_REPO" $(cat "$W/modes")
```
