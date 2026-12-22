# Development and checks

The direct Node workflow and check instructions previously in the README.

## Run directly with Node

Needs Node 22, 23 or 24 (`node:sqlite` backs the tests; the store's queries use plain `?` parameters, since Node 23's `node:sqlite` mishandles a numbered one used twice), pnpm and Rust (`cargo`). The store's tests pass on Node 22.23.5, 23.11.1 and 24.22.0, and its stored-pack tests on 23.10.0; the server image is Node 22. `statements.test.ts` asks `node:sqlite` for each declared statement's columns (`StatementSync.columns`), which Node 22.16 and 23.11 have and 23.10 has not. Build the Rust Node addon first; without `RIVET_ENDPOINT`, RivetKit starts a local engine.

```sh
pnpm install
scripts/build-addon.sh
cd packages/rivet && node --require tsx/preflight --import tsx src/server.ts  # git on http://localhost:8787/<namespace>/<repo>.git
```

The workspace demo uses `startWorkspaces(endpoint, port, host)` from `grove-rivet/start`. It registers only the workspace actor and opens its read-only git route. Use `createClient<WorkspaceRegistry>(grove.engine)` with its result. Both startup functions return the same `Grove` handle.

`src/server.ts` runs `startGrove(endpoint, port, host)` from `grove-rivet/start`. It starts grove's registry on the engine `endpoint` names (with none, outside production, on the local engine RivetKit spawns), waits until the registry has registered, listens for git on `host:port`, and gives the registry, its client and the git front door that one engine; if the registry does not become ready or the port is taken, it shuts down what it started and rejects, and `close()` frees the port and shuts the registry down, stopping a local engine. RivetKit also acts on its own in three ways `startGrove` cannot prevent: when its serve fails (an engine that answers `/health` but refuses the node pool, say) it calls `process.exit(1)`, sometimes before `startGrove` settles; on SIGINT and SIGTERM it drains and ends the process; and after its registry shuts down, the process can stay alive, for seconds or until killed ([notes](rivet-notes.md#a-failed-serve-ends-the-process)).

`GROVE_REQUEST_MEMORY_MIB` sets the process-wide request admission budget (`packages/store/src/admission.ts`, `packages/rivet/src/admission.ts`); it defaults to `3072` (3 GiB) for direct Node starts. With the standard limits the minimum is 884 MiB.

`scripts/dev.sh` sets `GROVE_REQUEST_MEMORY_MIB=1152` by default for both `start` and `restart`. This leaves 896 MiB of the default 2 GiB container for Node, the engine and caches. The benchmark limits need at least 1,098 MiB of request budget. If you change `GROVE_MEMORY`, set `GROVE_REQUEST_MEMORY_MIB` separately in whole MiB to leave room for that overhead.

In a second terminal, from `packages/rivet`:

```sh
npx tsx scripts/api.ts demo create hello              # prints the remote and a write token
git -C ~/some-repo push http://x:<token>@localhost:8787/demo/hello.git main
npx tsx scripts/api.ts demo fork hello hello-fork     # prints the fork's remote and token
git clone http://x:<fork token>@localhost:8787/demo/hello-fork.git
npx tsx scripts/api.ts demo/hello-fork log main       # the file API: read, list, commit, log, diff
npx tsx scripts/api.ts demo/hello artifactsLog '{"limit":5}'   # Cloudflare's reads, in its shapes
```

## Memory settings

`GROVE_LOW_MEMORY` takes one value. The modes are mutually exclusive.
In particular, `1` changes SQLite settings only. On Linux the embedded
engine automatically uses two allocator arenas when Node sees at most
four CPUs. On larger Linux hosts, choose `engine` to try the same policy.
[Check clone latency on your workload](clone-memory.md) before keeping it.

| `GROVE_LOW_MEMORY` | Embedded engine on Linux above four CPUs | SQLite overrides added by `scripts/dev.sh` |
| --- | --- | --- |
| Unset or `0` | Keep allocator defaults | None beyond the usual 1,024 VFS pages |
| `engine` | Two arenas, 500 ms dirty decay, zero muzzy decay | Same as unset |
| `pager` | Same as unset | 48 MiB process pager budget |
| `1` | Same as unset | 32 MiB process pager budget, 1 MiB per database, 1 s staging lifetime |

A direct Node start reads `engine`. The two SQLite modes require
`scripts/dev.sh`, which also handles `engine`. `scripts/bench-server.sh`
forwards the choice. To combine the 48 MiB pager with two arenas on a
larger host, set `GROVE_LOW_MEMORY=pager` and pass
`GROVE_ENV='-e _RJEM_MALLOC_CONF=dirty_decay_ms:500,muzzy_decay_ms:0,narenas:2'`
to `scripts/dev.sh`.

An existing `_RJEM_MALLOC_CONF` in the server environment wins, even
when empty. `GROVE_ENGINE_DEFAULTS=1` skips Grove's allocator and block
cache settings. It leaves operator settings intact. A server connecting
to an external engine cannot tune it. `GROVE_SQLITE_DEFAULTS=1` removes
the SQLite overrides from `scripts/dev.sh`, including the VFS setting.

