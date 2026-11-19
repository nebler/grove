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

`packages/store/src/format/switch.ts` chooses, by `GROVE_FORMAT` read once at start, which implementation of the format layer the store runs. Through it go `hashObject`; a push's reading of its pack, `ingestPack`; and the checks a ref move makes of what it reaches and a path's name, `fsckObject`, `specialFiles`, `specialFileProblem` and `isDotGit`. Every caller in `packages/store/src` imports these from the switch. The mode changes who reads and checks, not when: a push stores its objects in quarantine as it reads the pack, and the walk that decides whether a ref may move checks the objects it reaches.

- `ts` (the default, and what a clone without Rust gets): the TypeScript. The addon is never loaded.
- `rust`: the Rust crate through its Node addon, `crates/format-napi`. If the addon is not built, starting fails at once and says to run the build script.
- `both`: both run and the Rust's answer is used. Each difference (another value, or one throws and the other does not) is counted, the last 100 are kept in `differences` (exported by switch.ts), and each is logged once as a Node warning with the code `GROVE_FORMAT_DIFFERENCE`. A difference is never thrown. A pack is read by the Rust, whose objects are stored, then by the TypeScript, which stores nothing, is charged to a meter of its own, and is given as bases only those the Rust's reading was given (the store's lookup, which charges the request, is never called for it); the two must agree on each object's id, type and size, each delta's base, size and bytes, the object each body inflates to, a whole entry's body byte for byte, and the count, or both refuse the pack, for a limit or not alike. A resolved delta's body is compared by what it inflates to, not by its bytes (two deflaters); a refusal's wording is not compared, and nothing is compared when the store's own sink or lookup throws. A check must agree on the verdict and on the text, where the TypeScript's adds no input after the Rust's (`bad mode 100645` and `bad mode` agree).
- Any other value: starting fails, naming the three.

Through the addon, a pack is read by the core's `pack::Ingest` (the addon's `PackIngest`), in steps whose objects cost at most 8 MiB, a store transaction's worth (receive.ts's `BATCH_BYTES`), counting each object's bytes kept and its size inflated; the reading yields to Node's event loop after the constructor and after each step, so a push blocks the loop for one of them at a time. The first pass, in the constructor, is one uninterrupted stretch that grows with the pack: 560 ms for a pack of 34.9 MiB and 25,872 objects (a release build on an Apple M4 Pro), against 620 to 750 ms for the TypeScript's longest. The reading closes its `PackIngest` on every path, and the core drops its copy of the pack as soon as the read ends. Its limits are the store's:

| Core (`Limits`) | Store |
| --- | --- |
| `max_pack_bytes` | none here (2^53 - 1): receive.ts refuses a push over `Limits.maxPushBytes` before reading it |
| `max_object_bytes` | `PackLimits.maxObjectBytes` (receive.ts: `Limits.maxFileBytes`); Infinity, or anything over 2^53 - 1, is 2^53 - 1, past which pack-read.ts refuses a size as not a safe integer |
| `max_objects` | `PackLimits.maxObjects` (`Limits.maxObjects`); Infinity, or anything over 2^32 - 1, is 2^32 - 1, the most a pack's header counts |
| `max_total_bytes` | what the request's meter (meter.ts) has left of `bytes`; Infinity, or anything over 2^53 - 1, is 2^53 - 1 |
| `max_base_bytes` | pack-read.ts's `BASE_BYTES`, 256 MiB |

A store's setting that is a fraction is floored first (every size and count it is compared with is a whole number, so 2.5 bytes allows what 2 does); a negative or NaN one is left for the addon to refuse (`napi.bad_number`).

What the reader charges goes on the meter after each call on it, whether the call returned or threw (a refused read did the work it charged before refusing), but for the bases it was given, which `lookup` charged as it read them. The addon's constructor refuses no pack: a refusal in the first pass is the first step's error, and the first pass's charges up to it (each entry's size, and a delta's result, charged before it is inflated) are charged then. The one read whose charges are lost is one whose reader panicked: it is thrown away and cannot say what it charged; the panic fails the push, and what it charged was within `max_total_bytes`, which is what the meter had left, so no request does more work than its meter allows. Its refusal of `max_total_bytes` is the meter running out, and is reported in the meter's words ("the request inflates to over 1024 MiB"), not the core's, which would name what the meter had left when the read began (1023.99... MiB, once the push's commands were charged). A Rust error says whose fault it is (`blame`, which every error enum of the core gives through `CodedError`, beside `isLimit`): a limit's becomes a `LimitError` and the input's an `InputError`, with the Rust's message and its `code`; the host's own (memory the host could not give, a panic, a reader thrown away after one or closed, a broken invariant, zlib failing to compress, a base given that was not asked for, a value the addon cannot take), whatever code it travels under, stays the addon's `Error`, which a push reports as a pack that could not be stored, and logs; so does an error napi's own glue throws for an argument of the wrong type (`InvalidArg`, `StringExpected`), which has no `blame` and is never taken for the pusher's input. The Rust follows git where the TypeScript does not: it reads an entry's size of 9 bytes and a delta's size padded with bytes that add nothing, refuses a delta under 4 bytes, and in the checks takes a date of 2^63 - 1 (`crates/format/tests/check_vectors.rs` names the others); a test whose expectation depends on that says so and names git's verdict.

