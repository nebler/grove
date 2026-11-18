# Notes from building on Rivet

These are one user's notes from one small server, not a survey of Rivet deployments.
Some behavior may follow from how grove uses the APIs. Each entry gives a way to inspect the
claim and a question that would help distinguish a runtime limit from a mistaken use.
No benchmarks or runtime experiments were rerun for this page.

Read against grove `main` at `0bb44e7`, after `ef93f8b`, on 2026-11-18.
**Measured** means recorded in this repository, not reproduced for this page.
**Read** means an API or implementation observation. **Suspected** marks an unproved cause.

Version baseline: RivetKit **3.1.1** is pinned in [pnpm-lock.yaml](../pnpm-lock.yaml).
The engine image defaults to **3.1.1** in [selfhost.sh](../scripts/selfhost.sh); the quickstart
also records engine **3.1.1**. This checks the configured version, not the digest of each measured
server. Dynamic Apps **0.3.2** is pinned in the demo's [package.json](../demo/dynamic-apps/package.json);
there is no demo lockfile. Entries below name the parts they concern.

## Fork ancestry changes the cost of a fork

**What happened (measured).** Forks stop at depth 16. The first read through a deep chain can
be much slower than creating the fork: planning express's pack through 16 forks took 59 s.

**How to see it.** Run `scripts/e2e.sh` against an instance. The section "fork past Rivet's
depth of 16: a clone" makes 18 successive descendants: 16 forks, a clone, then a fork.
[e2e-result.txt](../e2e-result.txt) at `1e75a68` records that sequence and checks each clone with
`git fsck --strict`. The 59 s observation is recorded in [design.md](design.md#known-limits),
not a repeated benchmark with a range.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** [namespace.ts](../packages/rivet/src/namespace.ts) maps `fork_too_deep`
to a git bundle copy. [flows.ts](../packages/artifacts/src/flows.ts) runs that fallback under
one push's caps: 64 MiB and 50,000 objects. [releases.ts](../packages/rivet/src/releases.ts)
refuses a release remix at that depth instead of copying it.

**What would help?** Could fork ancestry be inspected and flattened without copying at the
application layer? A cold descendant-read benchmark beside fork creation would help size this cost.

## Fork completion can have an ambiguous result

**What happened (measured in integration, with modeled tests).** Storage sometimes answers
`overloaded` around a fork: another fork of the source or the child's first operations can fail.
A retry can then get `duplicate_key`, so the failed call cannot always be treated as having done nothing.

**How to see it.** The sequence in [namespace.ts](../packages/rivet/src/namespace.ts) is
`source.resolve()`, `repos.fork(source, { key })`, then `child.seal(policy)`.
[overload.ts](../packages/rivet/src/overload.ts) records the transient storage condition.
[releases.test.ts](../packages/rivet/test/releases.test.ts) models an overloaded fork that made
the child, a duplicate key on retry, a competing publish, and unreadable target refs. These tests
prove grove's decisions for those responses; they do not reproduce the engine transition.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** `retryingOverload` waits 100 ms, at most 50 tries, only around repeatable
steps. Release remix accepts a duplicate only after this call saw overload and the target's
three refs match the source's pre-fork read. A concurrent source publish can make a successful
copy report conflict. The namespace keeps a make record until sealing succeeds.

**What would help?** Could a fork have an operation id and a queryable committed result?
Which overload responses guarantee that nothing happened, and when is a child ready for calls?

## Action transport sets the release artifact limit

**What happened (read and measured).** The configured defaults are 64 KiB incoming and 1 MiB
outgoing. Raising those settings does not remove the BARE encoder's fixed 32 MiB buffer cap.
A 12 MiB artifact produced a failing 16 MiB base64 result; 11 MiB loaded. The cause of that
lower failure boundary is **suspected**, not identified as another documented limit.

**How to see it.** [registry.ts](../packages/rivet/src/registry.ts) records the defaults and
encoder cap and raises both settings. [app.ts](../packages/rivet/src/app.ts) records the
11/12 MiB probe. [design.md, Releases](design.md#releases) records the size experiments.
The releases section of [e2e-result.txt](../e2e-result.txt) publishes and loads 1 MiB and 8 MiB
three times each and refuses 30 MiB. The latter is grove's refusal, not a transport-cap test.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1; Dynamic Apps 0.3.2.

**What grove does.** [app.ts](../packages/rivet/src/app.ts) caps artifacts at 10 MiB.
[publishRelease](../packages/releases/src/index.ts) refuses before hashing or creating an actor.
Dynamic Apps permits a larger build artifact, so this refusal can happen after a build finishes.

**What would help?** Is there an intended binary-transfer path? Could the effective limit be
reported before sending, and could the failure near a 16 MiB result be explained?

## Byte encoding can dwarf the bytes being sent

**What happened (read and measured).** The client's Uint8Array-to-base64 path appends one
character per byte. The recorded 30 MiB send used 740 MB of heap. This is a large temporary
allocation, separate from retained native memory. It does not establish that every such call crashes.

**How to see it.** In the installed RivetKit package, inspect `src` or `dist/browser/client.js`
for `base64EncodeUint8Array`: it loops through bytes, then calls `btoa`.
[app.ts, WireCommit](../packages/rivet/src/app.ts) and [design.md](design.md#releases) record
the heap observation. There is no standalone reproduction script for that probe here.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1; Dynamic Apps 0.3.2.

**What grove does.** [releases.ts](../packages/rivet/src/releases.ts) encodes with native
`Buffer` base64 before invoking the client. `app.ts` decodes the string and encodes read results.

**What would help?** Could the client use native encoding, or carry binary data without base64?

## Memory stays after the request, then falls on sleep

**What happened (measured; allocation site unresolved).** After push and forced garbage
collection, anonymous process memory was 306 MiB against 98 MiB idle. The heaps accounted for
only part of it; the profile attributes about 150 MiB extra to RivetKit native memory. Sleep
brought anonymous memory to 105 MiB. Idle process RSS was already 161 MiB, including mapped files.
The engine was separate: 60 MiB RSS idle, then 300 to 480 MiB after repository work.

**How to see it.** `scripts/perf.sh memory` uses `scripts/perf/memory.cjs`. The method and
samples are in [perf.md, Where the memory is](perf.md#where-the-memory-is-2026-11-18):
`a650156`, VPS, 4 vCPU arm64, 8 GB, 2026-11-18. Process sampling was every 25 ms, outside
sampling every 50 ms, with heaps, external memory and engine measured separately. Allocator
threshold changes did not alter retention. No exact native allocation stack is supplied.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** It lets idle actors sleep. [dev.sh](../scripts/dev.sh) keeps the default
cache settings: smaller pager caches lowered memory but made immediate clones slower, so that
change was reverted. The profile also separates V8 garbage from live data and native memory.

**What would help?** Could native memory ownership and retention be exposed in metrics, with
controls for releasing it between requests? Which portion is expected cache retention?

## A subscription keeps an app actor awake

**What happened (measured).** Without a watcher an app slept 30 s after its last call. It
stayed awake throughout a 225 s connection, then slept 30 s after close. With experimental
`canHibernateWebSocket`, it was still awake at 75 s. This may be an unsupported use of that option.

**How to see it.** [design.md, Releases](design.md#releases) records the VPS experiment on
2026-11-18. Twenty small awake apps moved process memory from 103 to 110 MB. That is not a
capacity figure for loaded artifacts, which also hold cached pages.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1; Dynamic Apps 0.3.2.

**What grove does.** [RivetWatch](../packages/rivet/src/releases.ts) closes the connection on
unsubscribe. Dynamic Apps retains and watches apps; grove has no hibernating watch implementation.

**What would help?** Does WebSocket hibernation apply to actor event connections? Is there a
subscription path that can notify without keeping the actor awake?

## A clone after sleep reads the database back in

**What happened (measured, with source attribution).** Awake express clones took 3.3 s;
after 45 s idle they took 9.3 s. The process spends time reading tables back through the engine.
This is more than a single fixed wake delay, and engine state changes its cost.

**How to see it.** [perf.md](perf.md#now-2026-11-18-commit-a650156) gives medians of five awake
and three asleep clones at `a650156`, with ranges and the same-machine plain git baseline.
Its earlier profiles separate wake from reading `objects` and `deltas`; those older timings
are historical, not the current 9.3 s measurement. The first benchmark did not directly verify
sleep; its wait and engine CPU supported the cold-cache interpretation, as the method notes.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** [send.ts](../packages/store/src/send.ts) batches pack planning and reads.
It still must read stored objects to build a pack; there is no stored-pack cache.

**What would help?** Could metrics separate actor startup, engine page faults and application
SQL? Is there a supported way to prefetch the tables needed for a cold clone?

## Raw requests share the action timeout

**What happened (recorded integration observation and read).** `onRequest` is covered by
`actionTimeout` too. A deep clone can spend long enough reading inherited pages for this to matter.

**How to see it.** [repo.ts](../packages/rivet/src/repo.ts) records the raw-request behavior
beside its actor options. [design.md](design.md#known-limits) records the 59 s planning example.
Both repo and namespace set ten minutes because the namespace waits for a fallback clone.
This repository has no isolated timeout reproduction test.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** [repo.ts](../packages/rivet/src/repo.ts) and
[namespace.ts](../packages/rivet/src/namespace.ts) increase `actionTimeout`. This reduces no work.

**What would help?** Could raw HTTP have a separate timeout and documented cancellation behavior?

## Raw request bodies are read whole

**What happened (read).** RivetKit's registry handler calls `request.arrayBuffer()` before
passing the body to its runtime. Its client also buffers retryable request streams. A streamed
front-door proxy alone therefore does not establish streaming ingestion through the runtime.

**How to see it.** In installed RivetKit 3.1.1, inspect `src/registry/index.ts`,
at `const requestBody = await request.arrayBuffer()`. The client bundle also converts retryable stream bodies to ArrayBuffers. These are source readings, not a memory measurement.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** [server.ts](../packages/rivet/src/server.ts) pipes git to the gateway
rather than the client fetch wrapper. Its own [git-http.ts](../packages/store/src/git-http.ts)
still reads the bounded push body whole. Both layers matter to memory use.

**What would help?** Is a streaming request-body path planned or already available through another API?

## Deletion needs an action inside the actor

**What happened (API reading).** The client interface used here has no direct destroy operation.
The actor context does. This is a limit of the API grove uses, not a claim that Rivet cannot delete actors.

**How to see it.** [namespace.ts](../packages/rivet/src/namespace.ts) calls `repos.get(key).destroy()`;
that is grove's own action, defined in [repo.ts](../packages/rivet/src/repo.ts), calling `c.destroy()`.
The end-to-end "list and delete" section verifies disappearance and refusal of the old token.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** [flows.ts](../packages/artifacts/src/flows.ts) records a tombstone first.
The namespace retries destruction on wake if deletion was interrupted.

**What would help?** Is there a supported client-side destroy API that returns success for an
already absent actor? That would avoid waking it to accept a cleanup action.

## Discovery and an absent actor fail in different ways

**What happened (recorded behavior and tests).** [design.md](design.md#releases) records that
initial engine metadata lookup retries forever when the engine is unavailable. A connection
attempt to an absent actor can instead give up. Those are separate failure paths.

**How to see it.** [releases.ts](../packages/rivet/src/releases.ts) documents the connection
states and timer. [releases.test.ts](../packages/rivet/test/releases.test.ts) covers failed
first attempts and reconnection. The metadata claim is a recorded observation, without an
isolated engine-down-at-start reproduction script here.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1; Dynamic Apps 0.3.2.

**What grove does.** `RivetWatch` settles after a failed first attempt, retries absent actors
every 2 s, and catches a silent attempt at 20 s. That timer does not bound a load waiting on
metadata. Dynamic Apps asks for a watch before loading even a missing app: the recorded 40
random-id requests left 16 watches, costing about 1 ms CPU per second each on the VPS.

**What would help?** Could discovery accept cancellation and a finite retry budget? Could an
absent-actor subscription wait without repeated lookups, or should the caller load first?

## Events need a current-state reload after reconnect

**What happened (read and measured).** `branchMoved` is a broadcast. A disconnected watcher
misses moves; recording a ref and broadcasting it are separate steps.

**How to see it.** [upkeep.ts](../packages/rivet/src/upkeep.ts) broadcasts after the move.
The release watch outage check in [e2e-result.txt](../e2e-result.txt) at `1e75a68` records
16,176 ms to reconnect and verifies a move during the outage becomes visible afterward.

**Versions.** RivetKit 3.1.1; engine configured as 3.1.1; Dynamic Apps 0.3.2.

**What grove does.** [RivetWatch](../packages/rivet/src/releases.ts) calls `changed` on every
open, including the first, to reload the active ref. This recovers current state, not every
intermediate move. It cannot repair a lost broadcast on a connection that never reconnects.

**What would help?** Could a subscription carry a version or cursor and report missed updates?

## Dynamic Apps builds stalled during dependency fetch

**What happened (recorded observation; cause unresolved).** Builds often stalled about five
minutes on one npm socket with npm's default fetch timeout. This does not establish a Dynamic
Apps timeout or identify a network fault.

**How to see it.** [The demo README](../demo/dynamic-apps/README.md) records the observation.
Build the starter through `demo/dynamic-apps/server.ts`; dependency installation runs inside
the build sandbox. There is no saved socket trace or repeated stall benchmark here.

**Versions.** Dynamic Apps 0.3.2; RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** The starter's npm configuration shortens fetch timeouts. The timed demo
still counts the whole build and publish, not just grove storage time.

**What would help?** Could build settings expose dependency-fetch timeout, progress and cancellation?

## Dynamic Apps memory and concurrency need separate accounting

**What happened (measured and read).** After the demo, server RSS was 131 MiB and heap 34 MiB,
while its container used 1.40 GB including build sandboxes and page cache. The server's source
records automatic execution concurrency of one in a container limited to 2 GB.

**How to see it.** Run `demo.ts` against `server.ts` as described in the
[demo README](../demo/dynamic-apps/README.md). [demo-result.txt](../demo/dynamic-apps/demo-result.txt)
records one run on 2026-11-18, VPS 4 vCPU arm64, 8 GB, demo limited to 2 GB and 2 CPUs.
It does not record a commit, nor isolate serving-only sandbox memory.

**Versions.** Dynamic Apps 0.3.2; RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** The demo runs in its own container.
[server.ts](../demo/dynamic-apps/server.ts) sets `executionConcurrency: 2` so a slow request
need not block the other. This is a demo setting, not a measured general recommendation.

**What would help?** Could diagnostics split build, executor and retained sandbox memory?
How should concurrency be chosen in a small container?

## Publish hooks do not receive the source files

**What happened (API reading).** The publish hook receives a built artifact, not the source
files that made it. The options argument can carry a source identifier, so the integration can
supply the missing relationship without a hook change.

**How to see it.** [PublishInput and PublishOptions](../packages/releases/src/index.ts) mirror
the hooks. [server.ts](../demo/dynamic-apps/server.ts) saves source first and passes its commit
through `deployApp` options into `publishRelease`. The demo's typecheck checks these shapes
against Dynamic Apps' package declarations.

**Versions.** Dynamic Apps 0.3.2; RivetKit 3.1.1; engine configured as 3.1.1.

**What grove does.** It records the explicit source commit with each release. Without that
option, a concurrent deploy could make publication record another build's source tip.

**What would help?** Would a hook around the exact build inputs be useful for source retention,
or is the intended integration the existing caller-managed options path?
