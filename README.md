# [![Grove — Git workspaces on Rivet](demo/replay/grove-header.png)](https://nebler.github.io/grove/)

grove gives each AI agent a workspace that it can rewind and fork.

**[Try the interactive demo](https://nebler.github.io/grove/)** · Compare three agents' changes to the same project, choose a fork and clone its full Git history. The demo replays a recorded run in your browser.

A workspace is one [Rivet](https://rivet.dev) actor: the `workspace` actor of [`grove-rivet`](packages/rivet/src/workspace.ts). The agent's files and their whole history live in that actor's own SQLite database, stored in git's formats.

- **Commit** files, read any earlier version, and see the log and the diff.
- **Rewind** a branch to an old commit in one call. The old line is kept as a branch.
- **Fork** the workspace with Rivet's copy-on-write actor fork. No object is copied, and the history comes along.
- **Clone** it with any git client, from a read-only URL with a token of its own.
- **Sleep** when idle, like any actor.

On an Apple M4 Pro, the workspace actor took **10.91 ms** for a small commit, **2.37 ms** to read a small file and **51.49 ms** to fork. These are medians on a warm local engine. [Workload and results](docs/perf.md#workspace-actor-on-apple-m4-pro-2026-12-11) · [Three findings from Rivet](#notes-from-building-on-rivet)

**Verify a fork with real Git.** With Node 22.16+ or 24, pnpm, Rust and Git installed, run these commands from a checkout.

```sh
pnpm install --frozen-lockfile
scripts/build-addon.sh
pnpm verify:workspace
```

Four tests start a local Rivet engine, rewind a branch, fork a workspace, write to both sides, restart the server and clone both histories. Git checks the commits and runs `fsck --full --strict`. On the M4 Pro, all three commands took 110 seconds from a clean copy with cached dependencies (Node 22.23.5). [What they check](docs/development.md#checks)

To try the same operations in [the demo](demo/workspace/README.md), run `pnpm --dir demo/workspace start` and open [localhost:8790](http://127.0.0.1:8790). Rewind a scripted agent to any commit, let three forks run in parallel, keep one and clone it. The demo runs locally without a container, account or key.

## Use it

```ts
import { forkWorkspace, workspaceClient, workspaceRemote } from "grove-rivet";

const ws = workspaceClient(client.workspace.getOrCreate(["agent-42"]));
const a = await ws.commit({ expect: null, message: "Start", changes: { "plan.md": "read\n" }, bytes: {} });
const b = await ws.commit({ expect: a.commit, message: "Go on", changes: { "plan.md": "write\n" }, bytes: {} });
await ws.log("main", { limit: 50 });
await ws.diff(a.commit, b.commit);
await ws.read(a.commit, "plan.md");
await ws.rewind("refs/heads/main", { expect: b.commit, to: a.commit, keepAs: "before-rewind" });
await forkWorkspace(client.workspace, "agent-42", "agent-42-try");
const url = workspaceRemote(publicUrl, "agent-42");
```

`workspaceClient` wraps the actor's handle: each refusal is grove-store's own error class (`ConflictError`, `LimitError`, `NotFoundError`, `InputError`). `expect` names the commit a writer built on. A writer that missed a newer commit gets a `ConflictError` to retry; it cannot overwrite that commit. File reads stream raw bytes. The clone URL's password is the actor's `readToken()`, and a fork gets a token of its own. The actor's actions and their limits are in [design.md](docs/design.md#rivet-host-grove-rivet).

The store does not need Rivet. [`grove-store`](packages/store/README.md) is a `Repository` on any SQLite with transactions. [This example](examples/workspace/workspace.ts) uses `node:sqlite` and forks with `VACUUM INTO` (`npx tsx examples/workspace/workspace.ts`, after `scripts/build-addon.sh`).

## Why not plain git, Cloudflare Artifacts or S3?

Plain git needs a file system and a process for each workspace, and its history sits beside the app's state, not in it. Artifacts and S3 are services outside your process. grove is a library. The history is rows in the SQLite database the actor already has. A commit lands in the same place as the actor's other state, the history forks when the actor does, and you host it yourself. What grove adds to a database fork is the history: the log, the diff, any earlier version, and a clone by any git client.

## How it is built

- [`grove-store`](packages/store/src/index.ts) keeps objects, refs, files, history, packs and garbage collection on SQLite. Refs move by compare-and-set.
- A Rust core ([`crates/format`](crates/format)) reads and writes git's formats. It treats every byte a client sends as hostile: no panics, no `unsafe`, and a limit on everything the input sizes. Real git judges its tests ([AGENTS.md](AGENTS.md)). It runs as a Node addon, not WebAssembly: as WebAssembly it pushed a repository of workerd's size 31% slower, because SHA-1 there gets none of the processor's SHA instructions. [The measurement](docs/perf.md#the-core-as-webassembly-against-the-native-addon-2026-11-23-06a76f0).
- [`grove-git`](packages/git/src/index.ts) serves git's smart HTTP over the store. A workspace serves clone and fetch only.
- [`grove-rivet`](packages/rivet/src/registry.ts) holds the actors and a front door that routes git's HTTP to them.

## Notes from building on Rivet

Three findings from RivetKit 3.1.1 and its embedded engine. [All twelve findings](docs/rivet-notes.md) · [Reproduction scripts](repros/README.md)

1. [RivetKit's response pump keeps every chunk of a streamed response alive until the response ends.](docs/rivet-notes.md#a-streamed-response-keeps-every-chunk-until-it-ends) Four clones at once of an 80 MiB pack held 317 to 338 MiB. [Run the regression test and candidate patch](repros/README.md#test-the-rivetkit-adapter).
2. [The engine's block cache keeps what an actor wrote, after the actor sleeps.](docs/rivet-notes.md#the-engines-block-cache-keeps-what-was-written) After three workerd-sized pushes the engine held 805 to 811 MiB of anonymous memory with defaults, and 186 to 192 MiB with two caches capped. ([repro 10](repros/README.md#10-the-engines-caches-after-a-write))
3. [Action bytes cost memory and hit several limits.](docs/rivet-notes.md#action-bytes-cost-memory-and-hit-several-limits) A 16 MiB argument added 674 MiB to client RSS. A 12 MiB result encoded as 16 MiB of base64 failed at the gateway. ([repro 1](repros/README.md#1-action-messages-and-bytes))

## Also built on the store

- **Cloudflare's Artifacts API on Rivet.** A git server with one repository per actor, and namespaces, tokens and Artifacts' error codes on top: [`grove-artifacts`](packages/artifacts/src/index.ts) and `grove-rivet`'s repository and namespace actors. The same layer serves `env.ARTIFACTS` in OpenOrange, Rivet's Cloudflare-compatible runtime, on a branch not yet submitted. The measurements below are of this server.
- **Releases for Rivet's Dynamic Apps.** [`grove-releases`](packages/releases/src/index.ts) keeps an app's source, releases and active release as git branches. A remix forks the app's actor; a rollback moves a ref. [Its demo](demo/dynamic-apps/).

### Measurements

One run of `scripts/bench.sh` on one server (grove's machine: 4 cpus aarch64, 7720 MiB, container limit 3072 MiB), client and servers on the same machine: 2026-12-11T12:37:58Z,
grove at `afde0a4+`. Each part started on a fresh instance.
Medians; workerd's push is 1 run. Written from the run's `summary.md` by `scripts/bench-page.sh`.

| Operation | grove | Plain git |
|---|---|---|
| express: whole-repository push | 1.96 s | 0.97 s |
| express: clone, awake / after 45 s idle | 0.65 s / 0.81 s | 0.64 s |
| express: 10 clones at once | 3.36 s | 2.99 s |
| workerd: push | 12.5 s | 8.6 s |
| workerd: clone, awake / after 45 s idle | 6.5 s / 6.8 s | 6.4 s |
| workerd: container anon peak during the push | 561 MiB | 54 MiB |
| A session's small push, p50 | 149 ms | |
| Forks a second, 8 at once | 30 | |

workerd's figures need three limits raised for a test run. Cloudflare published 27 s for workerd's push, 8 s for its clone and
a 40 MB memory peak of unpublished scope. [docs/benchmarks.md](docs/benchmarks.md) gives the whole table, how each part started,
what each figure measures, and the command.

### Try it

The Artifacts server, from a checkout, with Docker or Podman and a git identity. Set `TOKEN` to the token `create` prints. The first clone is empty.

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

## Check it

```sh
scripts/build-addon.sh && scripts/build-addon.sh --counting && pnpm check
cargo fmt --check && cargo clippy --all-targets && cargo test
```

`pnpm check` runs strict TypeScript, Oxlint and the unit tests. The 32-bit build, the fuzzer and the end-to-end script are in [development.md](docs/development.md#checks).

## What it does not do

- A workspace's commit sends its files as base64 in one action message, so they come to at most about 24 MiB on Rivet. The client's `commit` refuses a larger one as a limit before it is sent.
- A workspace forks at most 16 deep, Rivet's limit. The 17th fork is refused, with no full copy to fall back on.
- A workspace's git URL is read-only, and its token is never rotated. To cut a reader off, fork the workspace and drop the old one.
- Actor actions are for trusted callers only. The engine's port must not be reachable from outside.
- The Artifacts server caps a push at 64 MiB and 50,000 objects by default, and a file at 32 MiB. Its memory during a large push is far above Cloudflare's published figure. grove has no `import()`, REST API, shallow clones, push over protocol v2, or quotas. Fetches reuse pushed deltas; grove computes no new ones. Cloudflare's service was measured once, on 2026-11-22. [Unconfirmed behavior](docs/design.md#not-confirmed-against-cloudflare) includes read errors, path handling and size refusals.
- A crash during garbage collection can hide reachable objects from reads by id until the next garbage collection after a wake. [Known limits](docs/design.md#known-limits).

## Read more

[Design and contract](docs/design.md) (invariants, storage, crash recovery, limits), [notes from building on Rivet](docs/rivet-notes.md) and [their repros](repros/README.md), [performance](docs/perf.md) and [benchmarks](docs/benchmarks.md) (every figure and its method), and [development](docs/development.md).

Independent project, with no affiliation with Rivet or Cloudflare. Written with coding agents under the author's direction.
