# Notes from building on Rivet

One user, one small server, RivetKit 3.1.1 and its embedded engine.
Commands and output come from [repros/](../repros/README.md).
Install with `cd repros && npm ci`; run commands below from the repository root. Body and memory probes need Linux.

## Action bytes cost memory and hit several limits

At 32 MiB limits, 16 MiB arguments pass at +674 MiB client RSS; 30 MiB hits the encoder cap. Results pass at 11.9 MiB and fail at 12 MiB, or 16 MiB as base64, at the gateway; defaults refuse every tested size, including 1 MiB.
```text
$ node repros/01-action-bytes.mjs 32
arg      16 MiB    4188 ms  client RSS + 674 MiB  ok 16777216 bytes
arg      30 MiB   10689 ms  client RSS +1086 MiB  rivetkit.internal_error: (byte:0) too large buffer
result   12 MiB    2430 ms  client RSS + 114 MiB  core.internal_error: An internal error occurred
```
Source: `src/common/encoding.ts`, `base64EncodeUint8Array`, appends characters byte by byte before `btoa`. Run without `32` for defaults. Results log "gateway tunnel connection closed"; the cause remains unknown.
grove uses Buffer base64 in [releases.ts](../packages/rivet/src/releases.ts) and caps artifacts at 10 MiB in [limits.ts](../packages/rivet/src/limits.ts).
Can actions carry binary bytes, and what gateway limit does a 12 MiB result reach?

## Raw requests share the action timeout

A 6 s handler under a 3 s action timeout returns 408, but keeps running unless it acts on the request's signal.
```text
$ node repros/03b-request-timeout.mjs
 actionTimeout 3 s, onRequest taking 6 s: answered after 3014 ms: 408 {"code":"action_timed_out","group":"actor","message":"Action timed out"}
 the timed-out onRequest handler: its request's signal aborted at 2996 ms; the handler reached its end at 6001 ms
```
Source: `src/registry/runtime.ts` declares `onRequestTimeoutMs`; actor option wiring in `src/registry/native.ts` passes only `actionTimeoutMs`.
grove sets ten minutes in [repo.ts](../packages/rivet/src/repo.ts), [namespace.ts](../packages/rivet/src/namespace.ts) and [workspace.ts](../packages/rivet/src/workspace.ts).
Can raw requests get a separate timeout, and should handlers use `req.signal` to cancel work?

## Unreachable engine metadata retries without end

Absent-actor connections stop. Unreachable-engine calls remain pending after 60 s; metadata retries forever without cancellation.
```text
$ node repros/06-absent-and-unreachable.mjs
absent actor, connection over 30 s: 3 events; first 6: disconnected@13 ms, error actor.not_found@13 ms, idle@14 ms; last: idle@14 ms
engine unreachable, action call: still pending after 60010 ms
engine unreachable: 7 log lines; distinct messages: failed to fetch metadata, retrying
```
Source: `src/engine-client/metadata.ts`, `lookupMetadataCached`, uses `forever: true`, without a signal.
grove bounds silent connection attempts in [releases.ts](../packages/rivet/src/releases.ts); that timer cannot cancel metadata lookup.
Can metadata lookup accept a signal or retry limit?

## Open connections keep actors awake

Open connections prevent sleep for 12 s with a 2 s timeout, subscribed or not. `canHibernateWebSocket: true` changes nothing here.
```text
$ node repros/04-subscription-awake.mjs
 default options, no subscription     connection open            wake 24 (phase 12000 ms)
 canHibernateWebSocket, subscription  connection open, subscribed wake 24 (phase 12000 ms)
 canHibernateWebSocket, subscription  after the connection closed sleep 2008 (phase 6000 ms)
```
`src/actor/config.ts` declares the option; the sleep decision was not located.
grove disposes watch connections on unsubscribe in [releases.ts](../packages/rivet/src/releases.ts).
Should `canHibernateWebSocket` let client event connections sleep?

## Request memory remains until sleep