The [seven startup checks](clone-memory.md#verify-the-startup-option)
record what the engine inherited after a push.

## Browser demo

The [fork replay](https://nebler.github.io/grove/) is a static copy of one run of the
[workspace demo](../demo/workspace/README.md). Open `demo/replay/index.html` locally.
To check a download, clone its bundle into an empty directory, run `git fsck --full --strict`
there and compare `git log --oneline` with the three fork commits and the shared tip in the replay.

GitHub Pages serves the root of `gh-pages`. To publish a reviewed revision from the repository root,
use `git subtree push --prefix=demo/replay origin gh-pages`. Only the replay directory goes on that branch.

## The Rust format layer in the store

grove's git format parsing, strict fsck checks, smart HTTP wire framing, pack ingestion, and graph walks live in the Rust crate `crates/format` (the core), called through its Node addon `crates/format-napi`.

`packages/store/src/format/addon.ts` is the only module in `packages/store/src` that imports `grove-format-napi`, and `grove-git` (`packages/git`) does not import it: its smart HTTP reaches the request parsers and writers of `format/requests.ts` through the store's `grove-store/transport` entry. If the addon is missing or cannot load, starting fails at once with one line naming `scripts/build-addon.sh`.

| What | Module | Addon entry |
| --- | --- | --- |
| Hashing and `.git` name checks | `format/addon.ts` | `hashObject`, `isDotGit` |
| A published tag's target (`db.ts`'s `publishedTagTargets`) | `format/addon.ts` | `tagTarget` |
| A push's reading of its pack | `format/ingest.ts` | `PackStream` |
| A stored delta applied to its base (`packs.ts`'s `PackReader`) | `format/addon.ts` | `applyDelta` |
| Push commands, v2 and v0/v1 fetches, ref names, advertisement, pkt-lines, side-band | `format/requests.ts` | `readPush`, `readFetchV2`, `readFetchV1`, `refsWanted`, `validRefName`, `advertisement`, `pkt`, `sideband`, `FLUSH`, `DELIM` |
| A fetch's want/have walk | `format/reached.ts` | `ReachWalk` (`history`) |
| gc's marking of what it keeps | `format/marked.ts` | `ReachWalk` (`everything`) and `mark` |
| A push's check before its refs move | `format/checked.ts` | `CheckWalk` |
| A fetch's choice of what to send and its pack's plan | `format/selected.ts` | `SelectWalk` and `PlanWalk` |

A small set of TypeScript helpers remains under `packages/store/src/format/` for work the addon does not expose:

- `objects.ts`: `rawEntries`, `encodeTree`, `parseCommit`, `encodeCommit` (used by the file API; its commit reader reads commits the core's strict one refuses).
- `pack.ts` and `pack-write.ts`: pack entry constants/types and `packStream` (streaming packs out on fetch).
- `zlib.ts`: `compress` and `decompress` (used by storage and walk drivers).
- `bundle.ts`: `bundleHead` and `parseBundle` (used for clone-based forks past Rivet's fork depth).

The push check supplies validated parent IDs when a commit leaves quarantine. The store charges for the index rows before it publishes the commit. Selection uses the index to page through history. A legacy backfill reads published commits in bounded runs and parses their parent IDs in Rust.

### Building the addon

A checkout runs whatever addon is beside it. Nothing checks that it was built from the crates as they are. After a change under `crates/`, build it again (`scripts/dev.sh` always does, on the server).

- `scripts/build-addon.sh [--release]` builds the addon with `cargo` alone (no Node needed) and copies it to `crates/format-napi/grove-format.node`, where its loader finds it. `pnpm --filter grove-format-napi build` runs it. It removes the previous `.node` file before copying because macOS kills a process that loads a signed dynamic library overwritten in place.
- `scripts/build-addon.sh --counting` builds a debug addon with feature `counting`, whose Rust allocations are counted, to `crates/format-napi/grove-format-counting.node`. It is for one test (`crates/format-napi/test/allocations.test.ts`). It leaves the ordinary addon as it is. `cargo clippy -p grove-format-napi --all-targets --features counting` lints it.
- The `.node` files are not committed.
- On the server, `scripts/dev.sh` builds the release addon in a `rust:1.99.1-slim-bookworm` container (matching `node:22-bookworm-slim`'s glibc, with `RUSTUP_TOOLCHAIN=1.99.1` so rustup skips extra targets) before restarting grove, and excludes `target` and `*.node` from `rsync` so local builds never overwrite the server's cache.

### Addon wire formats and safety contracts

Data crossing `crates/format-napi` uses packed `Uint8Array` buffers so Rust never iterates JavaScript arrays of strings:

- **Packed IDs:** 40 lowercase ASCII hex digits per object ID, concatenated with no separator.
- **Walk answers (`ReachWalk`, `CheckWalk`, `SelectWalk`):** each record starts with a 40-byte hex ID and a 1-byte tag: `m` (missing), `s` (budget spent; `ReachWalk` only), `b` (unread blob; `ReachWalk` and `CheckWalk`), `u` + 1-byte type (`c`/`r`/`t`/`b`, unread typed object; `SelectWalk`), `w` + 1-byte type (known whole out of quarantine; `CheckWalk`), or `c`/`r`/`t` followed by an 8-byte little-endian body length and raw inflated body bytes. The entire buffer is validated before any answer is delivered to the core.
- **Stored objects (`ReachWalk.mark`) and special files (`CheckWalk.specials`):** 41-byte records — 40-byte hex ID plus 1-byte object type (`c`/`r`/`t`/`b`) or special-file kind (`m` for `.gitmodules`, `a` for `.gitattributes`).
- **Pairs (`CheckWalk.parents`, `PlanWalk.answer`):** Two 40-byte hex IDs per record. `PlanWalk.answer` uses 40 ASCII `0` bytes for no base. In `CheckWalk.parents`, a root commit pairs with itself.
- **Pack entries (`PlanWalk.entries`):** The same ID and base pair, followed by ASCII `1` if another entry uses this object as its base or `0` otherwise.
- **Advertisements and ref matching (`advertisement`, `refsWanted`):** `head` is a 40-byte hex ID (40 zeros if unborn) followed by the UTF-8 symref target; `refs` is a sequence of `oid` (40 hex) + `peeled` (40 hex, zeros if none) + ref name + NUL; `names` for `refsWanted` is NUL-terminated ref names, returning 1 byte (`1`/`0`) per name.
- **Tag targets (`tagTarget`):** reads the first 64 inflated bytes of a stored tag stream; returns the 40-hex target OID, `null` if the tag's first two lines name no object and type, or `"more"` if `isPrefixOnly` is true and the prefix ended before those two lines.
- **Safety and N-API invariants:**
  - The loader reads `limits` and `bound` into plain objects before it checks the bounds of any byte view. An options getter can resize or detach the buffer. The addon converts the options before borrowing the bytes.
  - `with_borrowed_bytes` and `with_two_borrowed_bytes` bound their return value by `T: Send` to exclude V8 handles (`JsObject`, `JsString`), but `napi::Error` is itself `Send`, so keeping JavaScript from running while bytes are borrowed is enforced by code review rather than that bound alone. Both helpers read through `JsTypedArray` rather than napi-rs's `Uint8Array` wrapper because `Uint8Array` allocates an `Arc` per argument.
  - `PlanWalk` has no constructor and is returned only by `SelectWalk.plan(thin)` because napi-rs 2 unwraps class arguments without verifying their runtime class.
  - `crates/format-napi/index.js` guards every byte-taking export with `types.isSharedArrayBuffer` (rejecting shared buffers with `napi.shared_buffer`) and `TypedArray.prototype.keys` (bound directly as an intrinsic so the bounds check runs none of the caller's code) on `Uint8Array` views (rejecting views left out of bounds by a buffer resize, which Node 26 reports to N-API with the same offset and length as an empty view so their bytes would otherwise be read as empty).
  - `catching_panics` wraps `build_js_error` in a second `catch_unwind` and falls back to `Status::PendingException`: in a debug build, if a hostile `Object.prototype.code` setter throws while constructing the panic error, napi-rs's `debug_assert!` on `napi_create_error` panics; returning `PendingException` lets V8 preserve the setter's exception without asking napi-rs's generated glue to build another error (which would panic again outside any catch). If such a setter throws during argument conversion before `catching_panics` runs, napi-rs's debug assertion aborts a debug build (release returns `PendingException`).
  - Every `Vec<u8>` the addon hands to JavaScript via `into_js_uint8_array` is copied into an `ArrayBuffer` V8 allocates, and freed as the call returns: V8 frees such a buffer when it collects it, where a vector moved across as an external buffer waited for a finalizer Node runs from the event loop and cost about five small allocations beside its bytes (docs/perf.md, 2026-12-08). A `PackStream` batch's commit, tree and tag bytes are copied into one such buffer, and each object's `data` is a view of it.
  - **Addon allocations outside the core** (checked by `crates/format-napi/test/allocations.test.ts` under `--counting`): a `Vec<u8>` handed over allocates nothing in Rust; retained handles allocate a box, finalizer cell, and instance-map entry until collected; request readers allocate C strings for `Bound` field names and the service name plus fallibly reserved command, ref, and flag vectors; object IDs and static type names allocate no Rust heap strings.

### Addon handles

Each retained handle (`PackStream`, `ReachWalk`, `CheckWalk`, `SelectWalk`, `PlanWalk`) is in one of three states: open, poisoned, or closed (`close()` frees it immediately; a later call throws `napi.closed`, except `PackStream.charged()`). Methods hold a `RefCell` borrow for their full duration so re-entrant calls (e.g. from a getter or setter) throw `napi.busy` without changing state. A panic inside a core call poisons the handle, and so does a step's output that the core has already given up and that could not be handed to JavaScript, so subsequent calls throw `napi.poisoned` (closing a poisoned handle still succeeds). If a selection or plan cannot pack the batch after the core advances, the addon reports the allocation failure and poisons the handle. A failure to copy a batch that the addon still holds leaves the handle open.

Walk handles are driven one `step(maxIds)` at a time: `ReachWalk` returns packed IDs to look up (`answer()`), `"wait"` (until outstanding IDs are answered), or `"done"` (`reached()`/`mark()`); `CheckWalk` takes `root()` and steps through packed IDs, `"wait"`, `"special"` (`specials()`, then `kept()` or `judge()` for each special file), and `"settled"` (`refusal()`, `checked()`, `parentCount()`, `parents()`, `reached()`); `SelectWalk` returns a lookup name (`"look"`, `"expand"`, `"commits"`, `"trees"`, `"tags"` with `ids()`, or `"tagRefs"` with `page()`), `"wait"`, or `"done"` (transferring ownership to `plan(thin)`); `PlanWalk` returns `"bases"` (`ids()` + `answer()`), `"wait"`, `"send"` (`entries()`), or `"done"`. Calling result queries out of order throws `walk.unsettled` (`CheckWalk`) or `walk.unfinished` (`ReachWalk`/`SelectWalk`), and driving any walk after a fatal walk error throws `walk.broken`. A step's batch (`ids()`, `entries()`) lasts until the next step: read without an argument it is copied and can be read again; read with `true` the handle gives up its vector, saving one Rust copy. Both forms copy the bytes into JavaScript memory.

## Checks

On pull requests and pushes to `main`, [Node CI](../.github/workflows/node.yml) uses Node 22 on
Ubuntu 24.04. It installs from the frozen lockfile, checks the separate Dynamic Apps demo against
its npm lockfile and the local package entries, builds both addons, runs `pnpm check` and runs
the workspace demo tests against a local engine. A separate job requires the original RivetKit
adapter to fail the retention test with all 100 source buffers reachable. It then runs the full
adapter suite on a temporary copy with the proposed patch.

Node CI builds Git 2.53.0 for the [request comparison](../packages/git/test/request-differences.test.ts).
When a push names one destination twice, grove and Git 2.53 refuse every command in the batch.
Git 2.50.1 accepted the first creation. The comparison allows that older answer only for the
specific repeated command in the shallow-push sample on older versions of Git. A separate
test requires grove to leave all the branches untouched whichever Git runs the suite.

For changes to the crates, workspace manifests, Rust toolchain, Cargo configuration or the
[Rust workflow](../.github/workflows/rust.yml), CI also checks formatting and both Clippy builds,
runs the native tests, builds every format test for 32 bits and runs the Git-independent subset
under Wasmtime. Pull requests also run all six fuzz targets for 30 seconds each. Both workflows
can run manually, including the fuzz job in the Rust workflow.

- **`pnpm verify:workspace`** runs four tests from [workspace-engine.test.ts](../packages/rivet/test/workspace-engine.test.ts) with a temporary local engine. The rewind test checks both branches before and after a rejected move. The fork test edits the same file independently on each side. The restart test checks branches, bytes and tokens on disk after the process exits. The clone test compares both histories to commits made by git and runs `git fsck --full --strict` on both clones. Warnings about a stale tip, a taken branch or a duplicate actor key come from deliberate conflict cases.

- **`pnpm test`** runs all TypeScript tests in the root suite. Node runs separate files in parallel.
  - `pnpm test:fast` runs everything except the workspace engine and benchmark script tests. `pnpm check:fast` runs typechecking and lint first.
  - The workspace engine tests keep the engine's storage in a temporary directory named after their process. A run killed before it cleans up leaves that directory behind, up to a few hundred MB; the next run removes every one whose process has exited.
  - `pnpm test:slow` runs the other files, named `workspace-engine*.test.ts` and `bench-scripts*.test.ts`. Each file uses its own temporary directory and ports. A crash test reopens the same storage after restarting its engine.

  Rivet also listens one and ten ports above its configured port. [The test helper](../packages/rivet/test/engine-port.ts) checks all three ports and holds a fourth in the same block for the life of the worker, so another test cannot claim the block during a restart.

- **`pnpm check`:** strict TypeScript, Oxlint with the vendored [anti-slop](https://github.com/dmmulroy/anti-slop) rules, and unit tests. Requires the addon (`scripts/build-addon.sh`).
  - `tools/oxlint/` and `oxlint.config.ts` record the rules and exceptions.
  - `pnpm lint` runs Oxlint on two threads: on a 12-core machine that is faster than its default of one thread per core and leaves the other cores to tests that agents run at the same time.
  - Real git is the oracle for hostile objects, names and trees. The `git` on the path must be recent: the suite passes with git 2.47.3 (Debian trixie) and 2.50.1 (macOS), and fails with 2.39 (Debian bookworm), whose fsck lacks rules the checks follow and which cannot keep refs in a table.
  - Two real-engine tests send `SIGKILL` inside a commit and a rewind, then reopen the same storage and check the branches and file contents. A third interrupts a streamed push, checks the quarantined chunks before and after scheduled gc, and retries with Git. Three others interrupt publication of a push, deletion of dead pack entries and the swap of packs during a repack. They verify the recovered state and clone with Git. Run all six with `pnpm exec tsx --test --test-name-pattern=SIGKILL 'packages/rivet/test/workspace-engine-crash-*.test.ts'`.
  - The unit tests include the addon interface suite (`test/bindings`) and `crates/format-napi/test`. The allocation count test (`crates/format-napi/test/allocations.test.ts`) skips until `scripts/build-addon.sh --counting` has built its addon.
  - `pnpm --filter grove-format-napi test` runs `test/bindings` and `crates/format-napi/test` alone.
- **`cargo test`:** the Rust crates. [What the core, `crates/format`, holds](#what-the-core-holds) is listed below. The core's tests run real git as the oracle. Four regression vector fixtures in `crates/format/tests/` (`git-deltas.bin`, `check-vectors.bin`, `connect-vectors.bin`, `select-vectors.bin`) are frozen fixtures kept as checked-in binary files and replayed directly by their tests. The 74 cases in `select-vectors.bin` have two kinds of expectations. A byte of 0 after the input identifies the 42 unchanged TypeScript recordings with exact order, plan, counts and lookups. A 1 identifies 32 cases with two sorted sets of ids from git, the pack from `git pack-objects --revs --sparse` (with `--include-tag` when requested) and `git rev-list --objects` of the haves. `walk_select_git.rs` checks both sets against git on every native run. `select_vectors.rs` checks the selection and planned ids against the pack plus three explicit ids from the old recordings that grove also sends in seeded 34 and 49.
  - `crates/format-alloc-tests` refuses allocations on request, through the one `unsafe` in grove's Rust, its `GlobalAlloc`. It is sound because every allocation it makes is the system allocator's, with the layout it was asked for, or none (a null pointer, which `alloc` may return to say it failed), and every deallocation goes back to the system allocator with the layout it was made with; the default `realloc` and `alloc_zeroed` call `alloc`, so they are refused alike. Its counts add with `wrapping_add`: an allocator must not panic, and a count that wrapped would fail its test, not the process.
- **32 bits and the lints:**
  - `cargo fmt --check` checks formatting across all crates.
  - `cargo clippy --all-targets` holds the crates to the lints in `Cargo.toml`. `crates/format/clippy.toml` bans `to_vec` and `to_owned` but not `Clone::clone`, which clippy would report inside every `#[derive(Clone)]`; tests may unwrap, panic and index, and each test file allows arithmetic, casts, asserts and printing at its top.
  - `cargo check --target wasm32-wasip1 -p grove-format` and `cargo build --tests --target wasm32-wasip1 -p grove-format` check that the core and its tests build on 32-bit `usize` (`cargo check` alone misses constants that overflow a 32-bit `usize`).
  - `cargo test --target wasm32-wasip1 -p grove-format --lib --test git_deltas --test errors --test pack_crafted --test checks_crafted --test check_vectors --test ingest_crafted --test walk_ids --test walk_crafted --test walk_check --test connect_vectors --test walk_select --test walk_plan --test select_vectors`: runs the Rust tests that need no git under [wasmtime](https://wasmtime.dev) on 32-bit `usize`.
- **`crates/format/fuzz/fuzz.sh [stream|parsers|checks|reach|check|select|all] [seconds]`:** fuzzes each target in turn for 30 seconds, or the one named for the seconds given. The fuzz crate is its own workspace, outside `cargo test`, and builds its release profile with overflow checks, so a wrapped sum is a panic the fuzzer finds. It needs `cargo-fuzz` and the nightly toolchain the script names. A crash it saves becomes a test before it is fixed. The targets:
  - `stream` feeds the pack stream packs real git made, mutated, in pieces of 1, 7 or 4,096 bytes or whole, with a cache of 0, 1 KiB, 64 KiB or 256 KiB and a batch budget it chooses, answering read-backs from what it fed and bases from its choice. It checks that each object's entry lies in the pack and a body hashes to its id, that a batch keeps to its budget, that the cache never holds more than its budget, and that the pieces hand on what the whole pack does and end alike.
  - `parsers` feeds deltas, pkt-lines, commits, tags, trees and zlib raw bytes.
  - `checks` feeds the object checks and the request parsers raw bytes. It checks that an accepted tree is sorted and an accepted ref name clean.
  - `reach` drives `walk::Reach` with chosen answers or drives gc over a synthetic store, checking verdicts against a reference traversal.
  - `select` drives `walk::Select` and `walk::Plan` over synthetic stores against a reference traversal, or with chosen answers and pages to check error handling and invariants.
- **`cargo deny check advisories`:** checks the crates in `Cargo.lock` against the RustSec advisory database (`deny.toml`). Run it when the lock file changes and before a release.
- **`scripts/e2e.sh`:** real git and curl against a running instance, including a push stopped at a hook and a server killed during it. The [archived run](../e2e-result.txt) covers `a9f8032` on Linux arm64 on 2026-11-18. Rerun the script to check another revision.
- **On a server, with Podman:** set `GROVE_HOST` for SSH and run `scripts/selfhost.sh` once, then `SELFHOST=1 scripts/dev.sh` (which builds the release addon in a Rust container before starting grove). Run `SELFHOST=1 BIG=1 bash scripts/e2e.sh` from that checkout on the server (`BIG=1` adds expressjs/express; `MANY=1` adds 30 repositories at once).
- **`scripts/perf.sh`:** compares an isolated instance with plain git. See [the method and rerun instructions](perf.md). Its `profile` mode stops `perf record` with an interrupt, which perf re-raises as it exits: exit 130 is a recording that finished (perf 6.1, measured), and any other failure is a failed step though the data file has bytes in it.
- [Paired pushes and clones](perf.md#paired-git-runs-and-memory-after-a-push-2026-12-12) use `scripts/perf/push-clone.py` to alternate between Grove and plain Git on one machine. Use `--profile` to sample memory for twelve seconds before the first clone.
- To compare [engine memory](perf.md#embedded-engine-memory-after-a-push-2026-12-12), alternate `sql` and `engine`. Both use the current store. Only `engine` also mounts the current Rivet startup code. On Linux with at most four available CPUs, set `_RJEM_MALLOC_CONF` to an empty string in the server environment to keep jemalloc defaults while retaining the 32 MiB block cache.
- See [memory settings](#memory-settings) for the embedded engine and SQLite choices and [clone measurements](clone-memory.md) for their limits.
- **`scripts/bench.sh`:** runs perf.sh, `scripts/sessions.sh` and the workerd-sized run against a quickstart or dev.sh grove, with one summary. See [the benchmarks](benchmarks.md).
- **`scripts/bench-page.sh <results directory>`:** writes the figures of [the benchmarks](benchmarks.md) and the README's measurements from a whole run's `summary.md`, so no figure on the page is copied by hand.
  The benchmark scripts share `scripts/bench-lib.sh` and are clean under `shellcheck`; `scripts/.shellcheckrc` turns off SC2016 and SC2029, because their helpers pass shell text that is meant to expand inside grove's container or here before ssh sends it, and SC2329, because `bench-lib.sh`'s `finish` calls a script's `on_finish` by name.

### What the core holds

- git's pack path: pkt-lines, objects (ids, trees, commits, tags), zlib, deltas, and reading packs;
- the checks `git fsck --strict` makes of objects and special files;
- the parsing of what a client asks for (a push's commands, a fetch's wants, ref names), and the advertisement of what the server takes;
- the walk that finds what the refs reach (`walk::Reach`, made by `Reach::history`), driven by `format/reached.ts`;
- gc's verdict on each stored object once the walk over everything is done (`walk::Reach`, made by `Reach::everything`, and `Reach::mark`), driven by `format/marked.ts`;
- the check a push makes before a ref moves (`walk::Check`), driven by `format/checked.ts`;
- which objects a fetch sends (`walk::Select`) and the plan of its pack (`walk::Plan`), driven by `format/selected.ts`.

### The formats it reads

- **pkt-line:** four hex digits of length, which counts them too, then the payload; `0000` is a flush and `0001` a delim. A side-band packet is a pkt-line whose payload starts with its band byte.
- **Pack:** `PACK`, a version (2 or 3) and a count of entries, each four bytes big-endian; the entries; the SHA-1 of every byte before it. An entry's header holds its type in bits 4 to 6 of its first byte and its size in the low four bits, then seven bits a byte, lowest first, while a byte's high bit is set. Types 1 to 4 are a whole commit, tree, blob or tag; 6 (ofs-delta) is followed by how far back its base's entry starts, seven bits a byte, highest first, each byte after the first adding 1 first; 7 (ref-delta) by its base's id. Then a zlib stream. A thin pack's ref-deltas name bases the receiver already has.
- **Delta:** the base's size and the result's, each seven bits a byte, lowest first; then instructions. One with its high bit set copies from the base: its low four bits say which bytes of the offset follow, the next three which bytes of the length (a length of 0 is 65,536). One with the high bit clear inserts the next that many bytes; 0 is reserved.
- **Tree:** entries of a mode in octal digits, a space, a name, a NUL and the 20 bytes of an id. git sorts a directory's name as if it ended in `/`, so a file and a directory of one name need not be neighbours (`a`, `a.b`, `a/`: the end of a name sorts before `.`, and `.` before `/`); to find such a duplicate, fsck keeps each file that may still come back as a directory's name, which is at most one for each entry left in the tree, so that many is the room it reserves. **Commit, tag:** header lines (`tree`, `parent`, `object`, `type` with 40 hex digits or a type name), a blank line, the message.
- A walk keeps ids in `walk::IdMap`: sorted runs of (id, number), each over four times the next, merged from the back into the larger one's spare room so a merge needs room for the smaller run only; a run of 64 ids or more has git's fan-out table by its ids' first bits. Its lookups cost a binary search a run whatever the ids, with no hash a pusher could flood, and its growth is fallible, which the standard B-tree's is not ([perf.md](perf.md) has the benchmark).

## How each path calls the addon

### A push's pack (`format/ingest.ts`)

`pack::Stream` (the addon's `PackStream`) reads a pack as it arrives. `feed(bytes, budget)` takes a piece of any size and answers with the objects it resolved, how many of the bytes it took (`used`; the caller feeds the rest again), and what it needs next: more bytes (`more`), the bytes `[read, read + len)` of the pack back (`read`: a base its cache let go, at most 256 KiB at a time, which the caller answers with `read(bytes)` from what it stored), or, at the end, a base outside the pack (`need`, answered with `giveBase` or `noBase`). `finish(budget)` says the pack has ended and resolves what waited for the end; it answers the same way, then `done` with the count. For each object it hands on its id, type and size, where its entry lies in the pack (`at`, `len`), and its base if it arrived as a delta: the entry it was resolved from (`baseAt`, whether the pack named it by offset or by id), or an id outside the pack (`baseId`, a thin pack's base). A commit's, tree's or tag's inflated body comes with it for the push's check; a blob's never does. Nothing is copied from the pack or deflated: the store keeps the pack as it is. A batch's objects cost at most 8 MiB or one larger object (`STEP_BYTES`): each object costs its record and its body. When the pack ends, the stream sorts the ids it handed on and refuses a pack that holds an object twice (`ingest.duplicate`), as `git index-pack --strict` does; a delta that makes its own base is that too. `counts()` says how many entries it read back, their bytes, and the most its cache held.

`ingestPack` feeds each piece of the body (cut to 1 MiB, `FEED_BYTES`) and yields to Node's event loop after each call that does not end the read, so a push blocks the loop for one batch at a time. It hands the bytes the stream took to its store (`PackWriter`) before it answers a read-back, which is always of bytes taken earlier, and closes its `PackStream` on every path so what it holds is freed immediately. `PackWriter` copies the pack into 256 KiB blocks, writes them 8 MiB at a time as chunk rows, and holds the 56 blocks most recently written or read, in 16 MiB with the text of one query (`PUSH_HELD_BYTES`); a read-back may span blocks it let go, blocks it holds and blocks not yet written, and answers each from where it is. A run of stored blocks it does not hold is fetched with those after it, in queries of at most 4 rows, each row decoded straight into a block. The stream charged a read-back's bytes before it asked; the writer charges the push's meter nothing, and reserves each query's text from the 2 MiB of `PUSH_HELD_BYTES` set aside for it.

#### Its limits

| Core (`Limits`) | Store |
| --- | --- |
| `max_pack_bytes` | `2^53 - 1` (the addon's `MAX_SIZE`): `receive.ts` counts a push's pack against `Limits.maxPushBytes` as it arrives, and grove-git's `git-http.ts` the whole body |
| `max_object_bytes` | `PackLimits.maxObjectBytes` (`Limits.maxFileBytes`), clamped to `2^53 - 1` |
| `max_objects` | `PackLimits.maxObjects` (`Limits.maxObjects`), clamped to `2^32 - 1` |
| `max_total_bytes` | what the request's meter (`meter.ts`) has left of `bytes`, clamped to `2^53 - 1` |
| `max_base_bytes` | `BASE_BYTES`, 16 MiB |

A fractional setting is floored first; a negative or NaN setting is left for the addon to refuse (`napi.bad_number`).

#### What it charges and its errors

What the stream charges goes on the meter after each call on it, whether the call returned or threw, except bases supplied by `lookup` (which `lookup` already charged). It charges an object's size at its header, before inflating it, a delta's result before applying it, and an entry it reads back (its size and its stored length) before it asks for the bytes. The addon records what the stream had charged when a call last returned so `charged()` still reports it after close or panic. The reader's refusal of `max_total_bytes` (`pack.total_too_large`) is reported in the meter's words (`LimitError` keeping the code).

Every core error carries `blame` (`CodedError`):

- `limit` becomes a `LimitError`, keeping the core's message and `code`.
- `input` becomes an `InputError`, keeping the core's message and `code`.
- `host` (out of memory, panic, closed handle, broken invariant, failed deflate, unexpected base, bad argument number) and napi type errors (no `blame`) stay plain `Error`s.

### A client's requests (`format/requests.ts`)

`readPush`, `readFetchV2` and `readFetchV1` pass the request body, a bound (`{ lines, bytes }` from what the meter has left, capped by `Limits.maxRefBytes` for a push's commands), and a two-element `Float64Array` (`counted`). The addon writes `[lines, bytes]` into `counted` as soon as the core returns and before building any JavaScript value, so `requests.ts` charges the meter whether the call returned, refused, or threw while building the result.

- Past `pktline.too_much`: "ref updates over 1024 KiB" where `maxRefBytes` was the smaller bound, else the meter's words.
- Past `pktline.too_many_lines`: the meter's items refusal.
- Unknown or missing v2 command (`request.unknown_command`, `request.no_command`): 400.
- An ls-refs' prefixes borrow from the request: `refsWanted` reads the request again within the same bound against all stored ref names packed with NUL separators and returns a flag byte per ref.
- `advertisement` takes HEAD and the refs packed as "Addon wire formats and safety contracts" above gives them; `sideband` writes a chunk's packets in one buffer.

### A fetch's walk (`format/reached.ts`)

`reached` drives `ReachWalk` (`Scope::History`) for `select.ts`'s `commonCommits` and `unreachable`:

1. No walk and no ref read for no targets.
2. Pages of refs (2,000 a query), until the walk reports every target reached.
3. Steps of 400 ids (`READ_BATCH_IDS`), looked up by `lookUpCommitsAndTags` together with the nearest ancestors the parents index names (`nearestAncestors`, 32 doubling to 400 ids, their bodies kept within 1 MiB for the steps that ask them), those asked charged to `reach` in order up to the first that does not fit and those read ahead charged as they are read, bodies inflated in Node's zlib and handed to `walk.answer` via `Answers` in runs up to `RUN_BYTES` (8 MiB), then `Spent` or `Missing`.
4. Bounded by `WALK_BYTES` (64 MiB: 2.51M ids in a line, 1.27M with 8 parents each, 1.02M refs). Past it, `walk.too_large` refuses the fetch as a `LimitError`.

### A fetch's selection and plan (`format/selected.ts`)

`selected` drives `SelectWalk` and `PlanWalk` (`walk.plan(thin)` takes the finished selection):

1. Steps of 400 ids (`READ_BATCH_IDS`) for `look`, `trees` (with common commits, the client's trees and the trees to send of one depth in one step), `commits`, `tags`, plus `expand` (`d.ancestors` paged 4,096 ids at a time, skipping non-id rows) and `tagRefs` (`d.refPages("refs/tags/")`).
2. `PlanWalk` asks delta bases 4,096 ids at a query (`DELTA_BASE_BATCH_IDS`), reports `objects` and `deltas` counts before the first entry, and yields entries cut to 400 (`READ_BATCH_IDS`) as `send.ts` streams the pack. The pack writer keeps offsets only for entries flagged as bases and only when the client accepts offset deltas.
3. `send` wraps the stream in `closeOnStreamEnd` (`stream.ts`) so the plan is closed on completion, error, early return, or idle abort.
4. Bounded by `SELECT_BYTES` (256 MiB). Corrupt or inconsistent stored data refuses the fetch (`walk.bad_commit`, `walk.bad_tree`, `walk.bad_tag`, `walk.absent`, `walk.file_and_tree`, `walk.partial`).

### gc's marking (`format/marked.ts`)

`mark` drives `ReachWalk` (`Scope::Everything`) unmetered while other requests run (design.md, gc), and walks on from the refs of the moment (`more`) once gc holds the repository lock:

1. Hands refs in pages of 2,000, steps 400 ids at a time (`lookUp`), answers blobs without reading them (`b`), inflates commits/trees/tags into `Answers` (up to `RUN_BYTES`), and marks absent ids missing.
2. Pages stored objects, loose and each live pack's index rows (with `type`, asked via `walk.mark`), the outside bases packed deltas name, and quarantine (asked via `walk.reached`).
3. The Rust walk has a 256 MiB cap (`GC_WALK_BYTES`, about 8 million objects). The pending changes keep packed IDs and sizes in JavaScript under a separate 256 MiB cap.
4. Fails closed before any write: corrupt objects (`walk.bad_*`), a stored commit/tree/tag named only as a file (`walk.unfollowed`), or hitting `GC_WALK_BYTES` (`walk.too_large`) abort gc leaving every table and `gcNeeded` unchanged. A `defaultBranchOnly` fork or clone runs gc during `seal` and fails its make if gc refuses.

### Packed walk answers

The store packs its answers as "Addon wire formats and safety contracts" above gives them. A
check's parent rows name a root commit as its own parent; the store writes that as an empty
parent in the SQL index.

### A push's check (`format/checked.ts`)

`checks` drives `CheckWalk` for `refs.ts`'s `moveRefs`:

1. One `CheckWalk` per `moveRefs` call, created at the first root and closed on every path.
2. Steps up to 400 ids at a time: pushed objects in memory are charged and answered immediately; others wait until `step` returns `wait` and are looked up 400 at a time (`lookUpForCheck`), with quarantined commits/trees/tags read into `Answers`.
3. Special files (`.gitmodules`, `.gitattributes`) are answered from kept verdicts in `special` or judged from their blobs (`judge`); the store writes new verdicts after the core settles the root and the driver reads its decision. A refusal can still keep its verdicts.
   The ref transaction reads parent rows in pages of 400 before starting the next check.
   Reusing, forgetting, or closing the handle invalidates unread pages. An error while reading
   parents rolls back the verdict writes with the ref transaction.
4. **Compatibility with older stores (`verdictsBy`):** `connected.ts` keeps a `meta` key `verdictsBy` set to `"rust"`. Before the first special-file verdict lookup of a push on a store whose `verdictsBy` is absent or not `"rust"` (written by older versions that ran the former TypeScript format layer), it clears `special` and writes `verdictsBy = "rust"` inside the push's transaction so old verdicts are never trusted and a failed push leaves the store untouched.
5. Bounded by `CHECK_BYTES` (64 MiB; 100,001 objects and 1,001,000 names settled within 15.6 MiB). When the store meter runs out, the core handle remains valid and forgets the graph. A core error can leave the handle unusable, so the driver closes it and opens a fresh check for the next move. Both failures refuse the current move.

## Where grove differs from git

The tests compare grove with `git fsck --strict`, `git index-pack --strict`, `git rev-list --objects`, `git upload-pack`, and `git receive-pack`. The following differences are covered by those tests or by grove's own limit tests.

- **Non-UTF-8 ref names:** git accepts arbitrary valid ref-name bytes in reftable repos; grove keys refs by string, so `readPush` refuses a non-UTF-8 ref name per ref (`ref name is not UTF-8`), `validRefName` refuses lone surrogates on the file API, and `unbundle` refuses non-UTF-8 ref names.
- **Unadvertised protocol features:** grove refuses capabilities and arguments it does not advertise (`deepen`, `deepen-since`, `wait-for-done`, `server-option`, v2 `shallow`, v0 `shallow`/`deepen`, `push-cert`) and ignores `atomic`. It still sends a status report when a push omits `report-status`. `checks_crafted.rs` verifies that `advertisement` only advertises what the parsers accept.
- **Protocol v0/v1 negotiation.** Git acknowledges haves it holds, while grove replies with NAK during negotiation and sends the history reachable from the wants when the client finishes.
- **Refusal text.** Both report invalid ref names per ref, but Git says `funny refname` and grove says `invalid ref name`. Grove replaces line breaks in push reports and keeps the ref name whole and shortens the reason if the status would exceed one pkt-line.
- **Pack header and delta size varint bounds:** entry headers of 10+ bytes and delta size varints over 10 bytes are refused even where `git index-pack` accepts padded encodings, because git's own `get_size_from_delta` misreads or overreads beyond 20 bytes.
- **Stricter object and special-file fsck (`fsck_git.rs`):** grove reads `.git`, `.gitmodules` and `.gitattributes` under the names NTFS gives them as git does. `.git` has its own short name, `git~1`. For `.gitmodules` and `.gitattributes`, the 8.3 short name is the name's first six letters and `~1` to `~4` (the first four files that share them), and after that a six-character fallback prefix made from a hash and `~1` to `~9`, which is why git checks `gi7eba` and `gi7d29`. It refuses modes git does not write (such as `100645`, `1100644`, `140000`), uppercase hex object ids in commits or tags, dates after more than one space or a tab, a `.gitattributes` symlink, and a `.gitmodules` with a BOM, a NUL in a value, or over 1 MiB. For `.gitmodules` containing `0xff`, git's behavior depends on whether C `char` is signed (x86, Apple arm64) or unsigned (Linux arm64); grove refuses the union of what either platform's git refuses. Where `char` is signed, git's config reader takes a `0xff` byte for its end of file and sets its `eof` flag though bytes remain, and a `0xff` just after a CR is consumed as the byte it peeks for a LF, without setting the flag; grove's reader of the signed reading does the same (`returned_eof`).
- **Bounded walk memory:** fetch walks (`WALK_BYTES`, 64 MiB), push checks (`CHECK_BYTES`, 64 MiB), fetch selections (`SELECT_BYTES`, 256 MiB), and gc markings (`GC_WALK_BYTES`, 256 MiB) fail with `walk.too_large` past their caps instead of growing without bound.
- **Unusual stored graphs.** GC keeps descendants of a tree named both as a file and as a directory, and keeps a reached delta row even if its tree is missing. Git's `rev-list` rejects both graphs. If a stored tree is named only as a file, `rev-list` lists the tree and stops there, while GC refuses with `walk.unfollowed` to avoid deleting descendants. GC also refuses malformed stored objects. Fetch selection refuses missing or inconsistent stored objects (`walk.absent`, `walk.file_and_tree`, `walk.partial`).
- **Commit-time cutoff during fetch.** Selection can stop walking the client's history at its commit-time cutoff. The pack always includes every object listed by `git rev-list --objects W --not H` for wants `W` and haves `H`, and can include objects the client already has. Selection reads a non-decimal committer time such as `1e3` as zero. In that regression test, the cutoff leads grove to send four objects while Git lists one.

## Benchmarks

Build the release addon first (`scripts/build-addon.sh --release`). Historical TypeScript-vs-Rust measurements are kept in [docs/perf.md](perf.md).

- `pnpm --filter grove-format-napi bench`: hashing 100,000 × 1 KiB and 1,000 × 1 MiB blobs through the addon.
- `pnpm --filter grove-format-napi bench:ingest [repository...]`: reading a repository's whole history as one pack, as git pushes it, through `PackStream` 64 KiB at a time, under base budgets from 8 MiB to none: time, longest call, entries read back and the cache's peak, and the longest event-loop block.
- `pnpm --filter grove-git bench:push <repository> [--past-the-meter]`: a push of a repository's history as git sends it, 64 KiB at a time through `gitHttp` (or `receive` with a meter of 8 GiB) into a `node:sqlite` file: time, the log's lines, the peak of heap, external and array buffers, and the entries read back while storing.
- `pnpm --filter grove-git bench:scale [kind | repository]...`: the same pushes, reads, clones, fetches and gc sent to grove and to plain git, several times, and, with `--against <commit>`, to grove at that commit ([benchmarks](benchmarks.md#many-pushes-against-plain-git-and-against-another-commit)).
- `pnpm --filter grove-store bench:repack pushes|workspace|amends|branches|large <count>`: what gc's repack does to a `node:sqlite` file after that many small pushes, file-API commits, cycles of five commits pushed and the last amended and force-pushed, pushes of a branch beside main that is then deleted, or one pack of that many MiB live and one more dead: the pages in use, the packs and the bytes dead in them, a clean clone's and a cold file read's time and statements, and each gc's.
- `pnpm --filter grove-format-napi bench:requests`: v2 fetch with 256 haves, ls-refs with 30,000 prefixes over 30,000 refs, and 100 MiB of side-band packets.
- `pnpm --filter grove-format-napi memory:hostile`: peak resident memory of a fresh process sent `scripts/e2e.sh`'s hostile requests.
- `scripts/bench-idmap.sh`, `scripts/bench-walk.sh`, `scripts/bench-select.sh`, `scripts/bench-gc.sh`, `scripts/bench-check.sh`: microbenchmarks for `walk::IdMap`, fetch walk, fetch selection/plan, gc marking, and push check.
