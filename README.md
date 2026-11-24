# grove

grove is built on one primitive, [`grove-store`](packages/store/README.md): a file store with history that lives in one SQLite database.
An agent writes files, commits them, reads earlier versions back, sees the log and what changed, and forks the whole store by taking a consistent copy of its database. Every branch move is compare-and-set: a writer that names the tip it built on (`expect`) cannot overwrite a commit it did not see, and gets a conflict to retry instead.
It keeps everything in git's formats, so a git client can clone from it and push to it, but nothing needs git to use it.

Two things are built on it: Cloudflare's Artifacts API, where each repository is a Rivet actor's SQLite database, and a release store for Rivet's Dynamic Apps.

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

## The Artifacts API on Rivet

Here grove is a git server that keeps each repository's objects and refs in a Rivet actor's SQLite database, behind Cloudflare's Artifacts API.
Forking express took the server 146 ms on 2026-11-22; with 8 forks at once a fork's whole call took 239 ms at the median on 2026-11-23 ([earlier runs](docs/benchmarks.md#earlier-runs)).

- [`grove-artifacts`](packages/artifacts/src/index.ts) adds namespaces, repository lifecycle, tokens, reads, limits and error codes over the store and a host interface.
- [`grove-rivet`](packages/rivet/src/registry.ts) hosts namespace and repository actors on SQLite, forks actors, sleeps idle repositories and schedules garbage collection. A front door routes git HTTP to repository actors.

The same Artifacts layer also serves `env.ARTIFACTS` in OpenOrange, Rivet's own Cloudflare-compatible runtime, on a branch that has not been submitted.

### Measurements

One run of `scripts/bench.sh` on one server (grove's machine: 4 cpus aarch64, 7720 MiB, container limit 3072 MiB), client and servers on the same machine: 2026-11-23T23:52:28Z,
grove at `bfa49b5`. The parts shared one grove instance in this run, so workerd's memory includes what the earlier parts left.
Medians; workerd's push is 1 run. Written from the run's `summary.md` by `scripts/bench-page.sh`.

| Operation | grove | Plain git |
|---|---|---|
| express: whole-repository push | 2.42 s | 0.95 s |
| express: clone, awake / after 45 s idle | 0.70 s / 0.94 s | 0.64 s |
| express: 10 clones at once | 3.88 s | 2.96 s |
| workerd: push | 17.6 s | 8.7 s |
| workerd: clone, awake / after 45 s idle | 6.6 s / 7.4 s | 6.5 s |
| workerd: container anon peak during the push | 1495 MiB | 56 MiB |
| A session's small push, p50 | 245 ms | |
| Forks a second, 8 at once | 25 | |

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
