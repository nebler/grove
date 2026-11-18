# grove

A git server whose repositories live in actors. Each repository is one Rivet actor with its own
SQLite database, holding git's objects and refs; forking a repository is Rivet's copy-on-write
fork of that actor, so a fork takes a fraction of a second and copies nothing, whatever the
repository's size. (Rivet forks 16 deep; a fork deeper than that is a clone, which a repository over
one push's size, 64 MiB or 50,000 objects, is refused.) Real git clones, fetches and pushes over
smart HTTP; agents can also read and commit files through actions,
without git. The API is shaped like Cloudflare Artifacts (namespaces, repos, forks, tokens, its
limits and error codes). How it works, what it guarantees and where it stops:
[docs/design.md](docs/design.md). Not published.

## Quickstart

Needs Node 22 and pnpm. Without `RIVET_ENDPOINT`, RivetKit starts a local engine.

```sh
pnpm install
cd packages/rivet && npx tsx src/server.ts            # git on http://127.0.0.1:8787/<namespace>/<repo>.git
```

In a second terminal, from `packages/rivet`:

```sh
npx tsx scripts/api.ts demo create hello              # prints the remote and a write token
git -C ~/some-repo push http://x:<token>@127.0.0.1:8787/demo/hello.git main
npx tsx scripts/api.ts demo fork hello hello-fork     # prints the fork's remote and token
git clone http://x:<fork token>@127.0.0.1:8787/demo/hello-fork.git
npx tsx scripts/api.ts demo/hello-fork log main       # the file API: read, list, commit, log, diff
npx tsx scripts/api.ts demo/hello artifactsLog '{"limit":5}'   # Cloudflare's reads, in its shapes
```

## Packages

- `packages/store` (`grove-store`): a `Repository` on any SQL database. Git's objects and refs;
  every ref move compare-and-set and only onto a whole graph that passes `git fsck --strict`'s
  checks; files and history over them; packs in and out; gc. `gitHttp` serves git's smart HTTP for
  any host. Knows nothing of Rivet.
- `packages/artifacts` (`grove-artifacts`): Cloudflare Artifacts' rules: a `Namespace` on SQL
  (repos by incarnation id, the operations that make and delete them, tokens), the create, fork and
  delete flows over a `RepoHost`, Cloudflare's reads of a repo (`log`, `readCommit`, `readTree`,
  `readBlob`, `readFile`) over the store's, names, limits and error codes.
- `packages/rivet` (`grove-rivet`): the host. A repo actor per repository (Cloudflare's reads are
  its `artifacts*` actions) and a namespace actor per namespace (`info(name, id)`), `branchMoved` events for every ref change, gc on a schedule, and a front door that maps
  `/<namespace>/<repo>.git` to the repo's actor.
- OpenOrange's `env.ARTIFACTS` binding is the other host, on Durable Objects (branch
  `feat/artifacts-binding` of OpenOrange).
- `packages/releases` (`grove-releases`): releases of apps made with Rivet's Dynamic Apps, on the
  store's direct calls alone. See "Releases".

## Releases

`grove-releases` is a release store for Rivet's Dynamic Apps (`@rivet-dev/dynamic-apps-core`
0.3.2): its three hooks keep every deploy, with the source it was built from, and serve one.
On top: history, what changed between two releases, rollback (one ref move) and remix (Rivet's fork
of the app's actor, 121 ms; the remix serves at once, without a build). On Rivet each app is one
`app` actor, apart from the Artifacts API. An artifact is at most 10 MiB, and a remix more than 16
deep is refused. How it works: [docs/design.md](docs/design.md), "Releases". A demo with the real
package, a server and a timed script: [demo/dynamic-apps](demo/dynamic-apps).

## Measured against plain git

expressjs/express (6,186 commits, 32,576 objects, a 9.9 MiB pack), grove beside `git http-backend`
on the same machine: the VPS, 4 vCPU arm64, 8 GB. Medians of 5 runs (3 for the asleep and the
concurrent clones), by `scripts/perf.sh`; details and where grove's time goes: [docs/perf.md](docs/perf.md).

| | grove | plain git | grove / git |
|---|---|---|---|
| push, whole repository | 11.4 s | 1.01 s | 11x |
| push, one small commit | 143 ms | 78 ms | 1.8x |
| clone, actor awake | 4.2 s | 0.67 s | 6.3x |
| clone, actor asleep (after 45 s idle) | 11.6 s | 0.67 s (no such state) | 17x |
| fetch of one new commit | 163 ms | 72 ms | 2.3x |
| ls-remote | 99 ms | 48 ms | 2.1x |
| 10 clones at once | 28.7 s | 3.1 s | 9.4x |
| 10 clones at once: peak memory | 1,378 MiB | 21 MiB | 66x |
| fork (the server's time) | 156 ms | none | |
| disk a repository takes (logical) | 56 MiB | 10 MiB | 5.6x |

Measured at `15223ed` (2026-11-18), on an instance of its own with its own engine (1,500 MiB);
1-minute load during the run 0.55 to 4.8, median 1.9. That run's machine was slower than the one
before (plain git 5 to 18% slower too); docs/perf.md has both, with each run's range.

## Checks

- `pnpm check`: strict `tsc`, Oxlint with the vendored [anti-slop](https://github.com/dmmulroy/anti-slop)
  rules (`tools/oxlint/`, turned-off rules and why in `oxlint.config.ts`), and the unit tests, with
  real git as the oracle (`git fsck --strict` judges every hostile object, name and tree).
- `scripts/e2e.sh`: the end-to-end suite, real git and curl against a running instance, crash tests
  included (a push stopped at a hook, the server killed). On a server with Podman:
  `scripts/selfhost.sh` once (a `rivetdev/engine` control plane on localhost), then
  `SELFHOST=1 scripts/dev.sh` (syncs the code and starts grove as a node), then
  `ssh <server> 'cd /root/grove && SELFHOST=1 BIG=1 bash scripts/e2e.sh'` (`BIG=1` adds
  expressjs/express, `MANY=1` 30 repos at once). The last run: [e2e-result.txt](e2e-result.txt).
- `scripts/perf.sh`: the table above, on an isolated instance (see docs/perf.md, "Rerun").
