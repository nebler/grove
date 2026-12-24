# Repros for docs/rivet-notes.md

The [response pump test](#test-the-rivetkit-adapter) runs from the grove root with pnpm and Git.
It needs no engine. For the other findings in [rivet-notes.md](../docs/rivet-notes.md), each script defines the smallest actor
that shows the behaviour, starts it on RivetKit's embedded engine (`registry.startAndWait()` with no
`RIVET_ENDPOINT`, as `scripts/quickstart.sh` runs grove), exercises it, prints what it observed and
stops the engine with `registry.shutdown()`. Nothing of grove's is imported.

```sh
npm ci                        # rivetkit 3.1.1, the version and integrity grove's pnpm-lock.yaml pins
node 01-action-bytes.mjs      # each entry below gives its command
```

03a, 07, 09 and 10 read `/proc`, so they need Linux. The outputs below are from one run each on 2026-11-18 (09 on
2026-11-23 and 10 on 2026-11-24, both with `--memory 3g --cpus 2`), in
`docker.io/library/node:22-bookworm-slim` (Node 22.23.5) under Podman with `--memory 2g --cpus 2`, on
an arm64 server with 4 vCPU and 8 GB:

```sh
podman run --rm --memory 2g --cpus 2 -v "$PWD":/w -w /w docker.io/library/node:22-bookworm-slim node 01-action-bytes.mjs
```

Engine and RivetKit log lines are left out of the outputs below. A script that exits without
`registry.shutdown()` leaves the engine and `rivet-services` running; in the same container, the next
script's services then fail to start (`services.start_failed`).

## 1. Action messages and bytes