`scripts/build-addon.sh [--release]` builds the addon with cargo alone (no Node needed) and copies it to `crates/format-napi/grove-format.node`, where its loader finds it; `pnpm --filter grove-format-napi build` runs it. The `.node` file is not committed. On the server, `GROVE_FORMAT=rust` or `both` given to `scripts/dev.sh` builds it there in a Rust container before grove starts, and passes the mode into grove's container. `pnpm --filter grove-format-napi bench` times hashing through the TypeScript and through the addon, `pnpm --filter grove-format-napi bench:ingest [repository...]` reading a repository's whole history as one pack through each, with the addon's first pass and longest step, and the longest stretch each blocks the event loop when read as a push reads, and `pnpm --filter grove-format-napi memory:hostile [ts|rust|both...]` the peak memory of a fresh process that is sent `scripts/e2e.sh`'s hostile requests in each mode, three runs each (build with `--release` first).

## Checks

- `pnpm check`: strict TypeScript, Oxlint with the vendored [anti-slop](https://github.com/dmmulroy/anti-slop) rules, and unit tests. `tools/oxlint/` and `oxlint.config.ts` record the rules and exceptions. Real git is the oracle for hostile objects, names and trees. The unit tests include the addon's (`crates/format-napi/test`), which skip, saying so, until `scripts/build-addon.sh` has built it.
- `GROVE_FORMAT=rust pnpm test` and `GROVE_FORMAT=both pnpm test 2>&1 | tee /dev/stderr | grep -c GROVE_FORMAT_DIFFERENCE`, with the addon built: the whole suite through the Rust, and through both, where the count of differences printed last must be 2, both from `numbers.test.ts`'s "each parser refuses NaN, Infinity, negative, fractional and over-long numbers": a pack entry's size of 9 bytes (git and the Rust read it; the TypeScript refuses it as over 8 bytes) and a commit's date of 2^63 - 1 (git and the Rust take it).
- `cargo test`: the Rust crates. `crates/format` holds git's pack path: pkt-lines, objects (ids, trees, commits, tags), zlib, deltas, and reading and writing packs; and the checks `git fsck --strict` makes of objects and special files, and the parsing of what a client asks for (a push's commands, a fetch's wants, ref names). The server runs it only where `GROVE_FORMAT` says (above). Its tests run real git as the oracle; the test of git's deltas reads a file that `pnpm tsx packages/store/scripts/delta-vectors.ts` writes, and the test of the TypeScript's verdicts one that `pnpm tsx packages/store/scripts/check-vectors.ts` writes. `cargo check --target wasm32-unknown-unknown -p grove-format` checks that it builds for wasm32, where `usize` is 32 bits, and `cargo build --tests --target wasm32-unknown-unknown -p grove-format` that its tests do (a build, because `cargo check` does not report a constant that overflows there); `cargo clippy --all-targets` holds it to the lints in its `Cargo.toml`.
- `cargo test --target wasm32-wasip1 -p grove-format --lib --test git_deltas --test errors --test pack_crafted --test checks_crafted --test check_vectors --test ingest_crafted`: the Rust tests that need no git, run under [wasmtime](https://wasmtime.dev), where a `usize` is 32 bits.
- `crates/format/fuzz/fuzz.sh [pack|ingest|roundtrip|parsers|checks|all] [seconds]`: fuzzes each target in turn for 30 seconds, or the one named for the seconds given. `pack` feeds the pack reader packs real git made, choosing the caller's answers too, and checks each object's encoding against the pack; `ingest` reads the same packs with the reader alone and with `Ingest` at a budget it chooses, and checks they hand on the same objects and end alike; `roundtrip` writes objects with the writer and reads them back; `parsers` feeds deltas, pkt-lines, commits, tags, trees and zlib raw bytes; `checks` feeds the object checks and the request parsers raw bytes, and checks that an accepted tree is sorted and an accepted ref name clean. It needs `cargo-fuzz` and the nightly toolchain the script names. A crash it saves becomes a test before it is fixed.
- `cargo deny check advisories`: the crates in `Cargo.lock` against the RustSec advisory database (`deny.toml`), when the lock file changes and before a release.
- `scripts/e2e.sh`: real git and curl against a running instance, including a push stopped at a hook and a server killed during it. Its first line names the commit and the format mode; under `both`, its last check fails if grove logged any difference. The recorded result is [e2e-result.txt](../e2e-result.txt).
- With Podman on a server, set `GROVE_HOST` for SSH, run `scripts/selfhost.sh` once, then `SELFHOST=1 scripts/dev.sh` (`GROVE_FORMAT=both SELFHOST=1 scripts/dev.sh` to run the Rust beside the TypeScript). Run `SELFHOST=1 BIG=1 bash scripts/e2e.sh` from that checkout on the server. `BIG=1` adds expressjs/express; `MANY=1` adds 30 repositories at once.
- `scripts/perf.sh`: compares an isolated instance with plain git. See [the method and rerun instructions](perf.md).
