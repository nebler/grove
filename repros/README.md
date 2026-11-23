# Repros for docs/rivet-notes.md

One script per finding in [rivet-notes.md](../docs/rivet-notes.md). Each defines the smallest actor
that shows the behaviour, starts it on RivetKit's embedded engine (`registry.startAndWait()` with no
`RIVET_ENDPOINT`, as `scripts/quickstart.sh` runs grove), exercises it, prints what it observed and
stops the engine with `registry.shutdown()`. Nothing of grove's is imported.

```sh
npm ci                        # rivetkit 3.1.1, the version and integrity grove's pnpm-lock.yaml pins
node 01-action-bytes.mjs      # each entry below gives its command
```

03a, 07 and 08 read `/proc`, so they need Linux. The outputs below are from one run each on 2026-11-18 (08 on
2026-11-23, with `--memory 2g --cpus 2` as well), in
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
choice, as grove's `git-http.ts` does.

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

## 8. Small reads, just written and after a sleep

`node 08-small-reads.mjs [mib] [n]`: an actor writes 64 MiB as 256 KiB rows, 32 a transaction, then
reads 200 slices of each size with `SELECT hex(substr(z, ?, ?)) FROM chunks WHERE seq = ?`, one
statement a slice, inside one action: first at once, then each line after the actor slept. The same
on a plain SQLite file (`node:sqlite`) in the same process follows. CPU is this process's (it runs
the actor's SQLite) and `rivet-engine`'s, over each line.

```
actor: 64 MiB in 256 rows of 256 KiB, 200 reads a line; settings: RivetKit's defaults
written in 993 ms; CPU node 443 ms, engine 1370 ms
no page: SELECT 1                    median   0.26 ms, p90   0.91 ms, all   157 ms; CPU node   181 ms, engine   180 ms
just written, 300 B, row order       median   0.36 ms, p90   0.64 ms, all   123 ms; CPU node   139 ms, engine   130 ms
just written, 300 B, random          median   0.30 ms, p90   0.48 ms, all    72 ms; CPU node    93 ms, engine    10 ms
just written, 4096 B, row order      median   0.31 ms, p90   0.40 ms, all    64 ms; CPU node    82 ms, engine    10 ms
just written, 4096 B, random         median   0.34 ms, p90   0.45 ms, all    72 ms; CPU node    89 ms, engine     0 ms
just written, 65536 B, row order     median   0.77 ms, p90   1.14 ms, all   191 ms; CPU node   206 ms, engine     0 ms
just written, 65536 B, random        median   0.77 ms, p90   1.08 ms, all   191 ms; CPU node   206 ms, engine     0 ms
just written, 262144 B, row order    median   1.93 ms, p90   2.89 ms, all   442 ms; CPU node   460 ms, engine    30 ms
just written, 262144 B, random       median   1.51 ms, p90   2.89 ms, all   381 ms; CPU node   398 ms, engine    20 ms
after sleep, 300 B, row order        median   0.28 ms, p90   0.39 ms, all    66 ms; CPU node    85 ms, engine    30 ms
after sleep, 300 B, random           median   4.08 ms, p90   6.82 ms, all   771 ms; CPU node   272 ms, engine   680 ms
after sleep, 4096 B, row order       median   0.26 ms, p90   0.40 ms, all    76 ms; CPU node    82 ms, engine    50 ms
after sleep, 4096 B, random          median   4.46 ms, p90   6.71 ms, all   806 ms; CPU node   294 ms, engine   680 ms
after sleep, 65536 B, row order      median   0.88 ms, p90   2.01 ms, all   355 ms; CPU node   258 ms, engine   190 ms
after sleep, 65536 B, random         median   5.50 ms, p90   7.77 ms, all   969 ms; CPU node   437 ms, engine   740 ms
after sleep, 262144 B, row order     median   2.39 ms, p90   4.19 ms, all   922 ms; CPU node   621 ms, engine   540 ms
after sleep, 262144 B, random        median   7.13 ms, p90  10.00 ms, all  1306 ms; CPU node   748 ms, engine   810 ms
plain SQLite file, the same 64 MiB
written in 218 ms
no page: SELECT 1                    median   0.01 ms, p90   0.01 ms, all     1 ms; CPU node     2 ms
just written, 300 B, row order       median   0.09 ms, p90   0.13 ms, all    23 ms; CPU node    23 ms
just written, 300 B, random          median   0.12 ms, p90   0.15 ms, all    27 ms; CPU node    27 ms
just written, 4096 B, row order      median   0.10 ms, p90   0.13 ms, all    22 ms; CPU node    22 ms
just written, 4096 B, random         median   0.13 ms, p90   0.16 ms, all    27 ms; CPU node    28 ms
just written, 65536 B, row order     median   0.31 ms, p90   0.39 ms, all    94 ms; CPU node    96 ms
just written, 65536 B, random        median   0.33 ms, p90   0.38 ms, all    97 ms; CPU node    98 ms
just written, 262144 B, row order    median   0.80 ms, p90   0.86 ms, all   211 ms; CPU node   259 ms
just written, 262144 B, random       median   0.80 ms, p90   0.85 ms, all   205 ms; CPU node   208 ms
reopened, 300 B, row order           median   0.09 ms, p90   0.13 ms, all    20 ms; CPU node    21 ms
reopened, 300 B, random              median   0.13 ms, p90   0.16 ms, all    27 ms; CPU node    28 ms
reopened, 4096 B, row order          median   0.10 ms, p90   0.13 ms, all    22 ms; CPU node    23 ms
reopened, 4096 B, random             median   0.15 ms, p90   0.18 ms, all    30 ms; CPU node    30 ms
reopened, 65536 B, row order         median   0.32 ms, p90   0.37 ms, all    88 ms; CPU node    93 ms
reopened, 65536 B, random            median   0.34 ms, p90   0.40 ms, all   108 ms; CPU node   127 ms
reopened, 262144 B, row order        median   0.82 ms, p90   0.87 ms, all   210 ms; CPU node   211 ms
reopened, 262144 B, random           median   0.80 ms, p90   0.86 ms, all   212 ms; CPU node   251 ms
```