After a 30 MiB request and GC, external memory stays at 40 to 64 MiB until sleep; heap stays at 13 to 16 MiB. Storing adds 90 MiB engine RSS that sleep does not release.
```text
$ node --expose-gc repros/07-memory-after-request.mjs
 after the request, forced GC   RSS  209 MiB, anonymous  145 MiB, heap  13 MiB, external  40 MiB; engine RSS  103 MiB
 after the actor slept, GC      RSS  133 MiB, anonymous   70 MiB, heap  13 MiB, external   4 MiB; engine RSS  141 MiB
```
`discard` omits storage. Retaining allocations remain unidentified.
grove lets actors sleep; [dev.sh](../scripts/dev.sh) caps the VFS page cache at 1,024 pages and leaves the pager's caches at their defaults ([measurement](perf.md#where-the-memory-is-2026-11-18)).
What holds the request's ArrayBuffers until sleep, and the engine's memory afterwards?

## A streamed response keeps every chunk until it ends

In [five rounds of four concurrent workerd clones](perf.md#five-rounds-with-the-rivetkit-response-pump-2026-12-12)
on a real engine, the patch reduced median peak ArrayBuffers from 309.9 MiB to 73.8 MiB
when grove passed chunks straight through. With grove's buffer reuse in place the two ranges
overlapped. The [raw measurements](response-pump-2026-12-12.json) include all 20 runs.

[Run the adapter test and candidate patch](../repros/README.md#test-the-rivetkit-adapter) against RivetKit 3.1.1. On Node 24.23.0 the adapter retained all 100 one-MiB buffers during the last write. With a single cancellation listener it retained one. The test substitutes the native receiver, so it measures the JavaScript adapter alone.

`pumpResponseBody` awaits `Promise.race([reader.read().then(…), cancelled])` once a chunk, and `cancelled` settles only when the native receiver is dropped: each race leaves on it a reaction that keeps that race's result, and so the chunk, reachable while it is pending. A streamed response holds its whole body in ArrayBuffers that a collection does not free, whatever the client has taken; in grove they were freed when the response ended.
```text
$ node --expose-gc repros/11-response-chunks.mjs
read raced against cancelled  100 chunks of 1 MiB written  ArrayBuffers after GC 100 MiB
$ node --expose-gc repros/11-response-chunks.mjs alone
read awaited alone           100 chunks of 1 MiB written  ArrayBuffers after GC   1 MiB
```
Source: `src/registry/native-http.ts:117-147` (`pumpResponseBody`, and `writeResponseChunk` above it, which awaits a `write` per 64 KiB); on the `onRequest` path (`native.ts:5281`) each `write` goes straight to the native `HttpResponseBodyStream.write`, which copies the bytes (`data.to_vec()`, `rivetkit-napi/src/http.rs:77-90` in Rivet v3.1.1's source) before its promise resolves; `src/registry/napi-runtime.ts:208`'s `Buffer.from` is the copy of the `registry.listen()` path. The script copies that loop and starts no engine. In grove on a local engine, four clones at once of an 80 MiB pack held 317 to 338 MiB of ArrayBuffers that forced collections did not free, all of it gone when the responses ended; the front door's buffers were empty and the clients 22 to 25 MiB behind the actor ([measurement](perf.md#what-four-clones-at-once-hold-on-rivet-2026-12-10)).
grove's [pumped.ts](../packages/rivet/src/pumped.ts) hands the pump every chunk of a response in one buffer it writes again, which holds only because `onRequest` always gets a native body stream (`call_request` sets it, `rivetkit-napi/src/http.rs:191`), so the body is never read whole with `arrayBuffer()` (`native-http.ts:216`, a fallback that would corrupt any body of more than one chunk through the one buffer), and the pump asks for a chunk after the native `write` has copied the one before.
Can the pump wait for cancellation without racing it against each read?

## The engine's block cache keeps what was written

The engine's cold store keeps one bounded block cache for its whole process, shared by every database and kept across an actor's sleep: that is its design, so that later reads find blocks in memory. Its measured consequence for one small host: in one fresh-container Linux run, an actor wrote 128 MiB; 40 s after sleep the engine held 220 MiB more anonymous memory than before, while its block-cache gauge read 132 MiB. In one fresh-container run per configuration, engine anon remained 117 MiB above its start with the block cache capped at 32 MiB, 108 MiB with that cap and a 64 MiB unflushed budget, and 243 MiB with only the unflushed budget capped. The host's pager cache held 136 MiB until the actor slept, in each run.
```text
$ podman run --rm --memory 3g --cpus 2 -v "$PWD":/w -w /w docker.io/library/node:22-bookworm-slim node 10-engine-caches.mjs
each one's peak (stored 134217728 bytes) engine RSS  371 MiB, anonymous  334 MiB, block cache  111 MiB, unflushed   58 MiB; host anonymous  375 MiB, pager cache  136 MiB
slept, 40 s later          engine RSS  273 MiB, anonymous  233 MiB, block cache  132 MiB, unflushed    0 MiB; host anonymous  185 MiB, pager cache    0 MiB
$ podman run --rm --memory 3g --cpus 2 -e RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES=33554432 -v "$PWD":/w -w /w docker.io/library/node:22-bookworm-slim node 10-engine-caches.mjs
each one's peak (stored 134217728 bytes) engine RSS  278 MiB, anonymous  237 MiB, block cache   32 MiB, unflushed   66 MiB; host anonymous  378 MiB, pager cache  136 MiB
slept, 40 s later          engine RSS  173 MiB, anonymous  133 MiB, block cache   32 MiB, unflushed    0 MiB; host anonymous  181 MiB, pager cache    0 MiB
```
Each command runs in its own new container, so each starts with empty engine storage ([repros/README.md](../repros/README.md#10-the-engines-caches-after-a-write)); each peak column is its own sampled maximum.
Source at tag v3.1.1 (commit `319e4d2`, which the tag resolves to): the cold store's caches default to 512 MiB of data blocks, 512 MiB of metadata and 1 GiB of unflushed memtables, "up to 2 GiB together" for these three budgets, not for the whole engine (`engine/packages/config/src/config/depot.rs:656`, `:709`, `:713`, `:718`), under the config key `storage` (`engine/packages/config/src/config/mod.rs:68`); the block and metadata caches are shared by every database of the process and a closed database's entries age out of the LRU (`engine/packages/env/src/backends/production/slatedb.rs:121-128`). The embedded engine is started without clearing the environment (`rivetkit-rust/packages/engine-process/src/lib.rs:236-239`), and the engine's configuration reads `RIVET`-prefixed variables with `__` as separator over its files (`engine/packages/config/src/lib.rs:79-84`), so `RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES` reaches it; it does not reconfigure an engine running elsewhere. SlateDB pauses writes while unflushed bytes exceed their budget (`vendor/slatedb/out/src/config.rs:823-827`). The host's pager cache is process-wide, 256 MiB by default, and an idle database outside an explicit transaction is eligible for release after 30 s (`engine/packages/sqlite-embedded/src/optimization_flags.rs:19`, `:21`; `worker.rs:1226`, its timer at `worker.rs:643-647`).
After three workerd-sized pushes in grove's measured workloads, engine anon was 805–811 MiB with defaults and 186–192 MiB with both caps, from two fresh instances per configuration; one fresh instance with only the block cache capped held 192 MiB. The six-push medians were 18.9 and 19.1 s (defaults, both caps), and six-clone medians 7.39 and 7.19 s; `startGrove` ([start.ts](../packages/rivet/src/start.ts)) now sets the block cache cap alone for the engine it embeds ([measurement](perf.md#where-a-pushs-memory-goes-on-rivet-2026-11-24-34e05ee)). Of the repro's increase above baseline, about 88 MiB with the defaults, 85 with the block cache cap, 111 with the unflushed budget cap and 76 with both was not explained by the block-cache gauge; it was not attributed.
These are bounded process-wide caches that can benefit later reads; actor sleep does not close the engine. Could the embedded defaults or an idle cache policy trade some of that reuse for lower memory on small hosts?

## Forks need transition retries and stop at depth 16

Of 4,080 forks, 46 refused with `depot.overloaded`, `volume_transition`, `retry_after_ms: 100`; all left no actor and retried successfully. First 1 MB reads took 17, 26, 57 and 98 ms at depths 0, 1, 8 and 16; fork 17 fails.
```text
$ node repros/02-fork-ambiguity.mjs 96 16
   12  fork answered overloaded; then the key has none (actor.not_found); the same fork again answers ok
$ node repros/05-deep-fork-read.mjs
depth 16: first read (after sleep) SQL 98 ms, call 138 ms; then SQL 1 ms, call 9 ms; SQL 1 ms, call 9 ms; SQL 2 ms, call 8 ms
17th fork answers: {"group":"actor","code":"fork_too_deep","metadata":{"max_depth":16},"message":"The actor's database is already 16 forks deep."}
```
Source: `src/client/lifecycle-errors.ts`, `isRetryableForkRefusal`, leaves this refusal to callers. Comments warn about copies after timeouts; none was provoked. `get(key).resolve()` checks existence.
grove [retries](../packages/rivet/src/overload.ts), [copies deep repos](../packages/rivet/src/namespace.ts), and [refuses deep remixes](../packages/rivet/src/releases.ts).
[design.md](design.md#known-limits) records one 59 s express pack-planning observation through 16 forks. This small probe does not approach it.
Can fork ancestry be flattened, and which errors guarantee no copy was made?

## The client fetch wrapper buffers stream bodies

`handle.fetch` reads a stream body whole before sending. The gateway streams into `onRequest`: this 64 MiB upload reaches the handler before the sender finishes.
```text
$ node repros/03a-request-body.mjs
client: first byte sent at 0 ms, last byte sent at 3449 ms; answer 200 ok
handler: entered at 21 ms, first chunk at 22 ms, last at 3468 ms; 1024 chunks, 67108864 bytes
```
Source: `src/client/raw-utils.ts`, `prepareRetryableInit`, buffers streams. `src/registry/native-http.ts`, `buildNativeHttpRequest`, streams actor input. This probe tests the gateway.
grove pipes git to the gateway. [git-http.ts](../packages/git/src/git-http.ts) reads the commands from a bounded [PushBody](../packages/git/src/http-body.ts) and streams the pack to the store.
Can the client wrapper send a stream without first buffering it?

## A failed serve ends the process

An engine that answers `/health` but refuses the node pool ends the process with code 1 about 30 s into `startAndWait()`, in 3 of 3 runs; in two, `startAndWait()` had already rejected and its caller had gone on.
```text
$ node repros/08-serve-failure-and-shutdown.mjs
engine answers /health, fails the rest: child exited 1 after 30158 ms; its lines: []
engine answers /health, fails the rest: child exited 1 after 30201 ms; its lines: ["HANDLER rejected: __RIVET_ERROR_JSON__:{\"actor\":null,\"code\":\"invalid_state\",\"group\":\"napi\",\"message\":\"Invalid native s","SURVIVED"]
```
Source: `dist/tsup/mod.js:7997-8001` in rivetkit 3.1.1, `#startEnvoy`: the serve promise's `catch` logs "runtime registry serve errored" and calls `process.exit(1)`; no registry option turns it off.
grove's `startGrove` cannot catch it, and [development.md](development.md#run-directly-with-node) says so.
Could an embedded registry reject `startAndWait()` and leave the process to its caller?

## Shutdown can leave the process running

After `registry.shutdown()` resolves, a process that made a client and disposed it without a call stays alive until killed in 6 of 15 runs; after one call, it lives 2.8 to 11.3 s more (9 runs).
```text
$ node repros/08-serve-failure-and-shutdown.mjs
shutdown, a client made and disposed, no call: still running 54766 ms after shutdown resolved, killed; active resources 1 s after shutdown: PipeWrap,Timeout
shutdown, a client made and disposed, no call: exited 5 ms after shutdown resolved
shutdown, after one client call, client disposed: exited 11040 ms after shutdown resolved; active resources 1 s after shutdown: PipeWrap
```
Source: not found. `process.getActiveResourcesInfo()` 1 s after shutdown lists only the child's stdout pipe (`PipeWrap`) in the processes that exit seconds later, and the pipe and one `Timeout`, whose owner was not identified, in the ones that never exit. That the native runtime holds the first kind is an inference; the second kind has a JavaScript timer left.
grove's `startGrove` makes its client only for a git request; the workspace demo's in-process test runs with `--test-force-exit`.
What keeps the process alive after shutdown, and can shutdown release it?

## SQLite execute latency with no VFS page requests and after actor sleep

For `SELECT 1` in an awaited `c.db.execute` inside an action, on a quiet server, the three-run wall and core `total_ns` medians were 0.220 ms and 0.067 ms respectively; these separate medians do not isolate where the remaining call time is spent. A `node:sqlite` file in the same process, a different binding, SQLite build and storage, took 0.006 ms. With the actor awake, batches of 200 random 300 B slices of rows it had written made no VFS page request, at a median of 0.342 ms; after a sleep the median was 4.286 ms and the batch sent 135 get_pages requests. Among the tested configurations, only the two with a 32 MiB process page cache made awake slices fetch pages.
```text
$ node repros/09-small-reads.mjs
SELECT 1                           median 0.322 ms, sum 111 ms; CPU ms over the batch: main 50, tokio-rt-worker 20, node 10, sqlite-pool 10
    profile: 200 statements; total_ns median 0.101 ms, sqlite_execution_ns median 0.015 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
awake, written before, 300 B, random median 0.463 ms, sum 116 ms; CPU ms over the batch: main 50, sqlite-pool 40, tokio-rt-worker 20, rivetkit-sqlite 20, node 10
    profile: 200 statements; total_ns median 0.214 ms, sqlite_execution_ns median 0.106 ms; pages asked of the VFS 0, missed 0; get_pages requests 0, pages returned 0
after sleep, 300 B, random         median 3.653 ms, sum 815 ms; CPU ms over the batch: rivet-engine 590, sqlite-pool 110, tokio-rt-worker 80, main 50, rivetkit-sqlite 20
    profile: 200 statements; total_ns median 3.297 ms, sqlite_execution_ns median 0.517 ms; pages asked of the VFS 8289, missed 135; get_pages requests 135, pages returned 10525
```
This is one run of the current script on a loaded server (another container used about one of four CPUs). The displayed SELECT 1 and awake-slice medians are higher than the quiet figures above, while the after-sleep median is lower. The displayed VFS requested-page and get_pages-request counts agree with the earlier runs. Method, conditions, each configuration and what `total_ns` and `sqlite_execution_ns` cover are in [repros/README.md](../repros/README.md#9-small-reads-the-actor-awake-and-after-a-sleep). Source at tag v3.1.1 (commit `319e4d2`, which the tag resolves to): a miss is a blocking `get_pages` (`engine/packages/sqlite-embedded/src/vfs/transport.rs:1795`); `PAGE_RANGE_CONCURRENCY` is parsed in `engine/packages/sqlite-embedded/src/optimization_flags.rs:106-111` and read nowhere else; the tag's `docs/actors/content/docs/performance-monitoring.mdx` gives the VFS cache 50,000 pages (`:126`; the source, 131,072) and names three variables nothing in the tag reads (`:150`, `:158`, `:166`).
grove's [PackWriter](../packages/store/src/packs.ts) keeps the blocks of a push it last wrote or read. In three rounds, the strategy without retained committed blocks made 3,078 SQLite slice calls per workerd-sized push, with a median batch total of 1,827 ms (about 0.59 ms per slice); storing was slower by 2.031–2.234 s, and the storing medians differed by 2.107 s ([measurement](perf.md#what-the-writers-blocks-save-on-rivet-2026-11-23-06a76f0)).
Is about 0.2 ms per awaited `c.db.execute` of a statement that makes no VFS page request the expected cost from an actor?

## Other observations

Observed once, not reproduced in `repros/`. Dynamic Apps observations concern 0.3.2.

- **Dependency fetch.** Builds stalled on npm's default fetch timeout ([demo README](../demo/dynamic-apps/README.md)). The starter shortens it. Can build settings expose fetch progress and cancellation?
- **Demo memory.** The build-and-run container held more than the server process ([demo result](../demo/dynamic-apps/demo-result.txt)). grove isolates it in [server.ts](../demo/dynamic-apps/server.ts). Can diagnostics separate build and executor memory?
- **Publish hooks.** Hooks receive the artifact, not its source ([server.ts](../demo/dynamic-apps/server.ts)). grove passes the saved source commit through options. Could hooks receive the exact build inputs?
- **Deletion.** The client API used here has no direct destroy method. grove defines an action calling `c.destroy()` in [repo.ts](../packages/rivet/src/repo.ts). Is client-side idempotent destruction supported?
- **Events.** Events are broadcasts. [releases.ts](../packages/rivet/src/releases.ts) reloads current state on every connection open. Can subscriptions report missed updates?

## Corrected by the repros

Overload hiding a completed fork did not reproduce: all refused forks left no actor and retried successfully.
Actor-side whole-body reading was wrong: the cited `Registry.handler()` is disabled; the gateway streams into `onRequest`.
