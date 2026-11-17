# grove (prototype)

Git repositories as Rivet actors, with an API shaped like Cloudflare Artifacts.
Prototype: built 2026-11-16 to prove the design end to end. Not published.

Four packages ([docs/store-design.md](docs/store-design.md)), a pnpm workspace. What they promise,
and the test behind each promise: [docs/guarantees.md](docs/guarantees.md).

- `packages/store` (`grove-store`): the primitive. A `Repository` on any SQL database: git's objects
  (compressed) and refs, every ref move compare-and-set and only onto a whole graph that passes
  `git fsck --strict`'s checks; files (`read`, `stat`, `list`, `commit`) and
  history (`log`, `diff`, `readCommit`, `readTree`, `readBlob`) over them; packs in (`receive`) and out
  (`send`, with the deltas pushes brought; only what refs reach); `gc` of what no ref or reader reaches; a page-by-page copy. `gitHttp`
  serves git's smart HTTP (fetch over protocol v2 with negotiation, v1 for old clients; push over v1)
  for any host. `format/`: git's formats as pure functions. Knows nothing of Rivet.
- `packages/artifacts` (`grove-artifacts`): Cloudflare Artifacts' rules: a `Namespace` on SQL (repos
  by incarnation id, the operations that make and delete them, tokens), the create / fork (a copy past
  a host's fork depth) / delete flows over a `RepoHost`, names, limits and error codes.
- `packages/rivet` (`grove-rivet`): the host. One repo incarnation = one actor, one namespace = one actor, wired to
  the two packages; `branchMoved` events for every ref change (commits, pushes, `updateRefs`); gc on a
  schedule whenever the repository says it may hold objects no ref reaches (`needsGc`); a front door
  that maps `http://host:8787/<ns>/<repo>.git` to the repo's actor, and makes no actor itself.
- OpenOrange's binding (`env.ARTIFACTS`) is the other host: thin Durable Objects over the store and
  artifacts packages, in OpenOrange's branch `feat/artifacts-binding`; its runtime build bundles them.

Run on the VPS, self-hosted: `scripts/selfhost.sh` once (a `rivetdev/engine` control plane in Podman,
port 6420 on localhost, token kept on the server), then `SELFHOST=1 scripts/dev.sh` (grove joins as a node),
then `scripts/dev.sh sh 'BIG=1 bash scripts/e2e.sh'`. grove's own log lines are logfmt on stdout (`GROVE_LOG_LEVEL=warn` for fewer). Without `SELFHOST=1`, RivetKit starts its own engine.
`MANY=1` adds 30 repos pushed to and cloned at once. A run deletes every repo it made. A second, isolated instance (own network
namespace and engine, only its front door published): `GROVE_CONTAINER=grove-hard GROVE_DIR=/root/grove-hard
GROVE_PORT=8788 scripts/dev.sh`. Latest result: `e2e-result.txt` (106 checks with `SELFHOST=1 BIG=1`, real git CLI and curl, on the self-hosted main
instance, 2026-11-17). Unit tests: `pnpm check` (72, real git as the oracle, `git fsck --strict` the judge of hostile objects; the lifecycle races forced with a paused host).

Checks: `pnpm check` (strict `tsc`, Oxlint, unit tests). Lint rules: Oxlint with
[anti-slop](https://github.com/dmmulroy/anti-slop) by Dillon Mulroy (MIT), vendored in
`tools/oxlint/anti-slop/`; rules turned off, and why, are in `oxlint.config.ts`.

## Measured (VPS, 4 vCPU arm64, 2026-11-17), expressjs/express: 6,186 commits, 32,576 objects

| | |
|---|---|
| push | 20-21 s: storing 15.5 s, then the walk that checks the graph is whole before the ref moves (was 12-17 s; the quarantine trigger costs ~5 s of the storing, measured A/B) |
| clone, actor awake | 4.0-4.1 s (was 55 s before negotiation, compressed storage and the hex read) |
| clone, actor asleep | 12.4 s |
| pack a clone receives | 9.5 MiB, 18,552 objects as deltas (was 53.4 MiB, all whole; the source repo's own pack is 9.9 MiB) |
| fetch of one new commit | 1 object sent |
| fork | 125-160 ms (a small repo: ~50 ms); 88-110 ms when last measured, 131 ms already before the lifecycle changes, so the drift is the node's, not the code's |
| gc (marks all 32,577, deletes none) | 2.5 s |
| grove process after a push | ~300-400 MB (the container, with the engine and file cache, ~1 GB) |

Deltas: an object pushed as a delta keeps that delta beside its whole copy (`deltas` table) and is sent
as one when its base is in the pack (ofs-delta) or, in a thin pack, on the client; chains are cut at
depth 50. Objects that never arrived as deltas (the file API's, or pushed whole) are sent whole: grove
computes no deltas of its own.

## Limits (Cloudflare Artifacts')

| | |
|---|---|
| one push | 64 MiB of data, 50,000 objects: refused before anything is stored, git shows `unpack <reason>` and `ng <ref> <reason>` |
| one file | 32 MiB (in a push, and in the file API's `commit`) |
| repo name | a letter or digit, then letters, digits, `.`, `_`, `-`; at most 63 |
| errors | the namespace API sends Cloudflare's numeric code as `metadata.code` beside the string `code`: INVALID_INPUT 10100, INVALID_REPO_NAME 10101, INVALID_TTL 10103, NOT_FOUND 10200, ALREADY_EXISTS 10201, FORK_IN_PROGRESS 10303, INTERNAL_ERROR 10400 |
| what a request may cost | a fetch's body 8 MiB (and again gunzipped), a push's 64 MiB; each pack entry inflated only up to the size its header claims; delta bases held at once 256 MiB; a pack's objects and deltas 1 GiB inflated in all; deltas resolved in linear time in any order. Over: refused, nothing stored |
| fork depth | Rivet refuses a fork of an actor 16 forks deep (`fork_too_deep`); grove then copies (`mode: "copy"`, 4 MiB pages, resumable), and the copy starts a new chain |

Garbage: the repository keeps a `gcNeeded` mark on disk whenever it may hold objects no ref reaches (a
refused, failed or killed push, a push that brought more than its refs reach, a branch deleted or moved
off its history, a fork's dropped branches); the host asks `needsGc()` on start and after each write and
schedules `gc` (`GROVE_GC_DELAY_MS`, 10 min, a second for a fork; OpenOrange: a durable alarm,
`ORANGE_ARTIFACTS_GC_DELAY_MS`). gc waits for pushes and copies under way, keeps what fetches and copies
under way pinned, and each delete transaction (at most 500 rows, 32 MiB) deletes nothing if a ref moved or
a pin was made since marking (a generation in the database, `gc.ts`).

## Memory with many repos awake (`MANY=1`: 30 repos, express's first 1,279 then 2,279 commits each)

| grove's process | RivetKit's SQLite defaults | 1,024-page VFS cache (`dev.sh` default) | `GROVE_LOW_MEMORY=1` |
|---|---|---|---|
| 30 awake, after pushes and clones | ~900-970 MB | ~600-680 MB | ~380-420 MB |
| the same 30, asleep | ~440 MB | ~200 MB | ~170 MB |
| first clone of express after its push | 4.2 s | 4.2 s | 6.4-7.2 s |

It doesn't grow with more requests (four rounds of 30 clones stay level) and is given back when actors
sleep (30 s idle). What an awake repo holds is RivetKit's native SQLite page caches, which a clone fills
with the repo's whole database; the JS heap stays at 60-100 MiB. The settings are undocumented
RivetKit 3.1.1 environment variables (names from its native module; see `scripts/dev.sh`): RivetKit 3.1.1 has
no documented option for them (its `sqlite` option only picks the backend), so the first repo that wakes checks
the page cache's size RivetKit reports and warns if the setting was ignored. The embedded
engine grew to ~1.1-1.3 GB in the same test (~900 MB idle); in production that's the control plane's
process, not grove's. With RivetKit's defaults, 30 busy repos hold the 2 GiB container at its cap.

Two RivetKit 3.1.1 behaviours worked around here, worth reporting upstream:
- a BLOB column comes back as a JS array of numbers: slow and large. `hex(z)` in the SQL avoids it.
- Rivet's gateway reads `Authorization` as its own token, so git's credentials travel as `x-grove-authorization`.

## Not in the prototype

Protocol v2 for push (git doesn't use it); deltas grove computes itself (for objects that arrived
whole); checks of what a `.gitmodules` file says (git's fsck checks its URLs and paths; grove only that it
is a file); Cloudflare's 1 MiB of ref updates per push and 100,000 entries per folder; per-repo storage
quotas; Cloudflare's `import()`; published packages (OpenOrange bundles grove's source at build
time); migrating data from before 2026-11-17 (repos were addressed by name then).
