# grove

grove is a git server that keeps each repository's objects and refs in a Rivet actor's SQLite database.
It adds Cloudflare's Artifacts API and a release store for Rivet's Dynamic Apps.

Today it can:

- Serve real `git clone`, fetch and push over HTTP.
- Fork an actor in about 150 ms without copying repository contents, whatever their size; past 16 levels, a size-capped clone replaces the fork.
- Provide Cloudflare's Artifacts Workers binding API except `import()`, with the gaps below.
- Keep Dynamic Apps history, roll back a release and remix an app without rebuilding it.

Independent project, with no affiliation with Rivet or Cloudflare. Not published to npm.

| Operation or cost | grove | Plain git | How measured |
|---|---|---|---|
| Whole-repository push | 8.8 s | 1.00 s | HTTP, median of 5 runs [P] |
| Clone, awake / asleep | 3.3 s / 9.3 s | 0.66 s | 5 awake runs; 3 after 45 s idle [P] |
| Push one small commit / fetch one | 126 ms / 141 ms | 71 ms / 66 ms | HTTP, median of 5 runs [P] |
| Actor fork | 145 ms | n/a | Server's `forkMs`, 5 runs; 1.7 s through the CLI [P] |
| Ten clones: time / peak memory | 22.2 s / 1,322 MiB | 3.0 s / 21 MiB | 3 runs; grove container includes its engine [P] |
| After push: process / container memory | 428 / 859 MiB | under 1 MiB | Median of 5 runs [P]; native retention discussed below |
| Deploy starter / changed version | 53.3 s / 52.0 s | n/a | One timed run; nearly all of it is Dynamic Apps' build [D] |
| Rollback / remix / first remix response | 96 / 82 / 318 ms | n/a | One timed run; response fetched separately, no build [D] |
| Demo server / container after run | 131 MiB RSS / 1.40 GB | n/a | Server heap 34 MiB; container includes build sandboxes and page cache [D] |

[P]: [perf.md, Now](docs/perf.md#now-2026-11-18-commit-a650156), `a650156`, 2026-11-18.
VPS: 4 vCPU arm64, 8 GB. expressjs/express: 6,186 commits, 32,576 objects, 9.9 MiB pack.
`scripts/perf.sh` compares grove with `git http-backend` on the same host; ranges and method are linked.
[D]: [demo-result.txt](demo/dynamic-apps/demo-result.txt), same VPS specification and date,
container limited to 2 GB and 2 CPUs. The result does not record a commit.
The [memory profile](docs/perf.md#where-the-memory-is-2026-11-18) found about 150 MiB of native
memory retained after push until actor sleep; it does not identify the exact allocation site.

## Try it

From a checkout, with git and Docker or Podman:

```sh
scripts/quickstart.sh up
scripts/quickstart.sh api demo create hello
git clone http://x:$TOKEN@localhost:8787/demo/hello.git
scripts/quickstart.sh api demo fork hello hello-fork
```

Set `TOKEN` to the create result's token before cloning. The empty clone is expected.
[Quickstart](docs/quickstart.md) walks through a commit, push, fork and cleanup in one container.

**Video: not recorded yet. The demo video will be linked here.**

## How it is built

- [`grove-store`](packages/store/src/index.ts): objects, refs, files, history, packs and garbage collection on SQL. Ref moves use compare-and-set, so a stale writer cannot overwrite a newer ref. This layer does not depend on Rivet.
- [`grove-artifacts`](packages/artifacts/src/index.ts): namespaces, repository lifecycle, tokens, reads, limits and error codes over the store and a host interface.
- [`grove-rivet`](packages/rivet/src/registry.ts): namespace and repository actors on actor SQLite; actor fork for repository forks; sleep for idle repositories; scheduling for garbage collection; `branchMoved` events after ref moves. A front door routes git HTTP to repository actors.
- [`grove-releases`](packages/releases/src/index.ts): source, release history and the active release as git branches. On Rivet each app has an actor; remix forks it, rollback moves its active ref, and events tell Dynamic Apps to reload. [The demo](demo/dynamic-apps/) uses the real package.

The same Artifacts layer also runs as `env.ARTIFACTS` in OpenOrange, a separate, unpublished Cloudflare-compatible runtime.

## What it does not do

A push is capped at 64 MiB and 50,000 objects; a file at 32 MiB. Past Rivet's 16-level fork depth,
the clone fallback has the push cap. Release artifacts are capped at 10 MiB; remixes past that
depth are refused. Release hooks trust their caller. The demo server has no authentication.

No `import()`, REST API, shallow clones, durable events, push protocol v2, Cloudflare folder-entry
quotas or per-repository quotas. Events are broadcasts, so disconnected listeners miss them.
No performance or behavior comparison has been made with Cloudflare's own service; API shapes
and declarations are the reference. [Unconfirmed behavior](docs/design.md#not-confirmed-against-cloudflare)
is listed explicitly, including read errors, path handling and size refusals.

Grove computes no new deltas for fetches. Older database layouts have migration limits, and a
crash during garbage collection can temporarily hide reachable objects from reads by id.
[The contract and known limits](docs/design.md) spell these out.

## What it ran into on Rivet

Fork depth and slow inherited-page reads shaped the clone fallback and request timeouts.
Storage overload around forks required retries and checks for ambiguous outcomes.
Message limits, memory retained until sleep and watches keeping actors awake shaped the release host.
[Notes from building on Rivet](docs/rivet-notes.md) give evidence, workarounds and questions.

## Read more

- [Design and contract](docs/design.md), including reads, releases, crash recovery and limits.
- [Performance and method](docs/perf.md), including slower cases and experiments not kept.
- [Development and checks](docs/development.md): the manual Node workflow and check instructions moved from this README. The latest [end-to-end result](e2e-result.txt) records 158 of 158 checks at `1e75a68`.

## How it was built

Written with coding agents under the author's direction, and reviewed in rounds by two different
models until neither found a blocker. What the reviews left open is in the design's known limits.
