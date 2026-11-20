# grove

grove is a git server that keeps each repository's objects and refs in a Rivet actor's SQLite database.
It adds Cloudflare's Artifacts API and a release store for Rivet's Dynamic Apps.
An agent's repository can be forked in about 150 ms, and an app's source and deployed release can be remixed or rolled back without a rebuild.

Independent project, with no affiliation with Rivet or Cloudflare.

## Notes from building on Rivet

1. [With 32 MiB limits, a 16 MiB argument costs +674 MiB client RSS; results pass at 11.9 MiB and fail at 12 MiB in the gateway.](docs/rivet-notes.md#action-bytes-cost-memory-and-hit-several-limits)
2. [Raw requests share the action timeout; the handler keeps running unless it acts on its request signal.](docs/rivet-notes.md#raw-requests-share-the-action-timeout)
3. [Unreachable engine metadata retries forever without cancellation; an absent actor connection stops.](docs/rivet-notes.md#unreachable-engine-metadata-retries-without-end)
4. [Open connections keep actors awake; the hibernation option makes no difference in the probe.](docs/rivet-notes.md#open-connections-keep-actors-awake)
5. [Request external memory remains until sleep; storing the body also raises engine memory.](docs/rivet-notes.md#request-memory-remains-until-sleep)
6. [Forks can need a 100 ms transition retry, stop at depth 16, and show slower first reads with depth.](docs/rivet-notes.md#forks-need-transition-retries-and-stop-at-depth-16)
7. [The client fetch wrapper buffers stream bodies; the gateway streams into the actor.](docs/rivet-notes.md#the-client-fetch-wrapper-buffers-stream-bodies)

Each finding has a script in [repros/](repros/README.md).

## Measurements

| Operation | grove | Plain git |
|---|---|---|
| Actor fork | 145 ms | No equivalent |
| Clone, awake / asleep | 3.3 s / 9.3 s | 0.66 s |
| Whole-repository push | 8.8 s | 1.00 s |

VPS, 4 vCPU arm64, 8 GB; expressjs/express, 32,576 objects, 9.9 MiB pack; `a650156`. [Method, ranges and other measurements](docs/perf.md#now-2026-11-18-commit-a650156).

The fork took about 145 ms for those 32,576 objects using Rivet's copy-on-write actor fork, which copies nothing at fork time; the cost moves to the first read through a chain of forks.
Past 16 levels, a size-capped copy replaces the repository fork.

The process holds about 430 MiB after a whole-repository push; a heap profile puts grove's own live data at about 10 MiB.
About 150 MiB is native memory released when the actor sleeps; its allocation site was not identified. [Memory measurements](docs/perf.md#where-the-memory-is-2026-11-18).

## Try it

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
The quickstart runs grove's TypeScript format layer, and says so: its container has no Rust to build the default, the Rust through a Node addon ([how to run that](docs/development.md#the-rust-format-layer-in-the-server)).

## How it is built

- [`grove-store`](packages/store/src/index.ts) keeps objects, refs, files, history, packs and garbage collection on SQL. Ref moves use compare-and-set. It does not depend on Rivet.
- [`grove-artifacts`](packages/artifacts/src/index.ts) adds namespaces, repository lifecycle, tokens, reads, limits and error codes over the store and a host interface.
- [`grove-rivet`](packages/rivet/src/registry.ts) hosts namespace and repository actors on SQLite, forks actors, sleeps idle repositories and schedules garbage collection. A front door routes git HTTP to repository actors.
- [`grove-releases`](packages/releases/src/index.ts) keeps source, release history and the active release as git branches. Remix forks an app's actor; rollback moves its active ref. Events tell Dynamic Apps to reload. [The demo](demo/dynamic-apps/) uses this package.

The same Artifacts layer also serves `env.ARTIFACTS` in OpenOrange, Rivet's own Cloudflare-compatible runtime, on a branch that has not been submitted.

## What it does not do

A push is capped at 64 MiB and 50,000 objects; a file at 32 MiB. The copy past the fork-depth limit has the push cap.
Release artifacts are capped at 10 MiB; remixes past the fork-depth limit are refused.
Release hooks trust their caller. The demo server has no authentication.

No `import()`, REST API, shallow clones, durable events, push protocol v2, Cloudflare folder-entry quotas or per-repository quotas.
Disconnected listeners miss broadcasts. Fetches reuse pushed deltas; grove computes no new ones.
There is no comparison with Cloudflare's service; its API shapes and declarations are the reference.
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