`node 01-action-bytes.mjs` (RivetKit's limits) and `node 01-action-bytes.mjs 32`
(`maxIncomingMessageSize` and `maxOutgoingMessageSize` at 32 MiB). An action takes a `Uint8Array`
(`arg`) or returns one (`result`); each call runs in a child process, whose peak RSS over its RSS
before the call is "client RSS".

```
limits: RivetKit's defaults; rivetkit 3.1.1
arg       1 MiB     228 ms  client RSS +  48 MiB  message.incoming_too_long: Incoming message too long
arg       8 MiB    1754 ms  client RSS + 335 MiB  message.incoming_too_long: Incoming message too long
arg    11.9 MiB    2750 ms  client RSS + 482 MiB  message.incoming_too_long: Incoming message too long
arg      12 MiB    2790 ms  client RSS + 502 MiB  message.incoming_too_long: Incoming message too long
arg      16 MiB    4043 ms  client RSS + 679 MiB  message.incoming_too_long: Incoming message too long
arg      30 MiB    9952 ms  client RSS +1089 MiB  rivetkit.internal_error: (byte:0) too large buffer
result    1 MiB     205 ms  client RSS +  17 MiB  message.outgoing_too_long: Outgoing message too long
result    8 MiB    1669 ms  client RSS +  16 MiB  message.outgoing_too_long: Outgoing message too long
result 11.9 MiB    2528 ms  client RSS +  22 MiB  message.outgoing_too_long: Outgoing message too long
result   12 MiB    2608 ms  client RSS +  61 MiB  message.outgoing_too_long: Outgoing message too long
result   16 MiB    3369 ms  client RSS + 109 MiB  message.outgoing_too_long: Outgoing message too long
result   30 MiB    9677 ms  client RSS + 173 MiB  message.outgoing_too_long: Outgoing message too long
server peak RSS 1419 MiB
engine log, "gateway request failed": 0 lines; first: none
engine log, "Envoy connection closed": 0 lines; first: none

limits: 32 MiB in and out; rivetkit 3.1.1
arg       1 MiB     240 ms  client RSS +  46 MiB  ok 1048576 bytes
arg       8 MiB    1863 ms  client RSS + 339 MiB  ok 8388608 bytes
arg    11.9 MiB    2965 ms  client RSS + 486 MiB  ok 12478054 bytes
arg      12 MiB    2914 ms  client RSS + 504 MiB  ok 12582912 bytes
arg      16 MiB    4188 ms  client RSS + 674 MiB  ok 16777216 bytes
arg      30 MiB   10689 ms  client RSS +1086 MiB  rivetkit.internal_error: (byte:0) too large buffer
result    1 MiB     240 ms  client RSS +  53 MiB  ok 1048576 bytes
result    8 MiB    1756 ms  client RSS +  82 MiB  ok 8388608 bytes
result 11.9 MiB    2906 ms  client RSS + 110 MiB  ok 12478054 bytes
result   12 MiB    2430 ms  client RSS + 114 MiB  core.internal_error: An internal error occurred
result   16 MiB    2999 ms  client RSS +  52 MiB  core.internal_error: An internal error occurred
result   30 MiB   10589 ms  client RSS + 133 MiB  message.outgoing_too_long: Outgoing message too long
server peak RSS 1405 MiB
engine log, "gateway request failed": 2 lines; first: level=warn message="gateway request failed with an internal error" error="actor response aborted: kind InternalError, detail Some(\"gateway tunnel connection closed\")"
engine log, "Envoy connection closed": 0 lines; first: none
```

With RivetKit's defaults, every size fails, 1 MiB included, in both directions. With 32 MiB limits,
arguments pass up to 16 MiB; a 30 MiB argument fails in the client, before sending, at bare-ts's
32 MiB buffer cap. Results pass up to 11.9 MiB. A 12 MiB and a 16 MiB result reach the client as
`core.internal_error`, and the engine logs "gateway tunnel connection closed" for each. 12 MiB as
base64 is 16 MiB; a 16 MiB argument, 21 MiB as base64, passes. The cause of the result's edge is not
identified here. Per call, the client's time and its RSS growth rise with the argument's size: about
4.1 s and 674 MiB for 16 MiB. The actor's process reached 1.4 GB RSS in each run.

The conversion: `base64EncodeUint8Array` in `node_modules/rivetkit/src/common/encoding.ts:259-265`
(`dist/tsup/chunk-CSYHVROJ.js:806` is the code Node loads) appends one character per byte to a string,
then calls `btoa`. `encodeJsonCompatValue` (`encoding.ts:303-304`) calls it for every `Uint8Array`;
`encodeCborCompat` (`src/serde.ts:49-50`) calls that. The client encodes action arguments with it
(`src/client/actor-handle.ts:436`), and the actor encodes results with it (`encodeValue`,
`src/registry/native.ts:868-872`). Decoding uses `Buffer.from(…, "base64")` (`encoding.ts:458-461`).

Question: is there a supported way to pass bytes to and from an action without base64, and what
limit does a result of 12 MiB (16 MiB as base64) reach in the engine's gateway tunnel?

## 2. A fork's ambiguous result

`node 02-fork-ambiguity.mjs [rounds] [parallel]` forks an actor, then at once forks the fork, 15 deep;
each step forks the same source twice at the same moment (the next link and a sibling), then calls
the new link. After an "overloaded" answer it checks whether the key has an actor, then sends the
same fork again.

```
40 chains, 4 at a time, 47.6 s
  600  first call on the new fork: ok
   12  fork answered overloaded; then the key has none (actor.not_found); the same fork again answers ok
   12  fork: depot.overloaded
  588  fork: ok
   14  sibling fork answered overloaded; then the key has none (actor.not_found); the same fork again answers ok
   14  sibling fork: depot.overloaded
  586  sibling fork: ok
depot.overloaded: {"group":"depot","code":"overloaded","metadata":{"reason":"volume_transition","retry_after_ms":100},"message":"The storage host refused the command (volume_transition); retry after 100 ms."}
```

`node 02-fork-ambiguity.mjs 96 16`:

```
96 chains, 16 at a time, 133.7 s
 1440  first call on the new fork: ok
   12  fork answered overloaded; then the key has none (actor.not_found); the same fork again answers ok
   12  fork: depot.overloaded
 1428  fork: ok
    8  sibling fork answered overloaded; then the key has none (actor.not_found); the same fork again answers ok
    8  sibling fork: depot.overloaded
 1432  sibling fork: ok
```

This does not reproduce the finding. Over the two runs, 46 of 4,080 forks answered
`depot.overloaded` (1.1 %), and in all 46 the key had no actor afterwards and the same fork sent again
answered ok. No retry answered `duplicate_key`. Every first call on a new fork (2,040) answered ok.
The overload's group is `depot`, its metadata `{"reason":"volume_transition","retry_after_ms":100}`.
The count of overloaded answers varies from run to run: 26 of 1,200 forks, then 20 of 2,880.

The client retries a fork itself only for `actor.fork_unavailable` and for
`guard.service_unavailable` with reason `actor_moving` (`isRetryableForkRefusal`,
`src/client/lifecycle-errors.ts:293-315`); its comment says the other fork errors, "including the
timeouts after which a copy may exist", go to the caller. With a key, `get(key).resolve()` answers
whether the fork's actor exists, as this script does after each overload.

Question: does `depot.overloaded` with reason `volume_transition` on a fork always mean that no actor
was made, and which fork errors can follow a fork that did make one?

## 3. A raw request's body, and its timeout

`node 03a-request-body.mjs` posts 64 MiB to an actor's `onRequest` through the engine's gateway (as
grove's front door does): 1 MiB, a 3 s pause, then the rest. The handler reads `req.body` as a stream.

```
client: first byte sent at 0 ms, last byte sent at 3449 ms; answer 200 ok
handler: entered at 21 ms, first chunk at 22 ms, last at 3468 ms; 1024 chunks, 67108864 bytes
RSS growth at peak: node (actor and client) +30 MiB, engine +5 MiB
```

The handler ran 21 ms after the first byte was sent, 3.4 s before the last, and received the body in
1,024 chunks of 64 KiB; the process grew by 30 MiB at its peak for a 64 MiB body. This contradicts the
finding for the gateway path: RivetKit 3.1.1 passes the body to `onRequest` as a stream
(`buildNativeHttpRequest`, `src/registry/native-http.ts:45-84`, reading `bodyStream` chunk by chunk).
The line the notes cite, `const requestBody = await request.arrayBuffer()` in
`src/registry/index.ts:292`, is in `Registry.handler()`, which begins with `rejectServerless()`
("serverless is disabled in this version", `index.ts:47-49`), so it does not run in 3.1.1. The client's
`handle.fetch` does read a `ReadableStream` body whole before sending (`prepareRetryableInit`,
`src/client/raw-utils.ts:17-28`). A handler that calls `req.arrayBuffer()` reads it whole by its own
choice. Grove's [git-http.ts](../packages/git/src/git-http.ts) streams the pack from a bounded `PushBody`.

`node 03b-request-timeout.mjs`: an actor with `actionTimeout: 3000` whose `onRequest` and whose action
each take 6 s.

```
actionTimeout 3 s, onRequest taking 6 s: answered after 3014 ms: 408 {"code":"action_timed_out","group":"actor","message":"Action timed out"}
actionTimeout 3 s, action taking 6 s: answered after 3019 ms: actor.action_timed_out: Action timed out
the timed-out onRequest handler: its request's signal aborted at 2996 ms; the handler reached its end at 6001 ms
```

`actionTimeout` cuts off `onRequest`: the caller gets 408 `actor.action_timed_out` at 3 s. The
request's `signal` aborts at the same moment; a handler that does not watch it runs to its end. The
runtime's options type has an `onRequestTimeoutMs` (`src/registry/runtime.ts:351`), but the actor's
options pass only `actionTimeoutMs` (`src/registry/native.ts:4037`), and the actor options schema has
no request timeout (`src/actor/config.ts:1322-1360`).

Question: is a separate timeout for `onRequest` planned, and is `req.signal` the supported way for a
handler to stop its work when the timeout fires?

## 4. A connection keeps an actor awake

`node 04-subscription-awake.mjs`: actors with `sleepTimeout: 2000`. For each case: one action call
and 6 s with nothing open; a connection held open for 12 s; then 6 s after it closes. Times are ms
from the start of each phase.

```
default options, subscription        one call, nothing open     wake 54, sleep 2071 (phase 6000 ms)
default options, subscription        connection open, subscribed wake 28 (phase 12000 ms)
default options, subscription        after the connection closed sleep 2009 (phase 6000 ms)
default options, no subscription     one call, nothing open     wake 22, sleep 2032 (phase 6000 ms)
default options, no subscription     connection open            wake 24 (phase 12000 ms)
default options, no subscription     after the connection closed sleep 2007 (phase 6000 ms)
canHibernateWebSocket, subscription  one call, nothing open     wake 20, sleep 2031 (phase 6000 ms)
canHibernateWebSocket, subscription  connection open, subscribed wake 24 (phase 12000 ms)
canHibernateWebSocket, subscription  after the connection closed sleep 2008 (phase 6000 ms)
```

Without a connection the actor sleeps 2 s after the call. With a connection open it does not sleep in
12 s (6 times the timeout), whether or not the connection subscribes to an event; 2 s after the
connection closes, it sleeps. `canHibernateWebSocket: true` (marked experimental in
`src/actor/config.ts:1302-1311`) made no difference here. So it is the open connection, not the
subscription, that keeps the actor awake.

Question: is there a way to receive an actor's events that lets the actor sleep, and should
`canHibernateWebSocket` apply to the connections a client opens with `connect()`?

## 5. Reads through a deep fork chain

`node 05-deep-fork-read.mjs [rows]`: a root with `rows` rows of 200 random bytes (default 5,000),
forked 16 deep, each fork writing one row. The forks at depth 16, 8 and 1, then the root, each asleep
(`sleepTimeout: 1000`, 4 s wait), read the whole table four times in a row; then a 17th fork.

```
16 forks, each followed by one write: 1358 ms; "overloaded" answers retried: 0
depth 16: first read (after sleep) SQL 98 ms, call 138 ms; then SQL 1 ms, call 9 ms; SQL 1 ms, call 9 ms; SQL 2 ms, call 8 ms
depth 8: first read (after sleep) SQL 57 ms, call 87 ms; then SQL 2 ms, call 8 ms; SQL 2 ms, call 8 ms; SQL 1 ms, call 8 ms
depth 1: first read (after sleep) SQL 26 ms, call 60 ms; then SQL 3 ms, call 10 ms; SQL 1 ms, call 7 ms; SQL 2 ms, call 8 ms
root: first read (after sleep) SQL 17 ms, call 48 ms; then SQL 1 ms, call 7 ms; SQL 1 ms, call 7 ms; SQL 1 ms, call 8 ms
17th fork answers: {"group":"actor","code":"fork_too_deep","metadata":{"max_depth":16},"message":"The actor's database is already 16 forks deep."}
```

With 20,000 rows (4 MB), the first reads' SQL took 148 ms at depth 16, 100 ms at depth 8, 70 ms at
depth 1 and 49 ms in the root; the reads after, 3 to 4 ms everywhere. The first read after a wake
grows with depth; later reads do not. The 17th fork answers `actor.fork_too_deep` with
`{"max_depth":16}`. At these sizes, the 59 s the notes record for express's pack through 16 forks is
not approached; this script does not show how the cost scales to a repository of that size.

Question: what does a read in a fork cost per level of ancestry, and is there a way to flatten a
fork's ancestry without copying its data through the application?

## 6. An absent actor, and an unreachable engine

`node 06-absent-and-unreachable.mjs`: with the engine up, an action call and a connection to a key
nobody made (`get`, not `getOrCreate`), each watched for 30 s; then, in a child process, a client
pointed at a port nothing listens on calls an action, watched for 60 s.

```
absent actor, action call: rejected actor.not_found: The actor does not exist or was destroyed. after 2544 ms
absent actor, connection over 30 s: 3 events; first 6: disconnected@13 ms, error actor.not_found@13 ms, idle@14 ms; last: idle@14 ms
engine unreachable, action call: still pending after 60010 ms
engine unreachable: 7 log lines; distinct messages: failed to fetch metadata, retrying
```

The connection to an absent actor reports `actor.not_found` and stops (`idle`) within 14 ms, and does
not try again in 30 s (`#shouldReconnectForStaleActor`, `src/client/actor-conn.ts:299-315`, returns
false for `not_found` on a `get`). The action call rejects after 2.5 s. Against an unreachable engine,
the call has not settled after 60 s, and the client logs "failed to fetch metadata, retrying" 7 times.
The lookup retries with `forever: true`, 500 ms to 15 s apart, with no signal
(`lookupMetadataCached`, `src/engine-client/metadata.ts:24-60`), and its promise is cached per
endpoint for the process.

Question: could the metadata lookup take a signal or a retry limit, so a caller can bound a call made
while the engine is unreachable?

## 7. Memory after a large request

`node --expose-gc 07-memory-after-request.mjs [discard]`: an actor (`sleepTimeout: 3000`) whose
`onRequest` reads a 30 MiB body with `req.arrayBuffer()` and stores it as 30 rows of 1 MiB (with
`discard`, stores nothing). A child process sends the body, so these numbers are the actor's host
process; the engine is a separate process.

```
before (actor awake)           RSS  123 MiB, anonymous   59 MiB, heap  15 MiB, external   4 MiB; engine RSS   51 MiB
peak during (stored 31457280 bytes) RSS  239 MiB, anonymous  175 MiB, heap  16 MiB, external  96 MiB; engine RSS  103 MiB
after the request, forced GC   RSS  209 MiB, anonymous  145 MiB, heap  13 MiB, external  40 MiB; engine RSS  103 MiB
after the actor slept, GC      RSS  133 MiB, anonymous   70 MiB, heap  13 MiB, external   4 MiB; engine RSS  141 MiB
```

`discard`:

```
before (actor awake)           RSS  117 MiB, anonymous   54 MiB, heap  15 MiB, external   4 MiB; engine RSS   52 MiB
peak during (read 31457280 bytes) RSS  218 MiB, anonymous  155 MiB, heap  16 MiB, external  95 MiB; engine RSS   54 MiB
after the request, forced GC   RSS  143 MiB, anonymous   80 MiB, heap  15 MiB, external  64 MiB; engine RSS   54 MiB
after the actor slept, GC      RSS  106 MiB, anonymous   42 MiB, heap  15 MiB, external   4 MiB; engine RSS   51 MiB
```

After the request and a forced GC, anonymous memory stays 86 MiB above where it started when the body
was stored, 26 MiB when it was not; the V8 heap is back to 13 to 15 MiB in both. V8's `external`
memory (ArrayBuffers) stays at 40 and 64 MiB until the actor sleeps, then returns to 4 MiB. After the
actor sleeps, anonymous memory is 11 MiB above the start with the body stored, and 12 MiB below it
without. The engine's RSS grows by 90 MiB when the body is stored, and does not fall after the actor
sleeps. Which allocations make up the retained native memory is not found here.

Question: what holds the request's ArrayBuffers (`external`) after the handler has returned and a GC
has run, until the actor sleeps?

## 8. A failed serve, and the process after shutdown

`node 08-serve-failure-and-shutdown.mjs`, on macOS (Apple M4 Pro, Node 24.22.0), three runs. Part 1: a
child awaits `registry.startAndWait()` against a local server that answers `/health` with 200 and
every other route with 503, with a handler for each outcome, then stays up 40 s. Part 2, on the
embedded engine: a child starts a registry, makes a client and either calls an action or not,
disposes it, awaits `registry.shutdown()`; the parent times how long the child lives after that
resolved, killing it at 60 s, and a child still alive 1 s after shutdown prints
`process.getActiveResourcesInfo()`. The third run:

```
engine answers /health, fails the rest: child exited 1 after 30078 ms; its lines: ["HANDLER rejected: __RIVET_ERROR_JSON__:{\"actor\":null,\"code\":\"invalid_state\",\"group\":\"napi\",\"message\":\"Invalid native s","SURVIVED"]
shutdown, a client made and disposed, no call: exited 6 ms after shutdown resolved
shutdown, a client made and disposed, no call: still running 54766 ms after shutdown resolved, killed; active resources 1 s after shutdown: PipeWrap,Timeout
shutdown, a client made and disposed, no call: exited 5 ms after shutdown resolved
shutdown, a client made and disposed, no call: still running 54679 ms after shutdown resolved, killed; active resources 1 s after shutdown: PipeWrap,Timeout
shutdown, a client made and disposed, no call: exited 6 ms after shutdown resolved
shutdown, after one client call, client disposed: exited 2978 ms after shutdown resolved; active resources 1 s after shutdown: PipeWrap
shutdown, after one client call, client disposed: exited 2813 ms after shutdown resolved; active resources 1 s after shutdown: PipeWrap
shutdown, after one client call, client disposed: exited 11040 ms after shutdown resolved; active resources 1 s after shutdown: PipeWrap
```

The first run, before the resource sample was added, ended part 1 with
`child exited 1 after 30158 ms; its lines: []`. Over the three runs, part 1 ended the child with code 1
at about 30.1 to 30.2 s every time, twice after its handler had run; the process with an unused client
was still running when killed in 6 of 15; the one after a call lived 2.8 to 11.3 s after shutdown
(9 of 9).

The serve promise's `catch` in `#startEnvoy` (`dist/tsup/mod.js:7997-8001`) calls `process.exit(1)`,
whether `startAndWait()` has rejected by then (its own readiness timeout is 30 s) or not. After
shutdown, the processes that exit seconds later have nothing active in JavaScript but their stdout
pipe, so what keeps them alive is, by inference, native; the ones that never exit also have one
`Timeout` whose owner was not identified. No source for either was found.

Question: could an embedded registry's failed serve reject `startAndWait()` without ending the
process, and could `shutdown()` release whatever keeps the process alive?

## 9. Small reads, the actor awake and after a sleep

`node 09-small-reads.mjs [mib] [n] [default-sampling]` (Linux; defaults 64 and 200). An actor writes
`mib` MiB as 256 KiB rows, one INSERT per 32 rows. Each batch then runs `n` statements in one
action, one awaited `c.db.execute` each, timed around that call alone: `SELECT 1`, then slices with
`SELECT hex(substr(z, ?, ?)) FROM chunks WHERE seq = ?`. The first batches run after the write and
two waiting actions, with 500 ms between actions and a 1 s sleep timeout; the script fails if the
actor slept during them. Each later batch waits for its own `onSleep` and warms the cache as it
goes. "Row order" walks one row 300 B at a time, "random" picks rows and offsets across all 256:
different footprints, on purpose. The same SQL then runs on a `node:sqlite` file in the same
process, after the engine has stopped.

A run needs fresh engine storage and no engine of its own already running. The script refuses a port
6420 that already answers and a `RIVETKIT_STORAGE_PATH` that already holds `.rivetkit` (the engine
keeps its data under that path, `rivetkit-rust/packages/engine-process/src/lib.rs:1122-1129`, else
under the home directory); left unset, it makes a new directory under the system's temporary one and
removes it after a run that succeeded. Its actor also refuses a table that already has rows. Every
line the measuring child prints is kept in `raw.log` in that directory. A busy-port or stale-storage
refusal prints an error before the child starts. A failure after the child starts (a slice whose hex
is not twice its length, a sleep during the awake batches, a batch with fewer statement profiles
than statements) ends the run with its reason and the log's path.

The child runs with `RIVET_LOG_LEVEL=info` and every statement sampled by RivetKit's SQLite
profiling (`db({ profiling })`; `default-sampling` leaves RivetKit's own sampling, so its profiles
are partial and not summed). It sums RivetKit's "sampled SQLite operation profile" lines per batch
(`rivetkit-rust/packages/rivetkit-core/src/actor/metrics.rs:820-861`). `total_ns` is the core's
elapsed time from the operation's start
(`rivetkit-rust/packages/rivetkit-core/src/actor/sqlite/mod.rs:629-665, 757-796`) to `:569`.
`sqlite_execution_ns` is the worker's elapsed time around `execute_single_statement_profiled` less
its storage waits (`engine/packages/sqlite-embedded/src/worker.rs:1676-1688`); this worker interval
includes preparation, binding and Rust result collection as well as SQLite execution
(`query.rs:310-396`); it is elapsed time, not CPU. Pages asked of the VFS are counted at
`resolve_pages` (`engine/packages/sqlite-embedded/src/vfs/transport.rs:1671-1674`), below SQLite's
own page cache, so 0 means no VFS page request, not that SQLite used no page. Missed pages are those
no VFS buffer held; get_pages requests are the requests sent to the engine (detail entries plus
`omitted_get_pages_requests`); pages returned is the aggregate `response_present_pages`, which
counts every request (`transport.rs:405, 491-517`).

CPU is per thread of this process, grouped by name (`main` runs JavaScript), and `rivet-engine`'s,
over the batch window, from `/proc` at the ticks `getconf CLK_TCK` gives: it includes the action
around the batch and anything in the background, so "nothing, 2 s, awake" is a control, over 2 s and
not matched to any batch's length.

The comparison is a baseline, not a like for like: the actor's database is stored in the engine and
reached through RivetKit's native worker and JSON conversion of results (the tag's source bundles
SQLite 3.46.0, `transport.rs:1011`; the binary's own version was not queried); `node:sqlite` is a
synchronous binding over a local file (its SQLite version is printed), and the reopened file is
still in the kernel's page cache.

Below is one of three default runs of this revision, each in a fresh container. Another container
used about one of the server's four CPUs during these runs. The `SELECT 1` batch medians were
0.307–0.322 ms, with a median of 0.322 ms, compared with 0.220 ms in the earlier quiet runs. Latency
changes were not uniform: the new after-sleep random 300 B medians were 3.653–4.384 ms, with a
median of 4.123 ms. Awake reads still made no VFS page request, and after-sleep random 300 B batches
still sent 135 get_pages requests. After-sleep 256 KiB row-order batches sent 16–17 requests,
compared with 17 in the earlier default runs. Returned-page totals now use the aggregate counter and
are not compared with the earlier parser's partial totals.

```
actor: 64 MiB in 256 rows of 256 KiB, 200 statements a batch, every statement profiled; settings: RivetKit's defaults
write                              median 1117.323 ms, sum 1117 ms; CPU ms over the batch: rivet-engine 1280, sqlite-pool 270, tokio-rt-worker 140, main 50
nothing, 2 s, awake                median 0.000 ms, sum 0 ms; CPU ms over the batch: rivet-engine 70, node 50, main 40
SELECT 1                           median 0.322 ms, sum 111 ms; CPU ms over the batch: main 50, tokio-rt-worker 20, node 10, sqlite-pool 10
    profile: 200 statements; total_ns median 0.101 ms, sqlite_execution_ns median 0.015 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
awake, written before, 300 B, row order median 0.431 ms, sum 105 ms; CPU ms over the batch: main 50, tokio-rt-worker 40, sqlite-pool 20, node 10
    profile: 200 statements; total_ns median 0.204 ms, sqlite_execution_ns median 0.089 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
awake, written before, 300 B, random median 0.463 ms, sum 116 ms; CPU ms over the batch: main 50, sqlite-pool 40, tokio-rt-worker 20, rivetkit-sqlite 20, node 10
    profile: 200 statements; total_ns median 0.214 ms, sqlite_execution_ns median 0.106 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
awake, written before, 4096 B, row order median 0.423 ms, sum 112 ms; CPU ms over the batch: main 40, sqlite-pool 30, tokio-rt-worker 20
    profile: 200 statements; total_ns median 0.166 ms, sqlite_execution_ns median 0.090 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
awake, written before, 4096 B, random median 0.389 ms, sum 99 ms; CPU ms over the batch: main 50, tokio-rt-worker 30, sqlite-pool 30, rivetkit-sqlite 20, rivet-engine 10
    profile: 200 statements; total_ns median 0.169 ms, sqlite_execution_ns median 0.100 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
awake, written before, 65536 B, row order median 0.704 ms, sum 183 ms; CPU ms over the batch: main 90, sqlite-pool 60, tokio-rt-worker 20, node 10, rivet-engine 10
    profile: 200 statements; total_ns median 0.356 ms, sqlite_execution_ns median 0.264 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
awake, written before, 65536 B, random median 0.777 ms, sum 198 ms; CPU ms over the batch: main 90, sqlite-pool 60, tokio-rt-worker 20, rivetkit-sqlite 10
    profile: 200 statements; total_ns median 0.409 ms, sqlite_execution_ns median 0.297 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
awake, written before, 262144 B, row order median 1.856 ms, sum 487 ms; CPU ms over the batch: main 210, sqlite-pool 210, node 50, tokio-rt-worker 40, rivetkit-sqlite 10
    profile: 200 statements; total_ns median 1.024 ms, sqlite_execution_ns median 0.853 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
awake, written before, 262144 B, random median 1.819 ms, sum 468 ms; CPU ms over the batch: sqlite-pool 210, main 200, tokio-rt-worker 50, node 40, rivetkit-sqlite 10
    profile: 200 statements; total_ns median 1.008 ms, sqlite_execution_ns median 0.875 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
after sleep, 300 B, row order      median 0.431 ms, sum 107 ms; CPU ms over the batch: main 30, sqlite-pool 30, rivet-engine 30, tokio-rt-worker 20, rivetkit-sqlite 10
    profile: 200 statements; total_ns median 0.187 ms, sqlite_execution_ns median 0.082 ms; pages asked of the VFS 66, missed 2; get_pages requests 2, pages returned 62
after sleep, 300 B, random         median 3.653 ms, sum 815 ms; CPU ms over the batch: rivet-engine 590, sqlite-pool 110, tokio-rt-worker 80, main 50, rivetkit-sqlite 20
    profile: 200 statements; total_ns median 3.297 ms, sqlite_execution_ns median 0.517 ms; pages asked of the VFS 8289, missed 135; get_pages requests 135, pages returned 10525
after sleep, 4096 B, row order     median 0.509 ms, sum 141 ms; CPU ms over the batch: main 50, rivet-engine 50, tokio-rt-worker 40, sqlite-pool 40
    profile: 200 statements; total_ns median 0.201 ms, sqlite_execution_ns median 0.097 ms; pages asked of the VFS 258, missed 4; get_pages requests 4, pages returned 510
after sleep, 4096 B, random        median 4.052 ms, sum 795 ms; CPU ms over the batch: rivet-engine 610, sqlite-pool 110, tokio-rt-worker 100, main 60, rivetkit-sqlite 20
    profile: 200 statements; total_ns median 3.644 ms, sqlite_execution_ns median 0.512 ms; pages asked of the VFS 9121, missed 151; get_pages requests 151, pages returned 10272
after sleep, 65536 B, row order    median 0.962 ms, sum 417 ms; CPU ms over the batch: rivet-engine 190, main 90, sqlite-pool 90, tokio-rt-worker 60, rivetkit-sqlite 10
    profile: 200 statements; total_ns median 0.520 ms, sqlite_execution_ns median 0.350 ms; pages asked of the VFS 3208, missed 7; get_pages requests 7, pages returned 3613
after sleep, 65536 B, random       median 4.696 ms, sum 977 ms; CPU ms over the batch: rivet-engine 640, sqlite-pool 170, main 130, tokio-rt-worker 100, node 50
    profile: 200 statements; total_ns median 4.118 ms, sqlite_execution_ns median 0.692 ms; pages asked of the VFS 9249, missed 156; get_pages requests 156, pages returned 10205
after sleep, 262144 B, row order   median 2.327 ms, sum 1021 ms; CPU ms over the batch: rivet-engine 860, sqlite-pool 280, main 180, tokio-rt-worker 80, node 20
    profile: 200 statements; total_ns median 1.410 ms, sqlite_execution_ns median 1.179 ms; pages asked of the VFS 12826, missed 16; get_pages requests 16, pages returned 12829
after sleep, 262144 B, random      median 7.096 ms, sum 1400 ms; CPU ms over the batch: rivet-engine 840, sqlite-pool 310, main 220, tokio-rt-worker 120, node 30
    profile: 200 statements; total_ns median 6.093 ms, sqlite_execution_ns median 1.341 ms; pages asked of the VFS 9185, missed 164; get_pages requests 164, pages returned 9821
node:sqlite file (SQLite 3.54.1), the same 64 MiB, the engine stopped
SELECT 1                           median 0.006 ms, sum 1 ms; CPU ms over the batch: none
written before, 300 B, row order   median 0.127 ms, sum 28 ms; CPU ms over the batch: main 20
written before, 300 B, random      median 0.154 ms, sum 34 ms; CPU ms over the batch: main 40
written before, 4096 B, row order  median 0.125 ms, sum 27 ms; CPU ms over the batch: main 40
written before, 4096 B, random     median 0.163 ms, sum 36 ms; CPU ms over the batch: main 40
written before, 65536 B, row order median 0.338 ms, sum 106 ms; CPU ms over the batch: main 100, node 10
written before, 65536 B, random    median 0.380 ms, sum 99 ms; CPU ms over the batch: main 90
written before, 262144 B, row order median 0.845 ms, sum 235 ms; CPU ms over the batch: main 240, node 20
written before, 262144 B, random   median 0.842 ms, sum 214 ms; CPU ms over the batch: main 220, node 10
reopened, 300 B, row order         median 0.109 ms, sum 25 ms; CPU ms over the batch: main 20
reopened, 300 B, random            median 0.147 ms, sum 32 ms; CPU ms over the batch: main 30
reopened, 4096 B, row order        median 0.134 ms, sum 28 ms; CPU ms over the batch: main 30
reopened, 4096 B, random           median 0.171 ms, sum 37 ms; CPU ms over the batch: main 40
reopened, 65536 B, row order       median 0.338 ms, sum 107 ms; CPU ms over the batch: main 110, node 10
reopened, 65536 B, random          median 0.360 ms, sum 97 ms; CPU ms over the batch: main 90
reopened, 262144 B, row order      median 0.839 ms, sum 235 ms; CPU ms over the batch: main 230
reopened, 262144 B, random         median 0.873 ms, sum 225 ms; CPU ms over the batch: main 230
```

The table's runs were made earlier the same day on a quiet server, with the previous revision of the
script: the same SQL, actions and timer, without the refusals, the fail-fast checks and the
aggregate page count. Each configuration ran three times in a fresh container (`-e
RIVETKIT_SQLITE_OPT_...`). Medians of the batch medians in ms (range of the three), and get_pages
requests over the batch's 200 statements:

| configuration | SELECT 1 | awake, 300 B random | awake, 256 KiB random | after sleep, 300 B random | after sleep, 256 KiB in order |
|---|---|---|---|---|---|
| RivetKit's defaults | 0.220 (0.216–0.270), 0 | 0.342 (0.310–0.353), 0 | 1.651 (1.576–1.925), 0 | 4.286 (4.251–4.289), 135 | 2.346 (2.248–2.531), 17 |
| defaults, RivetKit's default sampling | 0.205 (0.182–0.240) | 0.307 (0.275–0.378) | 1.749 (1.566–1.785) | 4.019 (3.965–4.407) | 2.372 (2.167–2.401) |
| `VFS_PAGE_CACHE_CAPACITY_PAGES=1024` (grove's `dev.sh`) | 0.231, 0 | 0.306, 0 | 1.861, 0 | 4.563, 150 | 2.536, 33–34 |
| `PAGER_PROCESS_CACHE_KIB=32768` | 0.246, 0 | 0.550, 1 | 4.851, 113 | 4.261, 139 | 2.353, 17 |
| that, `VFS_PAGE_CACHE_CAPACITY_PAGES=1024`, `PAGER_CACHE_SIZE_KIB=1024`, `VFS_STAGING_CACHE_TTL_MS=1000` (grove's `GROVE_LOW_MEMORY`) | 0.240, 0 | 2.492, 107 | 5.028, 127 | 4.671, 154 | 2.359, 33–34 |
| `PAGER_PROCESS_CACHE_KIB=1048576` | 0.219, 0 | 0.330, 0 | 1.929, 0 | 4.168, 135 | 2.554, 16–17 |
| `VFS_STAGING_CACHE_TTL_MS=300000` | 0.235, 0 | 0.320, 0 | 1.887, 0 | 3.995, 135 | 2.404, 16–17 |
| `PAGE_RANGE_CONCURRENCY=64` | 0.239, 0 | 0.354, 0 | 1.888, 0 | 3.856, 135 | 2.258, 16–17 |
| `VFS_PAGE_CACHE_MODE=off` | 0.217, 0 | 0.348, 0 | 1.907, 0 | 42.751, 8,289 | 644.130, 12,826 |

Every one of the 408 profiled batches of those runs had 200 profiles. Among the tested
configurations, only the two with a 32 MiB process page cache made awake slices fetch pages; there a
batch sent 0 to 127 get_pages requests. `SELECT 1` made no VFS page request in any of them. For
`SELECT 1` under the defaults, the three-run wall and core `total_ns` medians were 0.220 ms and
0.067 ms respectively, and `sqlite_execution_ns` 0.013 ms; these separate medians do not isolate
where the remaining call time is spent. After a sleep, 200 random 300 B slices sent 135 get_pages
requests under the defaults, and the engine's CPU over the batch was 670 to 700 ms, against 70 to 90
ms over the 2 s idle control. In these VFS-off after-sleep batches, the requested-page and
get_pages-request totals were equal. The configurations change one setting each except the low-
memory one, and `IDLE_RELEASE_MS` is not varied. With RivetKit's default sampling instead of every
statement, the medians moved by -0.10 to +0.04 ms, with overlapping ranges. 0 wrong-length results
were reported; the check compares each slice's hex length, not its bytes.

`PAGE_RANGE_CONCURRENCY` is parsed in
`engine/packages/sqlite-embedded/src/optimization_flags.rs:106-111` (tag v3.1.1) and read nowhere
else in the tag. An actor's `c.db` has `execute`, `transaction`, `close` and `nativeMetrics`
(`rivetkit-typescript/packages/rivetkit/src/common/database/mod.ts:115, 191, 252, 258`); one SELECT
can still return several slices.

Question: is about 0.2 ms per awaited `c.db.execute` of a statement that makes no VFS page request
the expected cost from an actor?

## 10. The engine's caches after a write

`node 10-engine-caches.mjs`: an actor (`sleepTimeout: 3000`) whose `onRequest` writes 128 MiB of
random bytes into its SQLite (32 transactions of 16 rows of 256 KiB), and refuses (409) if its table
already holds rows. The script reads, before the write, during it, after it and 40 s after the actor
slept: the engine process's RSS and anonymous memory and two of its gauges (its `/metrics`, on the
guard port + 10: the cold store's data block cache, its unflushed memtables), and this process's
anonymous memory and RivetKit's pager cache gauge (`registry.routes.prometheusMetrics()`). The
engine inherits this process's environment, so its settings go on the command line. It fails, and
shuts the engine down, if it finds other than one `rivet-engine` process, if the write fails, or if
the actor does not sleep within 60 s.

Run each command in its own fresh Linux container with a new, unmounted /root/.rivetkit directory, no
RIVET_ENDPOINT, and no other Rivet engine in its PID namespace. Leave ports 6420 and 6430 free. The
measurements below are one run per configuration, under 3 GiB and two CPUs. Reusing state appends
another 128 MiB to actor ["one"] and is not the displayed experiment (the script now refuses it).
Each peak column is its own sampled maximum; the columns need not describe the same instant. The
sampler waits 100 ms between completed samples. The engine's gauges are in bytes and shown here in
MiB. The outputs below were recorded with the script as of `60f7acc`; later changes touch only its
failure paths (the sampler's errors, the start inside the shutdown), not what a successful run measures.

```sh
npm ci
for e in "" "-e RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES=33554432" "-e RIVET__STORAGE__COLD_STORE__UNFLUSHED_BUDGET_BYTES=67108864" \
  "-e RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES=33554432 -e RIVET__STORAGE__COLD_STORE__UNFLUSHED_BUDGET_BYTES=67108864"; do
  podman run --rm --memory 3g --cpus 2 $e -v "$PWD":/w -w /w docker.io/library/node:22-bookworm-slim node 10-engine-caches.mjs
done
```

RivetKit's defaults:

```
before (actor awake)       engine RSS   51 MiB, anonymous   13 MiB, block cache    0 MiB, unflushed    0 MiB; host anonymous   54 MiB, pager cache    0 MiB
each one's peak (stored 134217728 bytes) engine RSS  371 MiB, anonymous  334 MiB, block cache  111 MiB, unflushed   58 MiB; host anonymous  375 MiB, pager cache  136 MiB
after the write            engine RSS  380 MiB, anonymous  341 MiB, block cache  111 MiB, unflushed   21 MiB; host anonymous  377 MiB, pager cache  136 MiB
slept, 40 s later          engine RSS  273 MiB, anonymous  233 MiB, block cache  132 MiB, unflushed    0 MiB; host anonymous  185 MiB, pager cache    0 MiB
```

The block cache at 32 MiB:

```
before (actor awake)       engine RSS   55 MiB, anonymous   16 MiB, block cache    0 MiB, unflushed    0 MiB; host anonymous   57 MiB, pager cache    0 MiB
each one's peak (stored 134217728 bytes) engine RSS  278 MiB, anonymous  237 MiB, block cache   32 MiB, unflushed   66 MiB; host anonymous  378 MiB, pager cache  136 MiB
after the write            engine RSS  285 MiB, anonymous  245 MiB, block cache   32 MiB, unflushed   17 MiB; host anonymous  376 MiB, pager cache  136 MiB
slept, 40 s later          engine RSS  173 MiB, anonymous  133 MiB, block cache   32 MiB, unflushed    0 MiB; host anonymous  181 MiB, pager cache    0 MiB
```

The unflushed budget at 64 MiB:

```
before (actor awake)       engine RSS   54 MiB, anonymous   15 MiB, block cache    0 MiB, unflushed    0 MiB; host anonymous   57 MiB, pager cache    0 MiB
each one's peak (stored 134217728 bytes) engine RSS  318 MiB, anonymous  269 MiB, block cache  111 MiB, unflushed   33 MiB; host anonymous  358 MiB, pager cache  132 MiB
after the write            engine RSS  312 MiB, anonymous  272 MiB, block cache  111 MiB, unflushed   17 MiB; host anonymous  367 MiB, pager cache  136 MiB
slept, 40 s later          engine RSS  297 MiB, anonymous  258 MiB, block cache  132 MiB, unflushed    0 MiB; host anonymous  180 MiB, pager cache    0 MiB
```

Both:

```
before (actor awake)       engine RSS   53 MiB, anonymous   14 MiB, block cache    0 MiB, unflushed    0 MiB; host anonymous   57 MiB, pager cache    0 MiB
each one's peak (stored 134217728 bytes) engine RSS  246 MiB, anonymous  206 MiB, block cache   32 MiB, unflushed   29 MiB; host anonymous  373 MiB, pager cache  136 MiB
after the write            engine RSS  297 MiB, anonymous  258 MiB, block cache   32 MiB, unflushed   25 MiB; host anonymous  375 MiB, pager cache  136 MiB
slept, 40 s later          engine RSS  161 MiB, anonymous  122 MiB, block cache   32 MiB, unflushed    0 MiB; host anonymous  181 MiB, pager cache    0 MiB
```

The block cache goes on filling after the write and keeps its bytes after the actor sleeps; the
memtables are flushed to nothing. 40 s after the sleep the engine's anonymous memory is above its
start by 220 MiB with the defaults, 117 with the block cache capped, 243 with the unflushed budget
capped and 108 with both. Of that increase, about 88, 85, 111 and 76 MiB are not explained by the
block-cache gauge, and what they are is not found here. The host's pager cache holds 136 MiB, more
than the data written, until the actor sleeps, and then reads 0. There was one run per
configuration, so these measurements do not estimate run-to-run variation or establish whether the
smaller differences between configurations are reproducible.

Question: these are bounded process-wide caches that can benefit later reads, and actor sleep does
not close the engine; could the embedded defaults or an idle cache policy trade some of that reuse
for lower memory on small hosts?

## 11. A streamed response's chunks

`node --expose-gc 11-response-chunks.mjs` and `node --expose-gc 11-response-chunks.mjs alone`: the
loop of rivetkit 3.1.1's `pumpResponseBody` (`src/registry/native-http.ts`) over a body of 100 chunks
of 1 MiB, with a turn of the event loop where the pump awaits its native write, and a forced
collection every 25 chunks; `alone` awaits each read without racing it against the promise that
settles when the receiver goes. Unlike the others it starts no actor and no engine, and it runs
anywhere. Run on 2026-12-10 on Node 24.22.0 (macOS, arm64):

```
read raced against cancelled   25 chunks of 1 MiB written  ArrayBuffers after GC  26 MiB
read raced against cancelled   50 chunks of 1 MiB written  ArrayBuffers after GC  51 MiB
read raced against cancelled   75 chunks of 1 MiB written  ArrayBuffers after GC  76 MiB
read raced against cancelled  100 chunks of 1 MiB written  ArrayBuffers after GC 100 MiB
read awaited alone            25 chunks of 1 MiB written  ArrayBuffers after GC   2 MiB
read awaited alone            50 chunks of 1 MiB written  ArrayBuffers after GC   2 MiB
read awaited alone            75 chunks of 1 MiB written  ArrayBuffers after GC   2 MiB
read awaited alone           100 chunks of 1 MiB written  ArrayBuffers after GC   1 MiB
```

### Test the RivetKit adapter

**RivetKit 3.1.1 retains written response chunks while a receiver stays connected.**

Run from the grove root with Node 22.23.5 or 24, pnpm and Git. The test uses the installed TypeScript source of
`convertNativeHttpResponse` and a receiver that acknowledges every write while its cancellation
promise stays pending. Each command copies the source into a temporary directory. The second applies
[the candidate patch](11-native-http.patch) to that copy. Neither changes the installed package.

```sh
pnpm install --frozen-lockfile
repros/11-native-http.sh original
repros/11-native-http.sh patched
```

**Expected behavior.** With no read ahead, the adapter should be able to release earlier buffers
after the receiver has acknowledged their writes. The [test](11-native-http.test.mjs) checks the
contents of 1,600 writes of 64 KiB. During the final write it requests two collections on separate
event loop turns and counts the 1 MiB source buffers still reachable through weak references.

**Observed on macOS arm64 with Node 22.23.5 and 24.23.0.** The original kept all 100 buffers and also
pulled again after a disconnect during a pending write. The patched adapter kept one buffer
and passed all seven tests. The other five cover a disconnect during a pending read,
backpressure and write failure, a cancellation notification rejected with and without a
reason, and a failed read. CI first runs just the retention test on the original and checks
the failure message and count. It then runs every test on the patched copy.
The simulated receiver isolates the adapter from the engine and
network. These counts measure live source buffers. They exclude other process memory.

**Likely cause and proposed fix.** In `src/registry/native-http.ts` at lines 124–132,
`pumpResponseBody` attaches a new race to the same cancellation promise for each chunk.
The pending promise keeps the earlier race results alive. Listen for cancellation once and call
`reader.cancel()` on disconnect. That settles pending reads even if the source's cancellation
callback never finishes. Continue awaiting every native write to preserve backpressure.

The patch paths are relative to the RivetKit package. The runner checks the source file's Git
object ID before applying the zero-context patch to the temporary copy.

### Repeat the four-clone experiment

Use Linux with Node 24, pnpm, Rust, Git and GNU `timeout`. From the grove root, pass the path
of a local Git repository with a `main` branch. For the [recorded run](../docs/perf.md#four-workerd-clones-through-the-rivetkit-response-pump-2026-12-11)
that branch was workerd at `ca34b08b7bb2187266fc5b7e93b46a11f7f0480c`. A smaller repository
works for a smoke test.

```sh
pnpm install --frozen-lockfile
scripts/build-addon.sh --release
repros/11-native-http-clones.sh /path/to/workerd.git
```

For the [five-round run](../docs/perf.md#five-rounds-with-the-rivetkit-response-pump-2026-12-12)
at `a83f33d`, use `repros/11-native-http-clones.sh /path/to/workerd.git 5`.
The [runner](11-native-http-clones.sh) checks both RivetKit hashes and uses a temporary copy
of the install. It pushes `main` once to a local engine on loopback. Set `RIVET_RUN_ENGINE_PORT`
if port 39587 is busy. Allow disk space for the dependencies, engine data and four bare clones.
The [measurement](11-native-http-clones.mjs) restarts grove for each combination of adapter and
buffer reuse. Pass a second argument from 1 to 9 for the number of rounds (default 2).
Each round reverses the order of the previous four runs. Each run must exercise the selected pump
12 times, match all four branch tips and pass four strict Git checks before it prints a
`RESULT` line. The final table gives all samples in MiB and milliseconds. Run on an idle host
to compare times.
