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
grove uses Buffer base64 in [releases.ts](../packages/rivet/src/releases.ts) and caps artifacts at 10 MiB in [app.ts](../packages/rivet/src/app.ts).
Can actions carry binary bytes, and what gateway limit does a 12 MiB result reach?

## Raw requests share the action timeout

A 6 s handler under a 3 s action timeout returns 408, but keeps running unless it acts on the request's signal.
```text
$ node repros/03b-request-timeout.mjs
 actionTimeout 3 s, onRequest taking 6 s: answered after 3014 ms: 408 {"code":"action_timed_out","group":"actor","message":"Action timed out"}
 the timed-out onRequest handler: its request's signal aborted at 2996 ms; the handler reached its end at 6001 ms
```
Source: `src/registry/runtime.ts` declares `onRequestTimeoutMs`; actor option wiring in `src/registry/native.ts` passes only `actionTimeoutMs`.
grove sets ten minutes in [repo.ts](../packages/rivet/src/repo.ts) and [namespace.ts](../packages/rivet/src/namespace.ts).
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
grove's [server.ts](../packages/rivet/src/server.ts) pipes git to the gateway; [git-http.ts](../packages/store/src/git-http.ts) chooses to buffer the bounded push body.
Can the client wrapper send a stream without first buffering it?

## A statement costs 0.2 ms in the actor; a page it lacks costs the engine 4 ms

On 64 MiB of 256 KiB rows (medians of three runs), `SELECT 1` takes 0.23 ms against 0.01 ms on a plain SQLite file in the same process, and a random 300 B slice of a row just written 0.32 ms against 0.14, with no engine CPU. After a sleep that slice takes 4.0 ms, 3.3 ms of it engine CPU, against 0.14 ms reopened. No `RIVETKIT_SQLITE_OPT_*` setting changed the first; `VFS_PAGE_CACHE_MODE=off` makes the second 42 ms, and a 256 KiB row read in order 670 ms.
```text
$ node repros/08-small-reads.mjs
no page: SELECT 1                    median   0.26 ms, p90   0.91 ms, all   157 ms; CPU node   181 ms, engine   180 ms
just written, 300 B, random          median   0.30 ms, p90   0.48 ms, all    72 ms; CPU node    93 ms, engine    10 ms
after sleep, 300 B, random           median   4.08 ms, p90   6.82 ms, all   771 ms; CPU node   272 ms, engine   680 ms
```
Source (tag v3.1.1, whose TypeScript is the npm package's): `engine/packages/sqlite-embedded/src/vfs/transport.rs`, `resolve_pages`, blocks SQLite's read on one `get_pages` to the engine for the pages the process lacks; `optimization_flags.rs` reads the seven settings, and `PAGE_RANGE_CONCURRENCY` is used nowhere else. The docs' tuning page names three settings 3.1.1 does not read. `c.db` has `execute` and `transaction`, no batch (`src/common/database/mod.ts`).
grove's [PackWriter](../packages/store/src/packs.ts) keeps 16 MiB of a push's blocks, because each read-back that reaches SQLite costs about 0.6 ms: without them a push of workerd's size stores 2.1 s slower, engine CPU unchanged ([measurement](perf.md#what-the-writers-blocks-save-on-rivet-2026-11-23-06a76f0)).
What does a statement spend 0.2 ms on in the actor's process, and can an actor run several reads in one crossing?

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
