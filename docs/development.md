# Development and checks

The direct Node workflow and check instructions previously in the README.

## Run directly with Node

Needs Node 22 and pnpm. Without `RIVET_ENDPOINT`, RivetKit starts a local engine.

```sh
pnpm install
cd packages/rivet && npx tsx src/server.ts            # git on http://localhost:8787/<namespace>/<repo>.git
```

In a second terminal, from `packages/rivet`:

```sh
npx tsx scripts/api.ts demo create hello              # prints the remote and a write token
git -C ~/some-repo push http://x:<token>@localhost:8787/demo/hello.git main
npx tsx scripts/api.ts demo fork hello hello-fork     # prints the fork's remote and token
git clone http://x:<fork token>@localhost:8787/demo/hello-fork.git
npx tsx scripts/api.ts demo/hello-fork log main       # the file API: read, list, commit, log, diff
npx tsx scripts/api.ts demo/hello artifactsLog '{"limit":5}'   # Cloudflare's reads, in its shapes
```

## The Rust format layer in the server

The store's format layer exists twice:

- **The Rust**: the crate `crates/format` (the core), which the store calls through its Node addon, `crates/format-napi`. It is the default.
- **The TypeScript**: the store's own implementation, in `packages/store/src/format/`.

The core has a second binding, the WebAssembly binding, which nothing imports yet and `GROVE_FORMAT` does not choose ([below](#the-webassembly-binding)).

`packages/store/src/format/switch/mode.ts` chooses which implementation the store runs. It reads `GROVE_FORMAT` once, at start. When `GROVE_FORMAT` is unset, it chooses by whether the addon loads. The value it settles on is the mode in force. Every caller in `packages/store/src` imports the format layer's calls from the switch, `packages/store/src/format/switch.ts` ([what goes through it](#what-goes-through-the-switch)).

The mode changes who reads and checks, not when. A push stores its objects in quarantine as it reads the pack. Quarantine is where a pushed object waits, unpublished, until a check lets a ref name it; garbage collection (gc) also takes out of quarantine what it finds live. The walk that decides whether a ref may move checks the objects it reaches.

### Choosing one: `GROVE_FORMAT`

- **Unset, or empty (the default):** the Rust, as under `rust`, if the addon loads. The addon is `crates/format-napi`, built by `scripts/build-addon.sh`.
  - If the addon is not there at all, the store runs the TypeScript, as under `ts`, and grove says so once at start. This is the case in a clone where nobody built it, or on a machine with no Rust (Node's `MODULE_NOT_FOUND` for the addon's file).
  - If the addon is there and does not load (built for another machine, or cut short), starting fails at once, as under `rust`. Falling back there would leave a broken deployment running as the other implementation, which answers 96 inputs otherwise, with a warning for its only sign.
- **`ts`:** the TypeScript. The addon is never loaded. gc does what it did before its marking went through the switch, but for two things:
  - `GcResult.reachable` (and the "gc done" log) counts the stored objects kept, not the ids the walk met. A marking hands back verdicts on stored rows, and no set of ids.
  - The page of objects gc reads also reads each row's `type`. The Rust's `mark` needs it; the TypeScript's ignores it.
- **`rust`:** the Rust crate through its Node addon, `crates/format-napi`. If the addon does not load, starting fails at once and says to run the build script. (Unset would fall back here.)
- **`both`:** both run, and the Rust's answer is used, with two exceptions (gc's marking and a push's check). Each difference between the two is counted and logged. [How `both` compares the two](#how-both-compares-the-two) says what it compares.
- **Any other value:** starting fails, naming the three.

Where the addon is not there, grove says so once at start:

- a Node warning with the code `GROVE_FORMAT_FALLBACK` (`GROVE_FORMAT is unset and the addon is not built: the format layer is the TypeScript. …`);
- its start line ends `format ts: the addon is not built`, where it would end `format rust (the default)`.

The mode in force and why is `inForce` in `switch/mode.ts`: `{ mode, why }`, where `why` is `chosen`, `default` or `fallback` with its `cause`. The store exports it with `formatShown`, the start line's words for it. Code and tests ask `inForce`, never `GROVE_FORMAT`.

### Building the addon

A checkout runs whatever addon is beside it. Nothing checks that it was built from the crates as they are. After a change under `crates/`, build it again (`scripts/dev.sh` always does, on the server).

- `scripts/build-addon.sh [--release]` builds the addon with cargo alone (no Node needed). It copies it to `crates/format-napi/grove-format.node`, where its loader finds it. `pnpm --filter grove-format-napi build` runs it.
- `scripts/build-addon.sh --counting` builds a debug addon with feature `counting`, whose Rust allocations are counted, to `crates/format-napi/grove-format-counting.node`. It is for one test (`crates/format-napi/test/allocations.test.ts`). It leaves the ordinary addon as it is. `cargo clippy -p grove-format-napi --all-targets --features counting` lints it.
- The `.node` files are not committed.
- On the server, `GROVE_FORMAT=rust` or `both` given to `scripts/dev.sh` builds the addon there, in a Rust container, before grove starts. It passes the mode into grove's container.

The benchmarks are listed [below](#benchmarks).

## Checks

- **`pnpm check`:** strict TypeScript, Oxlint with the vendored [anti-slop](https://github.com/dmmulroy/anti-slop) rules, and unit tests.
  - `tools/oxlint/` and `oxlint.config.ts` record the rules and exceptions.
  - Real git is the oracle for hostile objects, names and trees. The `git` on the path must be recent: the suite passes with git 2.47.3 (Debian trixie) and 2.50.1 (macOS), and fails with 2.39 (Debian bookworm), whose fsck lacks rules the checks follow and which cannot keep refs in a table.
  - The unit tests include the bindings' shared suite (`test/bindings`). Each of its files runs once for each binding that is built: the addon (`scripts/build-addon.sh`) and the WebAssembly binding (`scripts/build-wasm.sh`). `test/bindings/interface.test.ts` says which it skipped and why.
  - `GROVE_BINDING=napi` or `wasm` runs the shared suite against that one binding alone, which must then be built. `pnpm --filter grove-format-napi test` and `pnpm --filter grove-format-wasm test` do so.
  - Each binding's own tests (`crates/format-napi/test`, `crates/format-wasm/test`) skip, saying so, until it is built. The count of what a step allocates skips until `scripts/build-addon.sh --counting` has built its addon. The trap skips until `scripts/build-wasm.sh --trapping` has built its module.
- **The three modes:** with the addon built, run all three.
  - `pnpm check` runs the suite through the Rust (the default).
  - `GROVE_FORMAT=ts pnpm test` runs the whole suite through the TypeScript.
  - `GROVE_FORMAT=both pnpm test 2>&1 | tee /dev/stderr | grep -ac GROVE_FORMAT_DIFFERENCE` runs it through both (`-a`: the output of the tests of hostile input holds bytes that make `grep` take it for binary and count nothing). The count of differences printed last must be 96: one for each counted row of the [tables of differences](#where-the-rust-and-the-typescript-differ), and nothing else. (The [table of words](#where-only-the-words-differ) is logged as `GROVE_FORMAT_WORDING`, not counted.)
  - Without the addon, `pnpm check` runs through the TypeScript (the fallback), and the tests that need the addon skip, saying so.
- **`cargo test`:** the Rust crates. [What the core, `crates/format`, holds](#what-the-core-holds) is listed below. The core's tests run real git as the oracle. Three of them read a file that a script writes:
  - the test of git's deltas reads one that `pnpm tsx packages/store/scripts/delta-vectors.ts` writes;
  - the test of the TypeScript's verdicts, one that `pnpm tsx packages/store/scripts/check-vectors.ts` writes;
  - the test of the TypeScript's verdicts on pushes' graphs, one that `GROVE_FORMAT=ts pnpm tsx packages/store/scripts/connect-vectors.ts` writes. That script refuses to run under the Rust, whose checks it would then record.
- **32 bits and the lints:**
  - `cargo check --target wasm32-unknown-unknown -p grove-format` checks that the core builds for wasm32, where `usize` is 32 bits.
  - `cargo build --tests --target wasm32-unknown-unknown -p grove-format` checks that its tests build there. It is a build because `cargo check` does not report a constant that overflows there.
  - `cargo clippy --all-targets` holds the core to the lints in its `Cargo.toml`.
  - `cargo clippy --target wasm32-unknown-unknown -p grove-format-wasm` lints the WebAssembly binding, whose exports are built for wasm32 alone.
- **`cargo test --target wasm32-wasip1 -p grove-format --lib --test git_deltas --test errors --test pack_crafted --test checks_crafted --test check_vectors --test ingest_crafted --test walk_ids --test walk_crafted --test walk_check --test connect_vectors --test walk_select --test walk_plan --test select_vectors`:** the Rust tests that need no git, run under [wasmtime](https://wasmtime.dev), where a `usize` is 32 bits.
- **`crates/format/fuzz/fuzz.sh [pack|ingest|roundtrip|parsers|checks|reach|select|all] [seconds]`:** fuzzes each target in turn for 30 seconds, or the one named for the seconds given. It needs `cargo-fuzz` and the nightly toolchain the script names. A crash it saves becomes a test before it is fixed. The targets:
  - `pack` feeds the pack reader packs real git made, choosing the caller's answers too. It checks each object's encoding against the pack.
  - `ingest` reads the same packs with the reader alone, and with `Ingest` at a budget it chooses, lent the pack and its bases and filled in by the caller (`new_filled`, `give_base_filled`). It checks that they hand on the same objects and end alike, and that the two `Ingest`s charge alike.
  - `roundtrip` writes objects with the writer and reads them back.
  - `parsers` feeds deltas, pkt-lines, commits, tags, trees and zlib raw bytes.
  - `checks` feeds the object checks and the request parsers raw bytes. It checks that an accepted tree is sorted and an accepted ref name clean.
  - `reach` does one of two things. It drives the walk with answers it chooses, and checks what the walk hands out, refuses and reaches against a record of its own. Or it drives gc over a store it makes, as gc's driver drives it, and checks every verdict against a traversal of that store kept beside it: nothing it reaches is called dead, nothing else is kept, and a stored commit, tree or tag it reaches only as a file is refused.
  - `select` does one of two things. It drives a fetch's selection and its plan over a store it makes, as the store's driver will, and checks them against a traversal of that store: everything the wants reach and the common commits do not is sent, nothing the wants (or the tag refs) do not reach, exactly what they reach in a clone, which refuses an id trees name as a file and as a directory; and the plan sends each object once, each delta after its base or on one the client has, no chain past 50. Or it drives the selection with answers, pages and steps it chooses, and checks that none panics, an answer for an id not out is refused, and every call after an error is refused.
- **`cargo deny check advisories`:** the crates in `Cargo.lock` against the RustSec advisory database (`deny.toml`). Run it when the lock file changes and before a release.
- **`scripts/e2e.sh`:** real git and curl against a running instance, including a push stopped at a hook and a server killed during it.
  - Its first line names the commit and the format layer in force, from grove's start line (`format rust (the default)`, `format ts: the addon is not built`). Its memory bound follows that mode.
  - Under `both`, its last check fails if grove logged any difference but the two the run sends on purpose: a push from a shallow clone and a ref name that is not UTF-8, two rows of the [tables of differences](#where-the-rust-and-the-typescript-differ). They are counted from the run's start.
  - The recorded result is [e2e-result.txt](../e2e-result.txt).
- **On a server, with Podman:** set `GROVE_HOST` for SSH and run `scripts/selfhost.sh` once.
  - Then `SELFHOST=1 scripts/dev.sh` builds the addon on the server and runs the Rust, the default. `GROVE_FORMAT=ts` runs the TypeScript; `GROVE_FORMAT=both` runs the Rust beside it. Its last line says the format layer in force.
  - Run `SELFHOST=1 BIG=1 bash scripts/e2e.sh` from that checkout on the server. `BIG=1` adds expressjs/express; `MANY=1` adds 30 repositories at once.
- **`scripts/perf.sh`:** compares an isolated instance with plain git. See [the method and rerun instructions](perf.md).

### What the core holds

- git's pack path: pkt-lines, objects (ids, trees, commits, tags), zlib, deltas, and reading and writing packs;
- the checks `git fsck --strict` makes of objects and special files;
- the parsing of what a client asks for (a push's commands, a fetch's wants, ref names), and the advertisement of what the server takes;
- the walk that finds what the refs reach (`walk::Reach`). It is a state machine the caller answers with the objects it looks up. A fetch's want/have walk calls it through the bindings ([below](#a-fetchs-walk));
- gc's verdict on each stored object once the walk over everything is done (`Reach::mark`, [gc's marking](#gcs-marking));
- the check a push makes before a ref moves: that everything its new target reaches is there and well formed (`walk::Check`, [a push's check](#a-pushs-check), driven the same way);
- which objects a fetch sends (`walk::Select`: the wants' and the common commits' histories, the trees the client has, include-tag's tags), and the plan of its pack: which go as the deltas they were stored as, and in what order (`walk::Plan`). Both are driven the same way, through the bindings' `SelectWalk` and `PlanWalk` ([a fetch's selection and plan](#a-fetchs-selection-and-plan)).

The server runs the core unless `GROVE_FORMAT` is `ts` or the addon is not built ([above](#choosing-one-grove_format)).

## How `both` compares the two

Under `both`, both implementations run and the Rust's answer is used. The two exceptions are gc's marking and a push's check, below. This section says only what `both` adds; what each call does in the ordinary modes is in [Each call's path through the switch](#each-calls-path-through-the-switch).

A difference is another value, or one side throwing where the other does not.

- Each difference is counted.
- The last 100 are kept in `differences` (in `switch/both.ts`, exported by `switch.ts`).
- Each is logged once, as a Node warning with the code `GROVE_FORMAT_DIFFERENCE`.
- A difference is never thrown.

A request's meter (`meter.ts`) counts what the request has spent against its limits, on three counters: `bytes`, `items` and `reach`.

### The pack

The Rust reads the pack first, and its objects are stored. Then the TypeScript reads it. The TypeScript's reading:

- stores nothing;
- is charged to a meter of its own;
- is given as bases only those the Rust's reading was given. The store's lookup, which charges the request, is never called for it.

The two must agree object by object, and as often as each comes (a pack may hold one object twice), on:

- its id, type and size;
- its delta's base, size and bytes;
- the object its body inflates to;
- the inflated bytes handed on for the push's graph check (a commit's, a tree's or a tag's; none from the Rust for a blob);
- and the count.

Or both must refuse the pack, for a limit or not alike.

The objects each says came whole (`whole`) must be the same, by id and body byte for byte, as often as each came. The Rust's are those of the core's `Arrival::Whole`; the TypeScript's, each entry that was not a delta. A body that either hands on more often than the other is a difference.

- A resolved delta's body is compared by what it inflates to, not by its bytes, because there are two deflaters.
- Its stream must take the whole body. zlib alone ignores bytes after it, which the store would keep and send on.
- A refusal's wording is not compared.
- Nothing is compared when the store's own sink or lookup throws.

### The object checks

A check must agree on the verdict and on the text. The comparison ignores input that the TypeScript's text adds after the Rust's: `bad mode 100645` and `bad mode` agree.

### Requests and the lines the server writes

Both read each request. The TypeScript charges a copy of what the request's meter had left. The two must charge the same items and bytes, whether they read the request or refuse it. They must agree field by field, as each asks:

- a push's commands, their ids, the bytes of their names and their text, and where the pack begins;
- a fetch's command, wants, haves and flags, and which refs an ls-refs wants;
- a v0/v1 fetch's wants, its negotiation (done, pending or absent), `ofs-delta` and framing.

Or both must refuse it, for a limit or not alike. A refusal's wording is not compared.

The advertisement, each pkt-line, each chunk's side-band packets, and the flush and delim must be the same bytes.

### The fetch's walk, replayed

A fetch's walk is its want/have walk: what of its haves and wants the refs reach.

1. The Rust walks it, on the request's meter.
2. The TypeScript walks it, on a meter of its own, given what the request's meter had left before the Rust's walk. So the request is charged once.

The database answers the TypeScript's walk as it answered the Rust's. The switch keeps each statement's rows as the Rust's walk got them, and gives them again for the same statement and parameters. So a write that lands between the two walks (a commit, a ref moved) is no difference. The exception is the statements that read bodies by id, which run again. That is safe: an object's bytes are its id's, and gc, the one that deletes, waits for the lock a request holds a share of.

What the switch keeps of those rows is bounded by `REPLAY_BYTES` in `switch/walk.ts`: 32 MiB, counting 64 bytes a row, and 8 bytes and the length of its text a value. Without it, a walk of a large history (a want on a deleted branch: of the order of a million rows) would hold 100 to 200 MiB outside every limit on a server that runs `both`. Past the bound:

- the rows are dropped;
- the TypeScript's walk is not run for that request;
- one Node warning with a code of its own, `GROVE_FORMAT_UNCOMPARED`, says the walk was too large to compare. It is not a difference, and is not counted with them.

The two must reach the same targets and leave the same on every counter of the meter (`bytes`, `items`, `reach`). Or both must refuse, for a limit or not alike.

### A fetch's selection and plan

The Rust chooses first, on the request's meter, and its answer is used. A fetch is not one of the two calls where the stricter answer wins: a wrong selection sends what was asked or refuses it, and the client asks again. Then the TypeScript chooses, on a meter of its own given what the request's had left, so the request is charged once (`bothSelected` in `switch/select.ts`).

The two must select the same ids and find the same trees and blobs the client has, as sets; plan the same entries, each with the same base, in the same order; and count the same objects and deltas. Or both must refuse, for a limit or not alike. What the meter was charged is not compared.

To compare, the Rust's plan is run to its end before the pack streams, and its selection and entries are kept. A selection that would keep more than `COMPARED_IDS` ids (262,144: `REPLAY_BYTES` at 128 bytes an id), counting what is selected, what is known and an entry for each object sent, is not compared; it is counted (`counts()`) before any id is copied out: the TypeScript does not choose, and one warning with the code `GROVE_FORMAT_UNCOMPARED` says so. The database is not replayed, as the walk's is: the two read objects by id, which cannot change while the fetch holds its share of the lock, and the tag refs, which a push landing between the two could change, and which would show as a difference.

### gc's marking: deleted only where both agree

gc's marking is the one call whose answer under `both` is not the Rust's. Both mark the same database, one after the other. gc holds the repository's lock alone, so no write lands between the two, and nothing is replayed.

Each row's verdict is the two's where they agree. Where they do not, the row is kept as it is: neither deleted nor taken out of quarantine (`bothMark` in `switch/mark.ts`). A row left in quarantine leaves the repository needing a gc, so the next gc compares again. So gc deletes only what both call dead, and takes out of quarantine only what both call live.

It is the stricter answer, not the Rust's, because gc is the one call that deletes. A wrong answer anywhere else refuses a request or sends what was asked, and the next request asks again. An object gc deletes is gone.

Each live set is closed under what its own walk reads an object to name, so their union is too. No object kept loses what either reading says is below it.

Every row the two disagree on is counted, and one gc is one difference at most. When the marking is closed, the difference gives how many rows each keeps that the other deletes, and the first 20 ids of each. Only those ids are held, not the whole set, which can be a subtree.

A marking that throws, as its walk runs or as a page is asked, is thrown, and gc deletes nothing. Where only one side threw, the gc's difference says so. If it threw as a page was asked, the difference carries the rows each kept until then.

Both live sets are held at once until gc has paged the three tables. The TypeScript's `Set` takes about 82 bytes an id (measured), beside the Rust's walk at about 31. That is about 108 MiB for a million objects, a quarter of it the Rust's, beside the rows a page reads.

### A push's check: a ref moves only where both agree

A push's check is the second call whose answer under `both` is not the Rust's (`bothChecks` in `switch/check.ts`). For each move:

1. The TypeScript checks first, on a copy of the request's meter (its limits and what it has left, `Meter.copy`).
2. Then the Rust checks, on the request's meter.

Each checks on its own graph of the call. So the request is charged once.

A kept verdict is a verdict on a special file that the store keeps (in the table `special`), so that a later check reads it in place of the blob. Neither check writes a verdict on a special file as it checks; each says what it would keep. Once both have returned, a verdict is kept, in the Rust's words, only where both judged that file alike (both no problem, or both a problem). Where they judged it otherwise, or only one judged it (a meter spent between), nothing is kept. Both then judge it again at the next check, and neither reads the other's verdict in place of the blob.

A ref moves only if both say ok and agree on what the move came to:

- the verdict;
- the text;
- what leaves quarantine;
- whether the old target is reached;
- what each meter has left.

It is the stricter answer for the reason gc's is: the check's ok is what lets a ref name a graph, which a fetch then serves.

Any difference in those is counted and refuses the move. The pusher is told:

- the Rust's text, where the Rust refused;
- the TypeScript's text, where it alone refused;
- `the TypeScript's and the Rust's checks differ`, where both said ok. Nothing leaves quarantine, so no object is published without what it names.

Both graphs are then forgotten, so that a later move of the call reads again what one met and the other did not.

- Where both refuse alike, the pusher is told the Rust's text.
- A refusal that differs only in the input the TypeScript names after the problem ([the table of words](#where-only-the-words-differ)) is not a difference. It is logged with a code of its own, `GROVE_FORMAT_WORDING`, and not counted, and the graphs are kept.
- A check that throws (the storage's error) is thrown, and fails the call.

### Kept verdicts when the mode changes

A kept verdict is the judgement of one mode's checks, and the store records which. One row of `meta`, `verdictsBy`, names the mode (`ts`, `rust` or `both`) whose checks kept the verdicts in `special`.

A check reads kept verdicts only through `connected.ts`'s `storeOf`. It is made for the mode of the call's checks (`Checks.mode`; the switch's checks are those of `inForce.mode`). Before the first read of a move's check that has special files to judge, it reads that row:

- Where the row names that mode, nothing more happens.
- Where it names another, or is absent (every store written before the row), it deletes every kept verdict (`DELETE FROM special`) and writes the mode. It does both in the push's transaction, so a push that fails leaves both as they were.

The new mode then judges each special file again as it meets it, charged to that push. It keeps its own verdicts as before (under `both`, only where both agree).

So a store that changes mode trusts nothing the mode before kept, in every order:

- Under `ts` after the Rust, a `.gitmodules` the Rust took and the TypeScript refuses (the rows of [special files](#differences-special-files)) is read again and refused.
- Under the Rust after `ts`, the reverse is read again and taken.
- Under `both` after either, the TypeScript and the Rust both judge it. Where they differ, the move is refused and counted.
- Any mode after `both` judges again too, although `both` kept only what both agreed on. Those verdicts are in the Rust's words, and one rule is simpler to hold (`checked.test.ts`, "a store that changes mode judges its special files again").

Its cost: one read of the row for a move whose check has special files to judge (none for a move without), and once a change of mode, a delete and a write. There is nothing for an operator to do.

## Each call's path through the switch

### What goes through the switch

Every caller in `packages/store/src` imports these from the switch, `switch.ts`. Each call's wiring is a module of `switch/`. Four of them are walks: each goes from the refs, a move's target, or a fetch's wants, through the objects they name.

| What | Through the switch | Wired in |
| --- | --- | --- |
| Hashing | `hashObject` | `switch/objects.ts` |
| A push's reading of its pack | `ingestPack` | `switch/ingest.ts` |
| The checks a ref move makes of what it reaches, and of a path's name | `fsckObject`, `specialFiles`, `specialFileProblem`, `isDotGit` | `switch/objects.ts` |
| What a client asks: a push's commands | `readPush` | `switch/requests.ts` |
| A fetch's request under protocol v2 (an ls-refs' prefixes are matched against every ref at once through what it returns) | `readFetchV2` | `switch/requests.ts` |
| A fetch's request under v0/v1 | `readFetchV1` | `switch/requests.ts` |
| A ref's name, for every ref move, a push's or the file API's | `validRefName` | `switch/requests.ts` |
| What the server says it can do | `advertisement` | `switch/requests.ts` |
| Every pkt-line the server writes, a push's report among them | `pkt`, `sideband`, `FLUSH`, `DELIM` | `switch/requests.ts` |
| A fetch's walk: which of its haves and wants the refs reach | `reached` | `switch/walk.ts` |
| gc's marking of what it keeps | `mark` | `switch/mark.ts` |
| A push's check before its refs move | `checks` | `switch/check.ts` |
| A fetch's choice of what to send, and its pack's plan | `selected` | `switch/select.ts` |

The walks each have a module of their own, which holds the TypeScript's walk and the driver of the Rust's (the fourth, two):

- **`reached`:** `format/reached.ts` holds the TypeScript's walk, moved there from `select.ts` as it was, and the driver of the Rust's walk, `rustReached`. `select.ts`'s `commonCommits` and `unreachable` call it with their queries and their filters, as before.
- **`mark`:** `format/marked.ts` holds the TypeScript's marking (`pointsAt` and `reachable`, moved there from `gc.ts` as they were) and the driver of the Rust's walk over everything, `rustMark`. `gc.ts`'s `collectGarbage` asks it the verdict on each page of the objects, the deltas and the quarantine, as it pages them.
- **`checks`:** `format/checked.ts` holds the TypeScript's check (`walkGraph`, `visit`, `settle`, `nameProblem` and `checkSpecial`, moved there from `connected.ts` as they were) and the driver of the Rust's check, `rustChecks`. `refs.ts`'s `moveRefs` makes it once a call, and asks it of each move in turn.
- **`selected`:** `format/selection.ts` holds the TypeScript's choice (`selectObjects`, `followTags`, `planPack` and `cutChains`, moved there from `select.ts` and `send.ts` as they were), and `format/selected.ts` the driver of the Rust's, `rustSelected`. `send.ts`'s `send` asks it once its wants are found reachable, and streams the pack from what it hands back: the counts, then the entries a part at a time.

`connected.ts` keeps `publish`, and the storage both checks read and keep, `storeOf`:

- the push's own objects, `PushedObjects`;
- the lookups;
- the verdicts kept on special files, their `INSERT`, and the record of the mode whose they are.

Outside `src/format/`, nothing imports `pktline.ts`. Two files import a little from the TypeScript's own modules:

- `git-http.ts` imports only types from `request.ts`. `request.ts` is the TypeScript's reading of requests and its advertisement, moved there from `git-http.ts` as they were.
- `refs.ts` imports only `MAX_REF_NAME` and `overBytes` from `refname.ts`. `refname.ts` is the TypeScript's ref name check, moved there from `refs.ts`, which imports the switch.

### A push's pack

Through the addon, the core's `pack::Ingest` (the addon's `PackIngest`) reads a pack in steps. A step's objects cost at most 8 MiB, a store transaction's worth (receive.ts's `BATCH_BYTES`). A step's cost counts:

- each object's bytes kept, and its size inflated;
- for a commit, a tree or a tag that came whole, the copy of its bytes handed on;
- for a delta's result, the buffer it is deflated into (`deflate_bound` of its size).

It does not count a delta's instructions inflated, held while it is applied. The per-file limit bounds those, and the meter is charged for them.

The reading yields to Node's event loop after the constructor and after each step, so a push blocks the loop for one of them at a time. The first pass, in the constructor, is one uninterrupted stretch that grows with the pack. For a pack of 35.0 MiB and 25,915 objects (fern's history, a release build on an Apple M4 Pro, 2026-11-19, three runs), it took 567 to 571 ms, against 601 to 702 ms for the TypeScript's longest.

The core deflates a resolved delta's result at level 2, where the TypeScript uses zlib's level 1. On fern's history and grove's (all of it in those bodies, 2026-11-19), `flate2`'s pure-Rust backend:

- at level 1 stored 9 to 12 percent more than zlib;
- at level 2 stored 0.7 and 1.3 percent less, for about 0.2 s more on that 2.3 s read.

The reading closes its `PackIngest` on every path. The core drops its copy of the pack as soon as the read ends.

#### Its limits

Its limits are the store's:

| Core (`Limits`) | Store |
| --- | --- |
| `max_pack_bytes` | none here (2^53 - 1): receive.ts refuses a push over `Limits.maxPushBytes` before reading it |
| `max_object_bytes` | `PackLimits.maxObjectBytes` (receive.ts: `Limits.maxFileBytes`); Infinity, or anything over 2^53 - 1, is 2^53 - 1, past which pack-read.ts refuses a size as not a safe integer |
| `max_objects` | `PackLimits.maxObjects` (`Limits.maxObjects`); Infinity, or anything over 2^32 - 1, is 2^32 - 1, the most a pack's header counts |
| `max_total_bytes` | what the request's meter (meter.ts) has left of `bytes`; Infinity, or anything over 2^53 - 1, is 2^53 - 1 |
| `max_base_bytes` | pack-read.ts's `BASE_BYTES`, 256 MiB |

A store's setting that is a fraction is floored first. Every size and count it is compared with is a whole number, so 2.5 bytes allows what 2 does. A negative or NaN setting is left for the addon to refuse (`napi.bad_number`).

#### What it charges

What the reader charges goes on the meter after each call on it, whether the call returned or threw: a refused read did the work it charged before refusing. The exception is the bases it was given, which `lookup` charged as it read them.

The addon's constructor refuses no pack. A refusal in the first pass is the first step's error. The first pass's charges up to it (each entry's size, and a delta's result, charged before it is inflated) are charged then.

The addon keeps beside the reader what the reader had charged when a call into it last returned. It says it (`charged`) after the reader is closed, or thrown away (a panic, a batch it could not make JavaScript values, V8 not told of what it holds).

So work goes uncharged in three cases only, each a failure of the host that fails the push:

1. A call into the reader that panicked. Its own charges are lost; what the reader charged before it is charged.
2. A constructor that throws once its first pass has run, by a panic or by V8 refusing to be told of the copy of the pack. Its first pass's charges are lost, since no reader is returned to ask.
3. A call after which `charged` itself throws. Its charges are not put on the meter. The push fails with what `charged` threw if the call returned (before the call's objects reach the store), or with the call's own error if it threw.

What went uncharged was within `max_total_bytes`, which is what the meter had left. So no request does more work than its meter allows.

The reader's refusal of `max_total_bytes` is the meter running out. It is reported in the meter's words ("the request inflates to over 1024 MiB", a `LimitError` that keeps the code `pack.total_too_large`), not the core's. The core's would name what the meter had left when the read began (1023.99... MiB, once the push's commands were charged).

#### Its errors

A Rust error says whose fault it is: `blame`, which every error enum of the core gives through `CodedError`, beside `isLimit`.

- A limit's error becomes a `LimitError`, with the Rust's message and its `code`.
- The input's becomes an `InputError`, with the Rust's message and its `code`.
- The host's own stays the addon's `Error`, whatever code it travels under. A push reports it as a pack that could not be stored, and logs it. The host's own errors are: memory the host could not give, a panic, a reader thrown away after one or closed, a broken invariant, zlib failing to compress, a base given that was not asked for, and a value the addon cannot take.
- So does an error napi's own glue throws for an argument of the wrong type (`InvalidArg`, `StringExpected`). It has no `blame`, and is never taken for the pusher's input.

#### Where it follows git

The Rust follows git where the TypeScript does not, in the corners the [tables of differences](#where-the-rust-and-the-typescript-differ) list (the differences a push or a commit can reach). A test whose expectation depends on that says so and states git's verdict.

In two corners both implementations are stricter than `git index-pack`. git could not read back what index-pack took, and grove sends a pushed object on as it arrived:

- An entry's header of 10 bytes or more. git's object reader stops at 9 ("bad object header").
- A delta's size of more than 10 bytes, the most a 64-bit number needs. git reads an object's size back from only the first 20 bytes of its delta (`get_size_from_delta` in packfile.c), for `git cat-file -s` and before streaming a blob.

That limit is conservative. No git writes a padded size, and git reads some longer encodings rightly, by the look of it every time (sizes of 11 and 1 bytes, 1 and 11, 19 and 1), since the bytes it cuts off add nothing. What is known to break is narrower:

- a result's size that crosses byte 20: git keeps the bits before it, and reads 300 as 44;
- a base's size of 20 bytes or more: git reads past its buffer, a different size on each run.

A delta whose size takes 9 or 10 bytes, stored under `rust`, is served as it arrived. A client that reuses it, and pushes that history to a server set back to `ts`, is refused ("over 8 bytes").

### A client's requests

A request costs one crossing, two for an ls-refs.

The addon's `readPush`, `readFetchV2` and `readFetchV1` take the body and a bound (`{ lines, bytes }`, the core's `pktline::Bound`). They hand back:

- what the core read (`request::read_push`, `read_v2`, `read_v1`);
- what it counted (`spent`). A refusal says on the error what had been counted by then (the core's `request::Refused`).

#### What a reading charges

The addon also writes that count into a `Float64Array` of two that the switch hands it (`counted`). It writes it as soon as the core returns, before it makes any JavaScript value. The switch charges what is written there to the request's meter after the call, whether the call returned or threw, and whatever threw:

- a refusal, which is charged before it is thrown, as a refused read of a pack is;
- or JavaScript that the making of the result ran (a setter on `Object.prototype` that throws). napi-rs 2 gives the addon no safe way to reach that exception and put `spent` on it.

So a reading of a request goes uncharged in two cases only, each a failure of the host:

- a panic in the core, after which nothing was written (`napi.panic`);
- a `counted` the addon cannot write: one that is not a `Float64Array` of two. The switch never passes one. It is refused as napi refuses an argument of the wrong type.

What either did was within the bound, which is what the meter had left. This is as the TypeScript charges each line as it reads it:

- A line refused for its length or for a bound is counted in neither. (The TypeScript takes a line's item only once its bytes fit too.)
- A line cut short is counted in both, as its length said.
- A request refused for what it asks counts every line read, its flush too.

#### Its bound

The bound is what the meter has left of `items` and `bytes`. For a push's commands, it is also no more bytes than `Limits.maxRefBytes`.

A bound crossed is refused in the TypeScript's words, chosen by the core's code:

- Past the bytes (`pktline.too_much`): "ref updates over 1024 KiB" where `maxRefBytes` was the smaller, else the meter's words.
- Past the lines (`pktline.too_many_lines`, a code of its own so that the store can tell the two apart): the meter's "over 1048576 pkt-lines, refs, tree entries or commits".

Where a line crosses both, the core counts its bytes first. The TypeScript counts its ref updates' first, then its items, then its bytes. So the words differ only where the meter's bytes are the smaller bound and both are crossed at one line. No request reaches that: a fetch's 8 MiB body is far within its 4 GiB.

#### Its errors

An error is otherwise what `translated` makes it, by the core's `blame`:

- the client's request: an `InputError` (a 400 for a push's commands, git's `ERR upload-pack:` line for a fetch);
- a bound: a `LimitError` (a push's unpack line, the `ERR` line);
- the host's own: the addon's `Error`.

A command grove does not serve, or none (capabilities and no command), is a 400, as the TypeScript has always answered both. The TypeScript's reading throws an `InputError` with the code `request.unknown_command` for either. That is the Rust's code for the first, and the Rust's `request.no_command` is answered the same.

#### ls-refs, the advertisement and side-band

- An ls-refs' prefixes borrow from the request, so the addon keeps no value for them. `refsWanted` reads the request again, within the same bound. It matches every ref name the store holds, handed in as one buffer (each name and a NUL), with the core's `Prefixes`, and hands back a byte for each.
- The advertisement is the core's (`request::advertisement`), beside the parsers, with its capabilities constants of `request.rs`. The switch hands it the refs in one buffer too.
- `sideband` writes a chunk's packets in one buffer (`pktline::sideband_packets`). A pack streams through it a 1 MiB chunk at a time, one crossing a chunk.

#### Measured: reading requests

Measured with `bench:requests` (a release build on an Apple M4 Pro, 2026-11-19, three runs):

| Work | TypeScript | Addon |
| --- | --- | --- |
| A v2 fetch with 256 haves, read 10,000 times | 931 to 947 ms | 339 to 347 ms |
| An ls-refs with 30,000 prefixes, read and matched against 30,000 refs 20 times (the addon reading each request twice) | 717 to 736 ms | 261 to 263 ms |
| 100 MiB written as side-band packets, a 1 MiB chunk at a time | 22 to 38 ms | 7 to 12 ms |

### A fetch's walk

A fetch's want/have walk goes through the Rust's `walk::Reach` (`Scope::History`), the addon's `ReachWalk`. `format/reached.ts` drives it as the core's module doc says. So it asks the database what the TypeScript asks, in the same order, and charges the meter in the same order:

1. No walk for no targets.
2. Pages of refs (2,000 a query), until the walk says every target is among them.
3. Then a step of 400 ids (`READ_BATCH`), looked up by `lookUpCommitsAndTags`. The rows are charged to `reach` in the query's order, up to the first that does not fit. The bodies of those charged are read by `d.objects` and inflated in JavaScript (Node's zlib), and answered in the order it yields them.
4. Then `Spent` for the row that did not fit, or `Missing` for every id the query did not return.

#### How ids and answers cross

Ids cross packed, 40 hex digits each, in one buffer. A step's answers cross in buffers of records, read where they lie (`index.d.ts` says how), handed over as the bodies come.

The driver writes each record into one buffer. It gives the buffer to the walk before a record would take it past `RUN_BYTES` (8 MiB), and at the end of the step. So it holds at most about 8 MiB of inflated bodies beside the run of compressed rows it reads, as the TypeScript holds one body beside that run.

A body larger than that goes in a call of its own. It is then held twice, as inflated and as its record, beside the buffer. The buffer holds up to 8 MiB and is kept for the walk. That is about 28 MiB for an object of the server's 10 MiB, beside the run, and, while the buffer grows, its old and its new room for a moment.

A walk crosses:

- once to be made;
- once a page of refs;
- twice a query of 400 ids (its step, its answers), and once more for each 8 MiB of bodies;
- three times to end (`reached`, `work`, `close`).

So it crosses about as often as it queries the database.

#### Its memory

Its memory is bounded by `WALK_BYTES` in `format/reached.ts`, 64 MiB. Measured with the addon, that holds:

- 2.51 million ids met for a line of commits;
- 1.27 million where each commit names 8 parents;
- 1.02 million where the ids all come as refs.

A walk past it is refused as a limit (`walk.too_large`, a `LimitError`, git's `ERR` line for a fetch). This is a row of the [fetch's walk table](#differences-the-fetchs-walk). The TypeScript's walk has no bound but the meter's `reach`. A history of commits that each name many parents can pass this bound before `reach` (a fetch that walks 5 million ids, which no test here reaches).

#### Its errors

A commit or a tag the walk cannot read (`walk.bad_commit`, `walk.bad_tag`) is an `InputError` with its code, which refuses that fetch with git's `ERR` line. Only stored data a push would have refused holds one. These are the first two rows of the [fetch's walk table](#differences-the-fetchs-walk). The third is stored data the Rust reads as git does and the TypeScript does not, and the fourth is the limit.

#### Measured: the walk

Measured by `scripts/bench-walk.sh` on a store of 51,000 commits (a merge every 50): a release build on an Apple M4 Pro, 2026-11-20, three runs each, a walk of the whole history for an id no ref reaches. `docs/perf.md` says what each number is.

| | TypeScript | Rust |
| --- | --- | --- |
| Time (both are the database's queries and Node's zlib, which the two share) | 1,455 to 1,459 ms | 1,494 to 1,514 ms |
| Held when the walk ends | 4.1 MiB of heap | about 1.6 MiB: 0.2 MiB of heap and 1.37 MiB of its own, which Node's `process.memoryUsage()` does not show |

A debug build of the addon makes the Rust's walk about 69% slower.

### A fetch's selection and plan

A fetch's choice of what to send goes through the Rust's `walk::Select`, the addon's `SelectWalk`, and the plan of its pack through `walk::Plan`, the addon's `PlanWalk`, which only the finished selection's `plan(thin)` makes, taking the selection. No export of either binding takes one of its classes as an argument: napi-rs 2 unwraps such an argument without checking its class, so another class's object would be read as a selection. `format/selected.ts` drives both as their module docs say, so that each ask is the query the TypeScript makes there, in its order, charged to the same meter (`packages/store/test/selected.test.ts` holds the two to the same statements and arguments, in order, and the same left on each counter):

1. A step of 400 ids (`READ_BATCH`), named by the lookup it asks: `look` (`lookUp`, then `objects` of the commits and tags found), `trees` (the same, reading every type but blobs, as `eachObject`), `commits` and `tags` (`lookUpOfType`, then `objects`), each answered with the bodies in the order `d.objects` yields them, the rest as there and not read, or missing.
2. A clone's round, `expand`: `d.ancestors`, whose rows that are ids go back in pages of 4,096 as they are read, one page held back to mark the last. A row that is not (a parent line's text that a push stored as it was) names no object, and the walk reads each commit's parents itself.
3. include-tag's `tagRefs`: `d.refPages("refs/tags/")`, a page each.
4. Then the plan: the bases, 4,096 ids a query (`deltaBases`), as `planPack` asks them. With the last, the plan is made, and the pack's counts are known before its first entry.
5. The entries, handed out as the pack streams, cut to 400, each part one query of `entriesOf` in `send.ts`.

Ids cross packed, as the walk's do; a step's answers in buffers of records (`Answers`, which adds a record for an object there whose body was not read); a plan's bases and entries as an id and its base's id, or 40 zeros. The plan lives while the pack streams. `send` wraps the pack's stream in `endsOnReturn` (`lock.ts`), which closes the plan where the stream ends, fails or is returned, returned before its first read too; `heldUntilRead` and a bundle's head use the same, so a bundle returned before it reaches its pack, or left unread past the idle limit, frees the plan and the lock as a fetch does (`packages/store/test/streams.test.ts`). A fetch that fails before the stream is handed back (in the selection, the plan, or a log that throws) closes it there; a selection whose plan cannot be made is thrown away, and closing it succeeds.

#### Its memory

Bounded by `SELECT_BYTES` in `format/selected.ts`, 256 MiB, for the selection and then the plan: the ids met (24 bytes each in the map, and a flag and a slot each), what is sent, and the plan's records, 28 bytes an object. A fetch past it is refused as a limit (`walk.too_large`, a `LimitError`, git's `ERR` line), as a fetch's walk past `WALK_BYTES` is. The TypeScript's choice has no bound of its own but the meter's.

#### Its errors

Stored data the selection cannot send whole refuses the fetch, the input's (an `InputError` with its code, git's `ERR` line): a commit or tag it cannot read (`walk.bad_commit`, `walk.bad_tree`, `walk.bad_tag`), an object the wants reach that is not stored and the client does not have (`walk.absent`), an id trees name both as a file and as a directory (`walk.file_and_tree`). An answer it cannot go on from (`walk.partial`) is the host's. None is answered by sending less. Each is a row of the [selection's table](#differences-a-fetchs-selection-and-plan).

#### Measured: the selection and plan

Measured by `scripts/bench-select.sh` on the store of 51,000 commits `scripts/bench-walk.sh` makes: a release build on an Apple M4 Pro, 2026-11-20, three runs each. `docs/perf.md` says what each number is.

| | TypeScript | Rust |
| --- | --- | --- |
| A clone's choice and plan, 152,000 objects | 1,148 to 1,199 ms | 1,035 to 1,085 ms |
| Held once the plan is made | 10.9 MiB of heap | about 14 MiB: 0.5 to 0.7 MiB of heap and 13.25 MiB of its own |
| A fetch 100 commits behind, 304 objects | 7 ms | 7 ms |

### gc's marking

gc's marking goes through the Rust's `walk::Reach` (`Scope::Everything`) and its verdict on each stored object, `Reach::mark`. In the addon these are `ReachWalk`, made with the scope `everything`, and its `mark`. `format/marked.ts`'s `rustMark` drives it. It reads what the TypeScript's `reachable` reads, with the same queries, unmetered as gc has always been:

1. The refs' ids, which gc.ts pages as before, handed to the walk 2,000 a call.
2. Then a step of 400 ids (`READ_BATCH`), looked up by `lookUp` (every type):
   - The blobs are answered as there, and not read (`b`).
   - The bodies of the commits, trees and tags are read by `d.objects` and inflated in JavaScript (Node's zlib).
   - They are answered as they come: at most `RUN_BYTES` of records a call, as the fetch's driver does (`Answers`). A tree of 10 MiB goes in a call of its own. A level of thousands of trees is never held at once.
   - Every id the query did not return is answered missing.
3. Then gc pages the objects (2,000 a query, `MOVE_ROWS`, each with its type), the deltas and the quarantine, as before. It asks the walk of each page in one call:
   - `mark` for the objects: a byte each, 1 to keep, 0 to delete, which the core decides;
   - `reached` for the deltas and the quarantine, which have no type.

A verdict of another number or value is thrown, never read as dead.

#### Its memory

Its memory is bounded by `GC_WALK_BYTES` in `format/marked.ts`, 256 MiB, about 31 bytes an id as measured (8 million objects; `docs/perf.md`). Past it, the walk is refused as a limit (`walk.too_large`, a `LimitError`). The TypeScript's marking has no bound of its own.

#### It fails closed

gc must fail closed. So every error of a marking stops gc before it writes or deletes anything. So does the core's refusal of a stored commit, tree or tag that trees name only as a file (`walk.unfollowed`). The walk meets a tree's files without reading them, so what is below such an object was not met, and would be called dead. Only stored data a push refuses holds one.

gc throws the marking's error as it is, before its first write, and logs nothing, as before the switch:

- Every table is as it was, the `gcNeeded` mark and the quarantine included, so `needsGc` says what it said before.
- A gc a write asked for is scheduled again on the host's next start or write. It is refused again until the stored data or the limit changes.
- A seal whose gc throws fails its make, whose repository is destroyed.

So under `rust` (and `both`, where either side's refusal refuses), a fork or a clone that keeps only the default branch now fails where the Rust's marking refuses. Such a fork or clone is a `seal` with `defaultBranchOnly`, which runs a gc once it has dropped the other refs. It fails:

- on stored data a push would have refused (the rows of the [gc table](#differences-gcs-marking) that refuse the gc);
- or on a repository past the walk's limit. Scaled by four from what the fetch's 64 MiB holds, that is about 10 million ids met for a line of commits, 5.1 million where each commit names 8 parents, and 4.1 million where the ids all come as refs (8 million at the 31 bytes an id gc's own store measured).

The TypeScript would have marked such a repository and gone on, and the fork or clone been made.

Its errors:

- A body that cannot be read (`walk.bad_commit`, `walk.bad_tree`, `walk.bad_tag`) and the refusal of a tree named as a file are `InputError`s.
- The limit is a `LimitError`.
- The host's own errors stay the addon's.

`marked.test.ts` checks that each path leaves every table as it was, row for row.

#### Measured: gc

Measured by `scripts/bench-gc.sh` on a store of 200,225 objects: a release build on an Apple M4 Pro, 2026-11-20, three runs each (`docs/perf.md`).

| | TypeScript | Rust |
| --- | --- | --- |
| A gc took | 3,433 to 3,455 ms | 2,926 to 2,939 ms |
| Held as gc pages the objects | the `Set`: 15.7 MiB of heap | the walk: 5.89 MiB of its own |

### A push's check

A push's check goes through the Rust's `walk::Check`, the addon's `CheckWalk`. `format/checked.ts`'s `rustChecks` drives it as the core's module doc says. So it reads what the TypeScript reads, in the same order, and charges the meter in the same order. A root is a move's target, handed to the check to walk from.

1. One `CheckWalk` a call of `moveRefs`, made at its first root.
2. For each move, its target is handed in (a branch's must be a commit).
3. Then a step of one id at a time, which hands out the ids in `walkGraph`'s order exactly:
   - The push's own objects are answered at once. A body is charged to the meter first, as the TypeScript charges it.
   - The rest are held back until the step says `wait`. Then they are looked up 400 at a time (`lookUpForCheck`) and answered: missing; out of quarantine, as whole of its type; a blob in quarantine, as there and not read; a commit, tree or tag in quarantine, with its body. A body is read as the TypeScript reads it, and handed over in runs of at most `RUN_BYTES` (`Answers`, as the fetch's driver does).
4. When the step says `special`, the verdicts kept on its special files are read once (`d.verdicts`, through the store, which has made them the mode's first, [above](#kept-verdicts-when-the-mode-changes)). Each file is answered with its kept verdict (`kept`, which keeps nothing new), or with its blob's bytes (`judge`, which says what to keep: no problem or the problem). What is to be kept is written once every call into the check has returned (`INSERT OR REPLACE INTO special`), so a check that failed keeps nothing.
5. Settled, the move is refused with the core's text (`refusal`), or moves, and `checked` leaves quarantine.

#### Its memory

The check's memory is bounded by `CHECK_BYTES` in `format/checked.ts`, 64 MiB. A push of 100,001 objects and 1,001,000 names settles within 15.6 MiB (`crates/format/src/walk/check.rs`). Past the bound, the move is refused with the limit's text (`walk.too_large`), and the graph is forgotten, as past the meter. This is the row of the [push check table](#differences-the-push-check).

#### Its errors

- Any other error of the check refuses the move with its code (`the check could not finish (walk.cycle)`), and closes the check. A new one is made for the next move.
- An error of the storage is thrown, and the call's transaction rolls back.
- `moveRefs` closes its checks on every path. A close that throws fails the call.

`checked.test.ts` holds each path: no ref moved, nothing published, no verdict kept, every check closed.

#### Measured: the check

Measured by `scripts/bench-check.sh` on a first push of 48,222 objects (`bench-gc.sh`'s history cut to 12,000 commits, the most one push may bring): a release build on an Apple M4 Pro, 2026-11-20, three runs each (`docs/perf.md`).

| | TypeScript | Rust |
| --- | --- | --- |
| The check took | 827 to 840 ms | 263 to 274 ms |
| Held once settled | the graph: 28.1 MiB of heap | the check: 6.29 MiB of its own, beside 3.5 to 3.7 MiB of heap |

### Three decisions that follow git as far as it can be followed

Three decisions follow git where it can be followed, and say where it is not.

#### A ref name that is not UTF-8

A pushed ref name that is not UTF-8 is refused for that ref (`ng <name> ref name is not UTF-8`), under `rust` and `both`. git takes any bytes its check allows. But the store keys refs by string, and the TypeScript decodes such a name with replacement characters, moving another ref than the one named. The check is the core's `request::ref_name_str`, which the addon applies to each command's name (`text`, null for a name that is not UTF-8). Here grove is stricter than git.

The same bug can come by the file API's door: a name given as a string that is not well-formed (a lone surrogate, which has no UTF-8, and which SQLite would store as U+FFFD). It is refused in every mode where every ref move's name is checked: the switch's `validRefName`, before either implementation.

- It is refused for a move ("invalid ref name") and for a commit's branch.
- A read that takes a ref (`resolve`, `read`, `stat`, `list`, `log`, `diff`) finds nothing at such a name, as at a ref that does not exist (files.ts's `resolve`).
- A create's default branch must be a branch name (`init`).
- `unbundle` refuses a bundle whose ref name is not UTF-8. It decoded such a name with replacement characters before.

The other doors hand on names the store already holds, which SQLite gives back as well-formed strings and the store writes as their UTF-8, unchanged: the refs listed, the advertisement and an ls-refs' answer, a bundle's head, a fork (a copy of its source's database), and the names in a move's results and a hook's changes, which are the moves' own, checked.

#### A push from a shallow clone

A push from a shallow clone is read under `rust` and `both`: its `shallow <id>` lines are checked and skipped, as git's receive-pack does. Whether the pack and what the store holds reach every commit is the store's walk's to say. Under `ts` it is refused, as before (a 400).

#### The advertisement says only what the parsers take

A test of the core (`checks_crafted.rs`) sends what a client sends for each capability advertised, and for each feature a v2 capability's value lists (`ls-refs=unborn`'s `unborn`; a `fetch=shallow` would be tested as `shallow`). It fails:

- if one is refused;
- or if one of these is ever advertised: one the parsers refuse on purpose, as a capability or as a feature of one (`deepen`, `wait-for-done`, `server-option`, `shallow`, `push-cert`), or one they would ignore (`atomic`, `push-options`).

The advertisement's bytes equal the TypeScript's (`switch.test.ts`). git's own `ls-remote` and `push --dry-run` read them as they read git's server's (`requests_git.rs`).

### Benchmarks

Build with `--release` first.

- `pnpm --filter grove-format-napi bench` times hashing through the TypeScript and through the addon.
- `pnpm --filter grove-format-napi bench:ingest [repository...]` times reading a repository's whole history as one pack through each, with the addon's first pass and longest step, and the longest stretch each blocks the event loop when read as a push reads.
- `pnpm --filter grove-format-napi bench:requests` times, through each, reading a v2 fetch with 256 haves and an ls-refs with 30,000 prefixes over 30,000 refs, and writing 100 MiB of side-band packets a 1 MiB chunk at a time.
- `pnpm --filter grove-format-napi memory:hostile [ts|rust|both...]` measures the peak memory of a fresh process that is sent `scripts/e2e.sh`'s hostile requests in each mode, three runs each.
- `pnpm --filter grove-format-napi bench:bindings [repository...]` covers the WebAssembly binding too ([below](#measured-the-three-implementations)).

## The WebAssembly binding

`crates/format-wasm` is the same core as a WebAssembly module, with the addon's interface. Both packages hold one `index.d.ts`, byte for byte, and one test suite, `test/bindings`, runs against each. It is for a runtime that cannot load a Node addon. Nothing imports it yet, and `GROVE_FORMAT` does not choose it.

### Building it

`scripts/build-wasm.sh [--release]` builds it; `pnpm --filter grove-format-wasm build` runs the script.

1. cargo builds for `wasm32-unknown-unknown`.
2. The `wasm-bindgen` command writes the JavaScript glue beside the module into `crates/format-wasm/pkg/`, where its loader, `index.js`, finds it. The glue is target `web`: an ES module that instantiates the module it is handed, so that Node loads it from a file, and a bundler or an edge runtime can hand it a compiled module. It is built with the function that resets its state, which the loader uses after a trap.

The command's version must be the `wasm-bindgen` crate's that `Cargo.lock` pins, 0.2.129: `cargo install wasm-bindgen-cli --version 0.2.129 --locked`. The script says so when it is not.

`scripts/build-wasm.sh --trapping` builds a debug module with feature `trapping`, whose one more export panics, into `crates/format-wasm/pkg-trapping/`. It is for one test (`crates/format-wasm/test/trap.test.ts`). Neither directory is committed.

### Loading it without a file system

`index.js` reads the module's file with `node:fs`, so it is for Node. For a runtime without a file system (a bundler's output, an edge runtime), the package exports what `index.js` binds, none of which imports anything:

- `grove-format-wasm/instance` (the loader's `bind`);
- `grove-format-wasm/glue`;
- `grove-format-wasm/module.wasm`.

Such a runtime calls `bind(glue, module)` with the module it compiled, and uses its `api`. The glue holds one instance, so the binding is kept with it: a second `bind` of one glue returns the first's binding (`crates/format-wasm/test/trap.test.ts`). `crates/format-wasm/test/package.test.ts` does so in Node, from a compiled `WebAssembly.Module`. No bundler or edge runtime is run here.

### What it does differently from the addon

Each is stated and tested in `crates/format-wasm/src/lib.rs`.

- **Sizes are at most `MAX_SIZE`, 2^32 - 1.** This holds for `maxPackBytes`, `maxObjectBytes`, `maxBaseBytes`, a step's budget, a request's bound's `lines` and `bytes`, a side-band's packet size, and a walk's `maxBytes` and a step's `maxIds` (`ReachWalk`; `test/bindings/reach-walk.test.ts` gives each 2^32, which the addon takes). The addon's `MAX_SIZE` is 2^53 - 1. Both export theirs, and refuse more, `Infinity` too. So the switch's "no limit" (2^53 - 1) would be refused for them. `maxTotalBytes`, which counts what a whole read costs, takes up to 2^53 - 1 in both.
- **Bytes of 2 GiB or more cannot be copied into the module.** No allocation on wasm32 is larger. They are out of memory, blamed on the host, unless the core refuses them by their length before any copy is made, as it refuses them in the addon: a pack over its limit, a base not asked for or over the total or the room, a special file too large to read, data too long for a pkt-line, and data to put in side-band packets of a size with no room.
- **A request's body is copied only as far as its bound lets the core read it** (`pktline::Bound::reach`), so a push's pack is not copied to read its commands (`crates/format-wasm/test/memory.test.ts`). It answers as in the addon, whatever its length.
- **Bytes of 2 GiB or more that no limit bounds are out of memory.** They cannot be copied into the module (no allocation on wasm32 is larger), unless the core refuses them by their length before any copy, as above. Where no limit bounds them, that is an object to hash or check, a tree whose special files are listed, a name, ref names to match, HEAD and the refs to advertise, and data for side-band packets. The addon reads these where they lie; the WebAssembly binding says out of memory (`test/bindings/checks.test.ts`, `test/bindings/requests.test.ts`).
- **Every buffer is copied in once, and every byte vector of a batch out once.** The addon reads in place and moves vectors out.
- **A panic is a trap.** After it, the loader throws the instance away, and replaces it as soon as no call into it runs. The call throws `wasm.trap`. Every object that instance made throws `wasm.dead`, but `charged`, which says what its reader had charged when its last call before the trap returned, as the addon's does after a panic. So the [accounting](#what-it-charges) holds, with a trap for a panic.
- **The module's memory never shrinks.** It keeps what its largest pack took (38.4 MiB after a pack of 32 MiB, measured).
- **V8 is not told what a reader holds.** So a reader that is forgotten rather than closed waits for an ordinary collection.
- **A buffer resized by the call's own getters.** Only a caller that changes its own arguments during the call can see this one. A `Uint8Array` that a resize of its buffer left out of bounds is refused by both (`InvalidArg`, "a Uint8Array that ends past its buffer"). But if a getter of the same call's bound is what resizes the buffer, the two differ. The addon, whose loader looked at the bytes before napi read the bound, reads them as no bytes. The WebAssembly binding, whose loader reads the bound first, refuses them.

### Measured: the three implementations

`pnpm --filter grove-format-napi bench:bindings [repository...]` times hashing, and reading a repository's whole history as one pack, through the TypeScript, the addon and the WebAssembly binding, three runs each. It prints the module's size. Build both with `--release` first.

On an Apple M4 Pro, 2026-11-19, release builds, the fastest of three runs:

| Work | TypeScript | Addon | WebAssembly |
| --- | --- | --- | --- |
| Hashing 100,000 blobs of 1 KiB | 114 ms | 77 ms | 288 ms (its copies in and out, and the crossings to read each argument) |
| Hashing 1,000 of 1 MiB | 528 ms | 564 ms | 1,842 ms (SHA-1 in WebAssembly has none of the processor's SHA instructions, which Node's and the addon's use) |
| Reading fern's history, a pack of 35.2 MiB and 26,313 objects | 2.11 s | 2.55 s (first pass 567 ms, longest step 115 ms) | 3.42 s (first pass 733 ms, longest step 117 ms) |
| Reading grove's, 1.6 MiB | 271 ms | 291 ms | 354 ms |

The module is 269,934 bytes (92,133 gzipped at level 9), and its glue 19,146, built without `wasm-opt` (2026-11-20).

The loader's own reading of each byte array (the engine's getters, and a new `Uint8Array` over the bytes) costs about 2 percent in hashing 100,000 blobs of 1 KiB: 192 and 193 ms before it, 195 and 196 ms after. These were run in turn in one session, the fastest of seven runs each (2026-11-20; another session, busier, gave 290 and 295).

## Where the Rust and the TypeScript differ

The Rust is the default; `ts` keeps the TypeScript's answers. So each row below is a change a server sees when it moves from `ts` to the default, and `both` logs each.

The tables list every input that a push, a fetch or a commit through the file API can reach on which the two implementations give different answers, as far as the evidence below reaches. There are 98 rows, and 96 are counted: two of a fetch's selection's are not, as [their section](#differences-a-fetchs-selection-and-plan) says. Under `both`, each counted row is one difference, and the suite has no other.

### The evidence

**Requests.** `request-differences.test.ts` holds the evidence for requests, which is coverage, not a proof.

- A grammar of what a client sends (`packages/store/test/request-grammar.ts`) makes 7,166 requests. It starts from ten requests git sends: three pushes, a v2 ls-refs, two fetches and a flush alone, and a v0 clone, fetch and negotiation. It makes every change to one of their lines, its framing or its ids: spaces of each kind before, after and inside it, a NUL, 0xff, case, bytes after an id, a line of another section or of none, a line deleted, repeated, swapped, a flush or a delim put before it, and each capability.
- Each request is read by both and compared field by field:
  - the outcome (read, refused for the input, refused for a limit);
  - each field both read (a push's commands and where its pack begins; a v2 command, its wants, haves and flags, which of six refs an ls-refs lists; a v0 fetch's wants, how its negotiation ended, `ofs-delta` and framing);
  - and what each charged.
- Each row says which of these it lets differ (`ROWS` in the grammar). A change is named by a row from the change alone (`rowOf`, never from the answers) exactly when it is read differently, and then it differs in nothing its row does not let differ. 4,758 changes are.
- The 325 changes to the shallow push that leave its shallow line first are judged otherwise. The TypeScript refuses each (the shallow line). The Rust must read each as it reads the same push without that line, with one line and 53 bytes more charged.
- Then 4,000 pairs of changes, drawn with a fixed seed. 202 are judged without the shallow line in the same way. Of the rest, each of the 2,420 read differently differs only in what the rows of its two changes let differ. A change's row counts only where a change of its kind is read differently alone. Two pairs make a difference neither change makes alone, and the test names them for it.
- A sample is judged by git: every 23rd of the 7,166 requests, 312, with a real repository's ids in place of the grammar's. Each is sent to `git upload-pack --stateless-rpc` (protocol v2 or v0) or `git receive-pack --stateless-rpc`, and through `gitHttp` under `rust`. The test runs under `rust` alone, which `pnpm test` with the addon built is, in about 15 seconds. The two must answer alike: a push's refs each `ok` or `ng`; a fetch's nothing, NAK, a pack or the refs listed. git's v0 ACK of a have it holds counts as grove's NAK, since grove does not negotiate under v0.
- The exceptions are ten that the sample names:
  - each where grove refuses what it does not advertise or cannot key: `server-option`, `wait-for-done`, `deepen-since`, a v2 `shallow`, a v0 `deepen` and `shallow`, a ref name that is not UTF-8;
  - or where it ignores what it does not advertise: an atomic push, which git advertises; a push asking for no `report-status`, which git answers with no report and grove, in every mode, reports.
- The rest of the 7,166 git did not see with real ids. What the grammar does not make, no test reaches.

**Packs and objects.** Each pack and object is pushed through `Repository.receive`, and each request is sent through `gitHttp`, in a test that states git's verdict, checked with real git. For a request, the same bytes go to `git upload-pack --stateless-rpc`, under protocol v2 or v0, or `git receive-pack --stateless-rpc`.

git reads a `.gitmodules` through a C `char`, which is signed on x86 and Apple's arm64 and unsigned on Linux's arm64. For a `.gitmodules` with 0xff, the test states both verdicts and checks this platform's with real git. The other came from git 2.50.1 built with `-funsigned-char`.

**Where each table's tests are:**

- the pack's rows: `packages/store/test/numbers.test.ts`;
- the checks' rows: `packages/store/test/differences.test.ts`, but for the date, in `numbers.test.ts`;
- the requests' rows: `packages/store/test/request-differences.test.ts`, but for a want of more than 40 hex digits, in `limits.test.ts`;
- the fetch walk's four: `packages/store/test/reached.test.ts`. Three are reached only by stored data no push makes (a test writes it into the database). The fourth is the limit on the Rust's walk's memory, which a history a push can make reaches;
- gc's marking's eleven: `packages/store/test/marked.test.ts`. Ten are reached only by stored data no push makes. A test writes it into the database out of quarantine, as old stored data would be, checks that a push of it is refused (by `fsckObject` or by `Repository.receive`), and states what `git rev-list --objects --all` says of a repository of the same objects. In each of the ten, the Rust keeps at least what the TypeScript keeps, or refuses the gc. The eleventh is the limit on the Rust's walk's memory.

### How to read a row

- The Test column gives the test's name (its start, where it ends in "...").
- A gc's row gives what grove keeps. "refuses the gc" deletes nothing and takes nothing out of quarantine.
- A request's row gives grove's answer. "refused" is a 400, a push's unpack line or git's `ERR` line. git's "refused" is its server dying (exit status 128) or hitting a `BUG`, which aborts it.

### Differences: pack format

Seven rows.

| Input | git | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- | --- |
| A pack entry's size padded to 9 bytes with bytes that add nothing | reads it (its object reader stops at 9) | reads it | refuses it ("a number over 8 bytes") | "padded to 9 bytes with bytes that add nothing: ..." |
| A delta's size padded to 9 or 10 bytes (the test: a base's size of 10) | reads it | reads it | refuses it ("delta size varint over 8 bytes") | "a delta whose base's size is padded to 10 bytes ..." |
| A delta of 2 bytes, under 4 | refuses it (index-pack: "failed to apply delta") | refuses it | reads it | "a delta of 2 bytes, under the 4 git requires: ..." |
| A pack whose signature is `\xd0ACK` | refuses it ("pack signature mismatch") | refuses it | reads it as `PACK` (ASCII decoding clears the high bit) | "\\xd0ACK: git refuses it ..." |
| A pack whose header counts one more entry than it holds, its checksum's bytes read as an entry's size over the per-file limit (the test: 49 bytes, `maxFileBytes` 100) | refuses it (index-pack: "pack has bad object at offset 29: inflate returned -3") | refuses it as the pusher's input ("pack entry at 29 is cut short") | refuses it as a limit ("an object of 0.0 MiB, over the limit of ... per file"): it reads the 20-byte checksum as an entry | "one more entry than it holds, the checksum a size over the per-file limit: ..." |
| The same pack, the size over what the request's meter has left | refuses it, as above | refuses it as the pusher's input, as above | refuses it as a limit ("the request inflates to over ... MiB") | "one more entry than it holds, the checksum a size over what the request's meter has left: ..." |
| A pack with a right count whose one entry is a ref-delta with its base's id cut short, its size over the per-file limit (the test: 35 bytes, `maxFileBytes` 100) | refuses it | refuses it as the pusher's input ("pack entry at 12 is cut short") | refuses it as a limit ("an object of 0.0 MiB, over the limit of ... per file"): it takes the id from the checksum's bytes | "a ref-delta whose base id the pack cuts short ..." |

### Differences: object checks

One row.

| Input | git | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- | --- |
| A commit dated 2^63 - 1 | takes it (`date_overflows`) | takes it | refuses it ("date out of range") | "2^63 - 1: git takes it ..." |

### Differences: special files

Eleven rows, each a `.gitmodules`.

| Input | git | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- | --- |
| `.gitmodules`: a vertical tab before a `path` of `-x` | takes it (its `isspace` is not ASCII's) | takes it | refuses it | ".gitmodules, a vertical tab before a path that is an option: ..." |
| `.gitmodules`: a form feed before a section (`[submodule ".."]`) | takes it, as above | takes it | refuses it | ".gitmodules, a form feed before a section header: ..." |
| `.gitmodules`: `url = ../x%0a:evil`, an escaped newline before a relative URL's first colon | takes it (`url_decode` leaves what is before the colon) | takes it | refuses it | ".gitmodules, an escaped newline before a relative url's colon: ..." |
| `.gitmodules`: `url = http::file:///x` | takes it (`url_normalize` allows a `file://` URL without a host) | takes it | refuses it | ".gitmodules, an http:: url of a file:// url without a host: ..." |
| `.gitmodules`: `url = http::file://` | takes it, as above | takes it | refuses it | ".gitmodules, an http:: url of file:// alone: ..." |
| `.gitmodules`: `url = https://h/a%0a/../x` | takes it (it looks for a newline in the URL normalized, which drops a segment `..` removes) | takes it | refuses it | ".gitmodules, an escaped newline in a segment a .. removes: ..." |
| `.gitmodules`: `url = https://h/a%0a/..` | takes it, as above | takes it | refuses it | ".gitmodules, an escaped newline in the last segment but a .. that removes it: ..." |
| `.gitmodules`: `url = https://h/..\xff` | refuses it where `char` is signed (0xff reads as the end of the file, and the URL goes above its root; this Mac); takes it where unsigned | refuses it ("disallowed submodule url": it refuses what either reading refuses) | takes it (0xff is a byte) | ".gitmodules, 0xff after a url going above its root: ..." |
| `.gitmodules`: `path = \\\xff-x`, a backslash and 0xff | refuses it where `char` is signed (the 0xff after the backslash reads as a newline, a line continuation, and the path goes on to `-x`); takes it where unsigned (an escape git does not know) | refuses it ("disallowed submodule path") | takes it | ".gitmodules, 0xff after a backslash, then a path that is an option: ..." |
| `.gitmodules`: a line of `\r\xff`, then `[submodule ".."]` | refuses it where `char` is signed (reading past a CR for a LF, git drops the 0xff and reads on to the bad name); takes it where unsigned (0xff starts a line git cannot parse) | refuses it ("disallowed submodule name") | takes it | ".gitmodules, 0xff after a CR, then a bad name: ..." |
| `.gitmodules`: `[submodule ".."]`, then a line of `\tpath\xff` (the same verdicts for `\tx \xff`, 0xff after the spaces that follow a key, and for `\tx = \\\xff`, under the same name; the test: the first) | refuses it where `char` is signed (0xff ends the key's name, so `path` is a bare key and the bad name is checked, `gitmodulesName`); takes it where unsigned (a line it cannot parse, only noted) | refuses it ("disallowed submodule name") | takes it | ".gitmodules, 0xff after a bare key, under a bad name: ..." |

### Differences: pushes and pkt-lines

Ten rows.

| Input | git | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- | --- |
| A push from a shallow clone: a `shallow <id>` line before its command | reads it (`ok`) | reads it, the line checked and skipped (`ok`) | refuses the push ("protocol error: expected old/new/ref", a 400) | "a push from a shallow clone, its shallow line first: ..." |
| A push whose ids are in uppercase | reads them (`ok`) | reads them | refuses the push (a 400) | "a push whose ids are in uppercase: ..." |
| A push naming a ref with a space (the same for a tab, a CR, a newline, a vertical tab or a form feed in the name or after it, and for an empty name, which `requests_git.rs` finds git and the Rust read alike) | refuses that ref ("funny refname") | refuses that ref ("invalid ref name") | refuses the push (a 400) | "a push naming a ref with a space: ..." |
| A push naming a ref with a Unicode space (`refs/heads/a` U+00A0 `b`; U+2028 too, and U+3000 and U+FEFF, which JavaScript's `\s` counts) | takes it (`ok`: every byte from 0x80 up is allowed) | takes it | refuses the push (a 400) | "a push naming a ref with a Unicode space: ..." |
| A push whose capabilities name another object format (`object-format=sha256`; the same for `object-format` with no value, `object-format=SHA1`, and either on a later command's capabilities) | refuses it | refuses it ("unsupported object format", a 400) | takes it | "a push naming another object format: ..." |
| A push whose commands end without a flush | refuses it | refuses it ("the request ends before its flush", a 400) | takes it, the pack empty | "a push whose commands end without a flush: ..." |
| A push whose commands end at a delim (the same for a response end, `0002`) | reads the commands, and the pack after it (`ok`: `read_head_info` stops at any packet that is not a line) | as git | refuses the push (a 400) | "a push whose commands end at a delim: ..." |
| A push naming a ref that is not UTF-8 (`refs/heads/\xff`) | takes it (in a reftable repository; a Mac's filesystem refuses the file name) | refuses that ref ("ref name is not UTF-8"): stricter than git | makes `refs/heads/` U+FFFD instead | "a push naming a ref that is not UTF-8: ..." |
| A push making a ref of one part under `refs/` (`refs/x`; `refs/@` too) | refuses that ref ("funny refname"), and takes deleting `refs/x` | refuses it ("invalid ref name"), and takes deleting `refs/x`, as git | makes it | "a push making a ref of one part under refs/: ..." |
| A pkt-line of 65,524 to 65,535 bytes (the test: 65,530, a v2 ref prefix; the same in a push's command or a v0 request) | refuses it ("bad line length") | refuses it | reads it | "a pkt-line of 65,530 bytes, over the 65,523 git reads: ..." |

### Differences: protocol v2

Twenty-four rows.

| Input | git | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- | --- |
| v2: a capability grove does not advertise (`bogus`; `server-option`, which git advertises and takes; the same for an empty line, a capability with a space before it, and an argument before the delim or with no delim) | refuses it | refuses it ("unknown capability") | ignores it | "a capability grove does not advertise: ..." |
| v2: a command with a space at its start or end (`command=ls-refs `; the same for a tab, a CR, a second newline or U+00A0 there, and for one before it) | refuses it | refuses it | trims it, and reads the command | "a command with a space at its start or end: ..." |
| v2: a command with a NUL in it (`command=ls-refs\0y`) | reads what is before the NUL (`ls-refs`) | reads what is before the NUL | refuses it ("unknown command", a 400) | "a command with a NUL in it: ..." |
| v2: two commands | refuses them | refuses them | reads the first | "two commands: ..." |
| v2: a flush alone (the same with bytes after it, for no request at all, and for a first packet cut short, which git's server peeks at allowing the input to end) | reads it, and answers nothing | reads it, and answers nothing | refuses it ("unknown command", a 400) | "a flush alone: ..." |
| v2: another object format (`object-format=sha256`; the same for `object-format` with no value, or with a space after its value, and for `sha1` then `sha256`) | refuses it (it refuses no value and a name it does not know as it reads the line, and compares the last name it knows once the head is read: `sha256` then `sha1` it reads, as the Rust and the TypeScript do) | refuses it | ignores it | "another object format: ..." |
| v2: a response end (`0002`) in the head | refuses it (`BUG: unexpected response end packet`: it aborts) | refuses it ("unexpected response end packet") | reads it as a delim | "a response end in the head: ..." |
| v2: a second delim (the same for a response end among the arguments, where git wants the flush) | refuses it | refuses it | reads the delim as an argument, and ignores it | "a second delim: ..." |
| v2: a request that ends without its flush | refuses it | refuses it | reads what it has | "a request that ends without its flush: ..." |
| v2: an argument ls-refs does not take (`bogus`; the same for `want <id>` and an empty line) | refuses it ("unexpected line") | refuses it ("unexpected line") | ignores it | "an argument ls-refs does not take: ..." |
| v2: an ls-refs argument with a space at its end, or two newlines (the test: `peel `; the same for ` peel` and `peel` with a second newline) | refuses it (it takes one newline off a line, and nothing else) | refuses it | trims it, and reads `peel` | "an argument with a space at its end: ..." |
| v2: an ls-refs argument with a NUL in it (`ref-prefix refs/heads/\0x`; the same for `peel\0y`, which no answer here shows) | reads what is before the NUL, and lists `refs/heads/main` | reads what is before the NUL | reads the whole line, a prefix no ref starts with, and lists nothing | "an ls-refs argument with a NUL in it: ..." |
| v2: a ref-prefix with a space at its end (`ref-prefix refs/heads/ `) | keeps the space, and lists nothing | keeps it, and lists nothing | trims it, and lists the branches | "a ref-prefix with a space at its end: ..." |
| v2: an empty ref-prefix beside another (`ref-prefix ` after `ref-prefix refs/heads/`) | an empty prefix starts every name: lists HEAD and the branches | lists them | trims it to `ref-prefix`, which is no prefix, and lists the branches alone | "an empty ref-prefix beside another: ..." |
| v2: a ref-prefix that is not UTF-8 (`refs/heads/` and 0xff), beside a branch named U+FFFD | compares bytes, and lists nothing | lists nothing | decodes 0xff as U+FFFD, and lists that branch | "a ref-prefix that is not UTF-8, beside a ref named U+FFFD: ..." |
| v2: an argument fetch does not take (`deepen 1`, which git advertises and takes; `bogus`, which git refuses) | takes `deepen` | refuses it ("unexpected line") | ignores it | "an argument grove does not take: deepen: ..." |
| v2: a fetch argument with a space at its start or end (`done `; the same for ` want <id>`, and `thin-pack` and a tab) | refuses it | refuses it | trims it, and reads `done` | "a fetch argument with a space at its start or end: ..." |
| v2: a fetch argument with a NUL in it (the test: `done\0y`) | reads what is before the NUL (`done`) | reads what is before the NUL | reads the whole line, and no `done` | "a line with a NUL in it: ..." |
| v2: a want in uppercase | reads it | reads it | refuses it as it plans the pack ("not an object id") | "a want in uppercase: ..." |
| v2: a want with bytes after its 40 hex digits (the test: a commit's id and 59,960 more; the same for an `x`, a NUL or 0xff after it) | reads its first 40, and sends the commit | reads its first 40 | refuses it ("not an object id: <the want>", its first 100 bytes) | "a want of 60,000 hex digits, a commit's id first: ..." (`limits.test.ts`) |
| v2: a want that is not an id (`want x`) | refuses it | refuses it as it reads it ("protocol error, expected to get object ID") | refuses it as it plans the pack ("not an object id") | "a want that is not an id: ..." |
| v2: a have in uppercase (without `done`; the same with it) | reads it, and sends the pack | reads it | refuses it as it looks for it ("not an object id") | "a have in uppercase: ..." |
| v2: a have with bytes after its 40 hex digits (`have <id>0`; the same for a NUL after it) | reads its first 40 | reads its first 40 | refuses it as it looks for it | "a have with bytes after its id: ..." |
| v2: a have that is not an id (`have x`) | refuses it | refuses it as it reads it ("expected SHA1 object") | refuses it as it looks for it ("not an object id") | "a have that is not an id: ..." |

### Differences: protocol v0

Eighteen rows.

| Input | git | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- | --- |
| v0: a line among the wants that is not a want (`shallow <id>`, which git advertises and takes; `bogus`, which git refuses) | takes `shallow` | refuses it ("protocol error, expected to get object ID") | ignores it | "v0: a shallow line among the wants: ..." |
| v0: a capability on a later want (`side-band-64k` on the second) | reads it, and sends side-band | reads it | reads the first want's alone, and sends the pack raw | "v0: side-band asked for on a later want: ..." |
| v0: no want, then `done` | answers nothing | answers nothing | sends a pack of nothing | "v0: no want: ..." |
| v0: wants and their flush, then nothing (the same for a first negotiation packet cut short, which git's server peeks at allowing the input to end) | answers nothing | answers nothing | answers NAK (and refuses the packet cut short, "truncated pkt-line") | "v0: wants and their flush, then nothing: ..." |
| v0: a want in uppercase | reads it, and sends the pack | reads it | refuses it as it plans the pack ("not an object id") | "v0: a want in uppercase: ..." |
| v0: a want with bytes after its 40 hex digits (`want <id>0`; the same for capabilities after the id with no space before them, or a tab, which git reads as capabilities: side-band) | reads its first 40, the rest as its capabilities | reads them as git does | refuses it as it plans the pack ("not an object id") | "v0: a want with bytes after its id: ..." |
| v0: a want that is not an id (`want x`) | refuses it | refuses it as it reads it ("protocol error, expected to get object ID") | refuses it as it plans the pack | "v0: a want that is not an id: ..." |
| v0: wants that end without their flush | refuses them ("the remote end hung up") | refuses them ("the request ends before its flush") | answers NAK | "v0: wants that end without their flush: ..." |
| v0: a want line JavaScript trims and git does not (a vertical tab after its last capability, `side-band-64k`; the same for U+00A0 there, and for a space before `want`, which git refuses) | does not read the capability (git's `isspace` is four bytes), and sends the pack raw | as git | trims it, and sends side-band | "v0: a want line JavaScript trims and git does not: ..." |
| v0: a want line with a NUL in it (`side-band-64k\0x`; the same for a NUL right after the id, after which git reads no capability) | reads what is before the NUL, and sends side-band | as git | reads the whole line: no side-band (and no id, for a NUL after it) | "v0: a want line with a NUL in it: ..." |
| v0: a capability with a value, or after a tab (`side-band-64k=1`; `ofs-delta`, a tab, `side-band-64k`) | reads it as the capability (`parse_feature_value`), and sends side-band | as git | splits at spaces alone, and sends the pack raw | "v0: a capability with a value, or after a tab: ..." |
| v0: haves that end without a flush or `done` (one have or more: with nothing after the wants' flush, the row above) | refuses them ("the remote end hung up") | refuses them ("the request ends before its flush") | answers NAK | "v0: haves that end without a flush or done: ..." |
| v0: a negotiation line that is neither a have nor `done` | refuses it | refuses it ("expected SHA1 list") | ignores it, and answers NAK | "v0: a negotiation line that is no have: ..." |
| v0: `done` with a space at its start or end (`done `; ` done`) | refuses it ("expected SHA1 list") | refuses it | trims it, and sends the pack | "v0: done with a space at its start or end: ..." |
| v0: `done` with a NUL in it (`done\0y`) | reads `done`, and sends the pack | as git | reads no `done`, and answers NAK | "v0: done with a NUL in it: ..." |
| v0: a have that is not an id (`have x`, then `done`) | refuses it ("expected SHA1 object") | refuses it | ignores it, and sends the pack | "v0: a have that is not an id: ..." |
| v0: a delim where the wants' flush is (the same for a response end, `0002`, and in the negotiation, where git answers NAK) | reads it as a flush, and sends the pack (`receive_needs` and `get_common_commits` stop at any packet that is not a line) | as git | reads no flush and no `done`, and answers NAK | "v0: a delim, which git reads as a flush: ..." |
| v0: lines after `done` (the test: a length of 3; the same for bytes that are no pkt-line, a flush or a have after it) | reads nothing after `done`, and sends the pack | as git | reads on to the next flush, charging what it reads, and refuses what is no pkt-line ("truncated pkt-line") | "v0: lines after done: ..." |

### Differences: the fetch's walk

Four rows.

| Input | git | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- | --- |
| A fetch's want below a ref, beside a ref at a tag with a line git cannot read: here one without `object` and `type` lines (only stored data a push would have refused: the test writes it into the database, and checks that `fsckObject`, the check a push makes of each object, refuses it); the same for a tag whose `type` is not a type (`commitx`), one with a space after its type, and one whose lines end in CR LF | `rev-list --all` refuses the repository ("bad object"), each of them; a v2 fetch sends the pack, checking no want's reachability | refuses the fetch (`walk.bad_tag`, git's `ERR` line) | passes over the tag, or follows its `object` line, and sends the pack | "a ref at a tag without object and type lines, ..." (`reached.test.ts`) |
| A fetch's want below a ref, beside a ref at a commit with a line git cannot read: here a parent line that is not hex (only stored data a push would have refused, as above); the same for a `tree` line that is not hex, a parent line with bytes after its id, and lines that end in CR LF | `rev-list --all` refuses the repository ("bad object"), each of them; a v2 fetch sends the pack | refuses the fetch (`walk.bad_commit`) | takes the line's text for an id no object has, or passes over the line, and sends the pack | "a ref at a commit whose parent line is not hex, ..." (`reached.test.ts`) |
| A fetch's want that only a ref at a commit whose parent line is in uppercase reaches, the want its parent (only stored data a push would have refused, as above); the same for a tag whose `object` line is in uppercase | `rev-list --all` lists the parent (git reads hex in either case); a v2 fetch sends the pack | reaches the want, and sends the pack | takes the line's text for an id no object has, and refuses the want ("not our ref") | "a ref at a commit whose parent line is in uppercase, ..." (`reached.test.ts`) |
| A fetch whose walk would hold more than `WALK_BYTES` (64 MiB) of ids: 2.51 million commits in a line, 1.27 million of 8 parents each, 1.02 million refs (the test: a limit of 4 KiB in place of 64 MiB, over 300 commits) | walks it | refuses the fetch as a limit (`walk.too_large`, git's `ERR` line) | walks it within the meter's `reach`, and answers | "where the TypeScript's walk answers: the same walk, the Rust's past its memory, ..." (`reached.test.ts`) |

### Differences: gc's marking

Eleven rows.

| Input | git | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- | --- |
| gc of a tree that names an id as a file, and a tree a level down that names it as a directory (only stored data a push would have refused: the test writes it into the database, and a push of it is refused) | `rev-list --objects --all` refuses the repository | reads it when it is named as a directory, and keeps what is below it | never reads it (it is in `seen` already, as a file), and deletes what is below it | "a tree that names an id as a file and, a level down, as a directory: ..." (`marked.test.ts`) |
| gc of a directory of mode `040000` (only stored data a push would have refused, "zero-padded mode"; the same for `40755` and `1040000`, "bad mode") | `rev-list --objects --all` lists what is below it (`canon_mode` reads it as a directory) | follows it by its mode's type bits, and keeps what is below it | keeps it as a file, and deletes what is below it | "a directory of mode 040000: ..." (`marked.test.ts`) |
| gc of a directory whose tree is missing, with a delta's row under its id (only stored data a push would have refused) | `rev-list --objects --all` refuses the repository | counts the id reached, and keeps the row | finds no object, and deletes the row | "a directory whose tree is missing, its id a delta's row: ..." (`marked.test.ts`) |
| gc of a ref at a tag with a line git cannot read: without object and type lines (only stored data a push would have refused; the same for a good `object` line beside `type bogus`) | `rev-list --objects --all` refuses the repository | refuses the gc (`walk.bad_tag`) | passes over the tag, and collects what is below it | "a ref at a tag with a line git cannot read: ..." (`marked.test.ts`) |
| gc of a ref at a commit whose parent line is not hex (only stored data a push would have refused; the same for a `tree` line not hex, a parent line with bytes after its id, and lines that end in CR LF) | `rev-list --objects --all` refuses the repository | refuses the gc (`walk.bad_commit`) | takes the line's text for an id no object has, or passes over the line, and collects | "a ref at a commit whose parent line is not hex: ..." (`marked.test.ts`) |
| gc of a ref at a commit with no tree line (only stored data a push would have refused) | `rev-list --objects --all` refuses the repository | refuses the gc (`walk.bad_commit`) | reads no tree, and collects | "a ref at a commit with no tree line: ..." (`marked.test.ts`) |
| gc of a ref at a commit whose parent line is in uppercase, the parent's commit no other ref reaching (only stored data a push would have refused; the same for a commit's `tree` line and a tag's `object` line in uppercase) | `rev-list --objects --all` lists the parent, and everything below the line (git reads hex in either case) | reads the line as git does, and keeps the parent | takes the line's text for an id no object has, and deletes the parent and what is below it | "a ref at a commit whose parent line is in uppercase, the parent's commit no other ref reaches: ..." (`marked.test.ts`) |
| gc of a ref whose id is in uppercase, at a commit no other ref reaches (no push and no call of the file API stores one: a ref's id is stored in lowercase; the same for a stored object's row whose id is in uppercase) | reads a ref's id in either case, and lists the commit | refuses the ids as not packed so (`napi.bad_ids`; a stored row's, `napi.bad_stored`), and gc deletes nothing | finds no object of that id, and deletes the commit and what is below it | "a ref whose id is in uppercase, at a commit no other ref reaches: ..." (`marked.test.ts`) |
| gc of a tree that names a stored tree only as a file (only stored data a push would have refused) | `rev-list --objects --all` lists the tree as a file and nothing below it | refuses the gc (`walk.unfollowed`): what is below the tree was not met, and would be called dead | keeps the tree, and deletes what is below it | "a tree that names a stored tree only as a file: ..." (`marked.test.ts`) |
| gc of a tree with an entry of an empty name (only stored data a push would have refused) | `rev-list --objects --all` refuses the repository | refuses the gc (`walk.bad_tree`) | reads the entry, and collects | "a tree with an entry of an empty name: ..." (`marked.test.ts`) |
| gc whose Rust walk would hold more than `GC_WALK_BYTES` (256 MiB): about 8 million objects, at the 31 bytes an id measured (the test: a limit of 4 KiB, over 300 commits) | collects | refuses the gc as a limit (`walk.too_large`): it writes nothing | marks it, and collects | "where the TypeScript's marking answers: the Rust's past its memory refuses the gc as a limit ..." (`marked.test.ts`) |

### Differences: the push check

One row.

| Input | git | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- | --- |
| A push whose Rust check would hold more than `CHECK_BYTES` (64 MiB): of the order of four million names (the test: a limit of 4 KiB, over a tree of 300 files) | takes it | refuses the move as a limit ("the walk would hold over 67108864 bytes"), and closes the check, its graph with it: the next move starts a new one | checks it within the meter's bytes, and moves the ref | "where the TypeScript's check answers: the same push, the Rust's past its memory, ..." (`checked.test.ts`) |

### Differences: a fetch's selection and plan

Eleven rows; nine are counted, each a test in `packages/store/test/selection-differences.test.ts` that fetches stored data through `Repository.send` and asks git (`git rev-list --objects`, the objects written with `hash-object --literally`). The first is not counted: `both` compares what is selected and planned, not what the meter was charged. The last no stored data reaches: an object deleted during a fetch, which gc's lock prevents. A committer time past 2^53 seconds, and the first row, a push can reach; the rest only stored data a push would have refused. The core's own tests are in `crates/format/tests` (`walk_select.rs`, `walk_select_git.rs`, `select_vectors.rs`); the selection's other answers are the TypeScript's, set for set and in order, over the cases of `select-vectors.ts`, and its statements are the TypeScript's, in order (`packages/store/test/selected.test.ts`).

| Input | git | Rust | TypeScript | Test |
| --- | --- | --- | --- | --- |
| include-tag, two tags that name one tag (not counted) | sends both and the tag | reads the tag named once: the next level holds each id once | puts it in the next level twice: the same rows, charged twice only where the copies fall in two batches of 400 | "the_one_difference_in_the_lookups_is_a_level_of_tags_that_names_an_id_twice" (`select_vectors.rs`) |
| A commit the selection reads (wanted, the client's, or at the border) with no tree line, or a parent line that is not hex | `rev-list --objects` refuses it ("bad object") | refuses the fetch (`walk.bad_commit`) | takes the line's text for an id no object has; with no tree line, lists an empty id as the tree, and fails writing the pack ("missing object") | "a wanted commit with no tree line" |
| A wanted tag whose `object` line cannot be read | refuses it | refuses the fetch (`walk.bad_tag`) | sends the tag and nothing below it | "a wanted tag whose object line is not an id" |
| An object the wants reach that is not stored, and that the client's walk does not reach | refuses it ("missing") | refuses the fetch (`walk.absent`) | leaves out a commit or tag and what is below it; lists a tree, and fails writing the pack ("missing object") | "a wanted commit whose tree is not stored" |
| A tree naming one id as a file and as a directory (the same a level apart, and on the client's side) | refuses it ("has tree mode, but is not a tree") | refuses the fetch (`walk.file_and_tree`) | reads the id once, as whichever it met first: as a file, nothing below it is sent | "a tree naming one tree as a file and as a directory" |
| A tree on the client's side answered as a commit or a tag (a directory naming a commit) | passes over it (`rev-list --objects W --not H` lists what H lacks) | passes over it: nothing below it is known, which sends more | reads its body as a tree's, and mostly fails ("truncated tree entry") | "a directory of the client's that names a commit" |
| The same on the side sent | refuses it | refuses the fetch (`walk.partial`) | reads its body as a tree's: fails, or, where the bytes read as a tree, sends what they name | "a directory to send that names a commit whose bytes read as a tree" |
| A directory of mode `040000` | goes into it (`canon_mode`) | goes into it, by its mode's type bits | sends it as a file, and nothing below it | "a directory of mode 040000" |
| A parent line, or a tag's `object` line, in uppercase hex | reads it | reads it, and sends what it names (the parents index's row of it, which is not an id, the driver drops) | takes the text for an id no object has, and sends nothing below it | "a parent line and a tag's object line in uppercase hex" |
| A committer time of more than 2^53 seconds, or one fsck refuses (`-5`, `+5`, `1e3`, `0x10`, `Infinity`) | its negotiation is its own; `rev-list` sends only what the client lacks | compares times as `u64`s, and reads the rest as 0 | compares doubles, and reads the rest as numbers | "a committer time git's fsck refuses (1e3)". No time changes more than how far the client's walk goes, and so how much is sent |
| A commit or tag the lookup found that `d.objects` no longer yields (no stored data reaches it) | — | refuses the fetch (`walk.partial`) | sends the commit without its tree | "an_answer_the_selection_cannot_go_on_from_is_partial" (`walk_select.rs`) |

### Where only the words differ

Some problems have TypeScript words that name the input at fault after them. For these, the Rust's words stop before it. The Rust's words are the core's `FsckError`, which the pusher is told under the default and `rust`, and under `both` where both refuse. The verdict is the same.

Under `both`, each such refusal is logged as `GROVE_FORMAT_WORDING` and not counted (`WORDED` and `wordedAlone` in `switch/check.ts`). For that:

- the two must name the same object and problem;
- they must leave the meters alike;
- what the TypeScript's text has beyond the Rust's must be one of the inputs of that kind the object holds: a tree's entries' modes or names, or a `.gitmodules`' submodule names or values as git reads them (`submoduleInputs`). The switch reads these from the object, the push's own in memory or the stored one. Where it cannot, the texts differ and the difference is counted.

No offset crosses the binding, so any input of the kind matches. `connect_vectors.rs` holds the exact relation: the input read from the object at the problem's offset.

The kept verdict on a special file is in the words of whichever wrote it (under `both`, the Rust's, where both judged it alike).

One row for each problem, since each is reached by a different input:

| Problem | Rust (the default) | TypeScript | Test |
| --- | --- | --- | --- |
| A tree entry's mode git does not write | `tree <id>: bad mode` | `tree <id>: bad mode 100645` | "a wrong type, and an object git's fsck refuses: ..." (`checked.test.ts`) |
| A tree entry's name (empty, `.`, `..`, with `/`) | `tree <id>: bad name` | `tree <id>: bad name "a/b"` | "agrees with git on 50 commits, tags and trees" (`fsck.test.ts`) |
| A name twice in a tree | `tree <id>: duplicate entry` | `tree <id>: duplicate entry "a"` | "a wrong type, and an object git's fsck refuses: ..." (`checked.test.ts`) |
| A submodule's name git refuses | `blob <id>: disallowed submodule name` | `blob <id>: disallowed submodule name: ../../hooks` | "a push in two steps, ..." (`checked.test.ts`) |
| A submodule's url git refuses | `blob <id>: disallowed submodule url` | `blob <id>: disallowed submodule url: -x` | "special files good, bad, and judged already ..." (`checked.test.ts`) |
| A submodule's path that is an option | `blob <id>: disallowed submodule path` | `blob <id>: disallowed submodule path: -x` | "agrees with git on every spelling of .git, .gitmodules and .gitattributes" (`names.test.ts`) |
| A submodule's update setting that is a command | `blob <id>: disallowed submodule update setting` | `blob <id>: disallowed submodule update setting: !rm -rf /` | "agrees with git on every spelling of .git, .gitmodules and .gitattributes" (`names.test.ts`) |

### Internal differences in a push's check, which no answer shows

A push's check reads otherwise in three ways no answer shows, which `checked.test.ts` states:

- **When verdicts are written.** The Rust writes the verdicts it keeps on special files once its root is settled; the TypeScript, as it judges each. So past a meter spent among them, the TypeScript has kept some and the Rust none ("a meter spent among special files: ..."). Under `both`, none is kept, a verdict being kept only where both reached it alike. That is as it was before the rule, when the TypeScript kept nothing there.
- **A special file whose blob is missing.** The TypeScript asks the store for the verdict and the bytes of a special file whose blob the walk found missing. The Rust hands out no such file.
- **An object found below itself.** Only ids that are not hashes make one. It fails the Rust's check (`walk.cycle`), where the TypeScript counts it whole there. No push reaches it: a push's ids are its objects' hashes.

Under `both`, where the Rust takes what the TypeScript refuses (the [special files](#differences-special-files) rows and the date, in [object checks](#differences-object-checks)), the push is refused. So is its retry, and a second move onto the same commit in one push. A ref moves only where both say ok, and the Rust's "no problem" on such a file is not kept ("both: a verdict on a special file is kept only where both judged it alike").

### Cases that are not differences

The other cases the Rust's tests name are not differences a push reaches, or not between the two.

- **A ref of one part under `refs/`** (`refs/x`, which `check_vectors.rs` names) is a row of [pushes and pkt-lines](#differences-pushes-and-pkt-lines). The store now checks every ref move's name through the switch.
- **Where the Rust is stricter than git for a request**, but for the name that is not UTF-8, it is because grove does not advertise what git takes. These are `requests_git.rs`'s `GROVE_REFUSES`: a v2 fetch's `deepen` and `wait-for-done`, a v2 `server-option`, a v0 `shallow` line. A client sends none of them to grove.
- **Where both are stricter than git** (`fsck_git.rs`'s `STRICTER` and the rest of `BY_PLATFORM`), grove refuses in every mode what git accepts. A push of each is tested beside git's verdict:
  - modes 100645 (`fsck.test.ts`);
  - modes 1100644 and 140000, an uppercase tree, parent or tag object id, a date after two spaces or a tab, a `.gitattributes` link, and a `.gitmodules` with a NUL in a value or of 1 MiB and a byte (`differences.test.ts`);
  - a `.gitmodules` with a BOM (`names.test.ts`);
  - a `.gitmodules` with a 0xff that git refuses only where `char` is unsigned, a bad name after it or a quoted path that is an option around it (`differences.test.ts`).
- **A `.gitmodules` with 0xff that every git takes** (in a comment, at the end of a value, in a section's name, as the first byte) grove takes in every mode.
- **The two cases git refuses for what an object names** (`NOT_ONE_OBJECT`: a tree id that is a blob, a tag whose type is not its object's) are refused by the store's walk, as git does (`fsck.test.ts`).