Rows just written cost the engine nothing to read: they are still in SQLite's page cache in this
process. What they cost over the plain file is the statement itself: `SELECT 1` takes 0.26 ms and
0.9 ms of this process's CPU against 0.01 ms, and each slice pays it. The engine CPU on the first two
lines is the engine still taking the write. After a sleep, every page a random slice needs is fetched
from the engine, 3 to 4 ms of its CPU each; slices in row order are mostly served by the engine's
read-ahead. The plain file reopened is served by the kernel's page cache, so it is no cold read.

The same with each setting set alone (`-e RIVETKIT_SQLITE_OPT_...`), three runs each on the same day;
medians of the line's median, in ms:

| setting | SELECT 1 | just written, 300 B random | just written, 256 KiB random | after sleep, 300 B random | after sleep, 256 KiB in order |
|---|---|---|---|---|---|
| RivetKit's defaults | 0.23 | 0.32 | 1.75 | 3.97 | 2.60 |
| `VFS_PAGE_CACHE_CAPACITY_PAGES=1024` (grove's `dev.sh`) | 0.30 | 0.32 | 1.92 | 4.54 | 2.71 |
| that, `PAGER_CACHE_SIZE_KIB=1024`, `PAGER_PROCESS_CACHE_KIB=32768`, `VFS_STAGING_CACHE_TTL_MS=1000` (grove's low memory) | 0.23 | 2.71 | 5.09 | 4.81 | 2.61 |
| `VFS_PAGE_CACHE_MODE=off` | 0.21 | 0.32 | 1.54 | 42.11 | 669.76 |
| `PAGER_PROCESS_CACHE_KIB=1048576` | 0.22 | 0.31 | 1.55 | 4.07 | 2.20 |
| `VFS_STAGING_CACHE_TTL_MS=300000` | 0.23 | 0.34 | 1.84 | 4.35 | 2.42 |
| `PAGE_RANGE_CONCURRENCY=64` | 0.21 | 0.34 | 1.78 | 4.15 | 2.58 |

Only a smaller process page cache makes rows just written miss (32 MiB against the default 256 MiB,
`DEFAULT_PAGER_PROCESS_CACHE_KIB` in `engine/packages/sqlite-embedded/src/optimization_flags.rs` at
tag v3.1.1). With the VFS's cache off, the pages the engine sends ahead are dropped, and a 256 KiB
row read in order costs 622 ms of engine CPU. `PAGE_RANGE_CONCURRENCY` is read in
`optimization_flags.rs` and used nowhere else in the tag. An actor's `c.db` offers `execute` and
`transaction` (`src/common/database/mod.ts:115-258`), so each read is one crossing.

Question: what does a statement spend its 0.2 ms on in the actor's process, and is there a way for an
actor to run several reads in one crossing?
