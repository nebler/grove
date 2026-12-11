# grove

A file store with history that lives in one SQLite database. An agent writes files, commits them, reads any earlier version, sees the log and what changed, moves back to an old commit, and forks the whole store by forking its database. Everything is kept in git's formats, so any git client can clone it and push to it, but nothing needs git to use it.

On [RivetKit](https://rivet.dev) the database is an actor's own: a workspace per actor ([`grove-rivet`](packages/rivet/src/workspace.ts)'s `workspace` actor, keyed by the workspace's name), forked with the actor, asleep when idle.

```sh
pnpm install && scripts/build-addon.sh && pnpm --dir demo/workspace start    # then open http://127.0.0.1:8790
```

[The demo](demo/workspace/README.md) is a scripted agent working in a workspace on real Rivet actors, on a laptop with no container, account or key. You rewind it to any commit, fork it into three agents that go on at once, keep one, and `git clone` any of them.

```ts
const ws = new Repository(sql);
await ws.init({ defaultBranch: "main" });
const first = await ws.commit({ expect: null, message: "Start", changes: { "plan.md": "Monday: read\n" } });
const next = await ws.commit({ expect: first.commit, message: "Go on", changes: { "plan.md": "Monday: write\n" } });
await ws.read(first.commit, "plan.md");
await ws.log("main");
await ws.diff(first.commit, next.commit);
```

`expect` names the commit a writer built on: a writer that did not see the tip gets a conflict to retry, and cannot overwrite it.

**Why not plain git, Cloudflare Artifacts or S3?** Plain git needs a file system and a process for each workspace, and its history lives beside the application's state, not in it. Artifacts and S3 are services outside your process. grove is a library: the history is rows in the SQLite database the actor already has, it commits in the same place the actor's other state does, it is forked when the actor is, and you host it yourself. What it adds to a database fork is the history: log, diff, any earlier version, and a clone by any git client.

| On one 4-vCPU server, 2026-11-25 | grove | plain git | Cloudflare Artifacts, published |
|---|---|---|---|
| push a repository of cloudflare/workerd's size (94 MiB of packs) | 17.2 s | 8.9 s | 27 s |
| clone it | 6.6 s | 6.5 s | 8 s |
| the container's anonymous memory at the peak of that push | 763 MiB | 59 MiB | 40 MB peak, of what is not published |

Cloudflare's figures are the ones it published; they were not measured here, and its service is replicated and global where this is one machine. grove's memory is far above theirs. A push of that size is over grove's default limits, which are Cloudflare's (64 MiB and 50,000 objects a push); the run raised them.

Where that memory goes, measured: in two pushes of that size grove's process peaked near 455 MiB of anonymous memory; separate post-GC snapshots suggest roughly 130–135 MiB of incremental live data during the check, including 64 MiB of retained bodies, 31 MiB of object-index entries and 17 MiB of caches. About 90 MiB was accounted to RivetKit's SQLite caches; GC, idle release and actor sleep brought the process to 112–125 MiB in the observed idle period, though the peak was not fully attributed. The rest of the container is the engine's own process ([the tables](docs/perf.md#where-a-pushs-memory-goes-on-rivet-2026-11-24-34e05ee)). [Every figure, the method, and the command that reruns it](docs/benchmarks.md).

Two things are built on the store: Cloudflare's Artifacts API, where each repository is a Rivet actor's SQLite database, and a release store for Rivet's Dynamic Apps.

Independent project, with no affiliation with Rivet or Cloudflare.

## The store

```sh
scripts/build-addon.sh
npx tsx examples/workspace/workspace.ts
```

[The example](examples/workspace/workspace.ts) makes a workspace on a SQLite file, commits, reads, changes a file, prints the log and a diff, races two writers on one branch, and forks the workspace with `VACUUM INTO`. It needs Node 22.13 or later, for `node:sqlite` without a flag.
[Its README](packages/store/README.md) gives the API, what the store guarantees, what it needs from its host, and what it does not do.

On an Apple M4 Pro shared with other work, with a project of 10,000 files (79 MiB), medians over three runs of the benchmark: committing the first tree took 1.40 to 1.62 s, a commit of 1 to 5 files 3.7 to 4.1 ms, reading a small file 0.22 to 0.23 ms, and `log` of 50 commits 1.19 to 1.25 ms. A fork by copy-on-write clone of the 38.5 MiB file took 3.7 to 5.3 ms, most of it starting `cp`, and the first commit on the clone then took 25 to 28 ms; `VACUUM INTO`, the copy the example makes, took 107 to 179 ms. [Method, every figure and the weak spots](docs/perf.md#the-store-as-an-agents-workspace-2026-11-22-cdf61fd).

- [`grove-store`](packages/store/src/index.ts) keeps objects, refs, files, history, packs and garbage collection on SQLite. Ref moves use compare-and-set. It does not depend on Rivet.
- git's formats are read and written by a Rust core, called through a Node addon and not WebAssembly: built as WebAssembly, the same core pushed a repository of workerd's size 31% slower on the server (23.5 s against 17.9 s), mostly because SHA-1 there has none of the processor's SHA instructions, while clones, fetches, reads and small pushes cost the same. The addon's price is one build per platform. [The measurement](docs/perf.md#the-core-as-webassembly-against-the-native-addon-2026-11-23-06a76f0).

## The Artifacts API on Rivet

Here grove is a git server that keeps each repository's objects and refs in a Rivet actor's SQLite database, behind Cloudflare's Artifacts API.
Forking express took the server 146 ms on 2026-11-22; with 8 forks at once a fork's whole call took 239 ms at the median on 2026-11-23 ([earlier runs](docs/benchmarks.md#earlier-runs)).

- [`grove-git`](packages/git/src/index.ts) serves git's smart HTTP (clone, fetch, push) over the store.
- [`grove-artifacts`](packages/artifacts/src/index.ts) adds namespaces, repository lifecycle, tokens, reads, limits and error codes over the store and a host interface.
- [`grove-rivet`](packages/rivet/src/registry.ts) hosts namespace and repository actors on SQLite, forks actors, sleeps idle repositories and schedules garbage collection. A front door routes git HTTP to repository actors.

The same Artifacts layer also serves `env.ARTIFACTS` in OpenOrange, Rivet's own Cloudflare-compatible runtime, on a branch that has not been submitted.

### Measurements

One run of `scripts/bench.sh` on one server (grove's machine: 4 cpus aarch64, 7720 MiB, container limit 3072 MiB), client and servers on the same machine: 2026-11-25T00:17:29Z,
grove at `ab61d49`. Each part started on a fresh instance.
Medians; workerd's push is 1 run. Written from the run's `summary.md` by `scripts/bench-page.sh`.

| Operation | grove | Plain git |
|---|---|---|
| express: whole-repository push | 2.28 s | 0.98 s |
| express: clone, awake / after 45 s idle | 0.70 s / 0.95 s | 0.64 s |
| express: 10 clones at once | 3.85 s | 2.97 s |
| workerd: push | 17.2 s | 8.9 s |
| workerd: clone, awake / after 45 s idle | 6.6 s / 7.1 s | 6.5 s |
| workerd: container anon peak during the push | 763 MiB | 59 MiB |
| A session's small push, p50 | 252 ms | |
| Forks a second, 8 at once | 27 | |

workerd's figures need three limits raised for a test run. Cloudflare published 27 s for workerd's push, 8 s for its clone and
a 40 MB memory peak of unpublished scope. [docs/benchmarks.md](docs/benchmarks.md) gives the whole table, how each part started,
what each figure measures, and the command.

### Try it

From a checkout, with Docker or Podman and a configured git identity.
Set `TOKEN` to the create result's token before cloning. The empty clone is expected.

```sh
scripts/quickstart.sh up
scripts/quickstart.sh api demo create hello
git clone http://x:$TOKEN@localhost:8787/demo/hello.git
cd hello && echo "hello from grove" > README.md
git add README.md && git commit -m "first commit"
git push origin HEAD:main && cd ..
scripts/quickstart.sh api demo fork hello hello-fork
scripts/quickstart.sh api demo/hello-fork read main README.md
```

The last command prints `hello from grove`. [Quickstart and cleanup](docs/quickstart.md).
To run directly from a checkout without containers, build the Rust Node addon first with `scripts/build-addon.sh` ([development and checks](docs/development.md#run-directly-with-node)).

### Notes from building on Rivet

1. [With 32 MiB limits, a 16 MiB argument costs +674 MiB client RSS; results pass at 11.9 MiB and fail at 12 MiB in the gateway.](docs/rivet-notes.md#action-bytes-cost-memory-and-hit-several-limits)
2. [Raw requests share the action timeout; the handler keeps running unless it acts on its request signal.](docs/rivet-notes.md#raw-requests-share-the-action-timeout)
3. [Unreachable engine metadata retries forever without cancellation; an absent actor connection stops.](docs/rivet-notes.md#unreachable-engine-metadata-retries-without-end)
4. [Open connections keep actors awake; the hibernation option makes no difference in the probe.](docs/rivet-notes.md#open-connections-keep-actors-awake)
5. [Request external memory remains until sleep; storing the body also raises engine memory.](docs/rivet-notes.md#request-memory-remains-until-sleep)
6. [Forks can need a 100 ms transition retry, stop at depth 16, and show slower first reads with depth.](docs/rivet-notes.md#forks-need-transition-retries-and-stop-at-depth-16)
7. [The client fetch wrapper buffers stream bodies; the gateway streams into the actor.](docs/rivet-notes.md#the-client-fetch-wrapper-buffers-stream-bodies)
8. [A failed serve ends the process; shutdown can leave the process running.](docs/rivet-notes.md#a-failed-serve-ends-the-process)
9. [SQLite execute latency in an actor: 0.22 ms for `SELECT 1` with no VFS page request, against 0.006 ms on a local file; small reads after a sleep fetch from the engine.](docs/rivet-notes.md#sqlite-execute-latency-with-no-vfs-page-requests-and-after-actor-sleep)

Each finding has a script in [repros/](repros/README.md).

## Releases for Dynamic Apps

An app's source and deployed release can be remixed or rolled back without a rebuild.

- [`grove-releases`](packages/releases/src/index.ts) keeps source, release history and the active release as git branches. Remix forks an app's actor; rollback moves its active ref. Events tell Dynamic Apps to reload. [The demo](demo/dynamic-apps/) uses this package.

## What it does not do

By default a push is capped at 64 MiB and 50,000 objects (three variables read at start raise them for benchmarks); a file at 32 MiB. The copy past the fork-depth limit has the push cap.
Release artifacts are capped at 10 MiB; remixes past the fork-depth limit are refused.
Release hooks trust their caller. The demo server has no authentication.

No `import()`, REST API, shallow clones, durable events, push protocol v2, Cloudflare folder-entry quotas or per-repository quotas.
Disconnected listeners miss broadcasts. Fetches reuse pushed deltas; grove computes no new ones.
Cloudflare's service was measured once, on 2026-11-22, from one server ([docs/benchmarks.md](docs/benchmarks.md#earlier-runs)); its API shapes and declarations are the reference for behavior.
[Unconfirmed behavior](docs/design.md#not-confirmed-against-cloudflare) includes read errors, path handling and size refusals.

Older database layouts have migration limits.
A crash during garbage collection can hide reachable objects from reads by id until the next garbage collection after wake.
[The contract and known limits](docs/design.md#known-limits) give the details.

## Read more

- [Notes from building on Rivet](docs/rivet-notes.md): evidence, file pointers and workarounds.
- [Design and contract](docs/design.md): reads, releases, crash recovery and limits.
- [Performance and method](docs/perf.md): measurements and experiments not kept.
- [Development and checks](docs/development.md), and the [end-to-end result](e2e-result.txt) at `a9f8032`.

Written with coding agents under the author's direction.
