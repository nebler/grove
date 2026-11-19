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

## Checks

- `pnpm check`: strict TypeScript, Oxlint with the vendored [anti-slop](https://github.com/dmmulroy/anti-slop) rules, and unit tests. `tools/oxlint/` and `oxlint.config.ts` record the rules and exceptions. Real git is the oracle for hostile objects, names and trees.
- `cargo test`: the Rust crate in `crates/format`, which holds git's pack path: pkt-lines, objects (ids, trees, commits, tags), zlib, deltas, and reading and writing packs; and the checks `git fsck --strict` makes of objects and special files, and the parsing of what a client asks for (a push's commands, a fetch's wants, ref names). Nothing runs it in the server yet. Its tests run real git as the oracle; the test of git's deltas reads a file that `pnpm tsx packages/store/scripts/delta-vectors.ts` writes, and the test of the TypeScript's verdicts one that `pnpm tsx packages/store/scripts/check-vectors.ts` writes. `cargo check --target wasm32-unknown-unknown -p grove-format` checks that it builds for wasm32, where `usize` is 32 bits, and `cargo build --tests --target wasm32-unknown-unknown -p grove-format` that its tests do (a build, because `cargo check` does not report a constant that overflows there); `cargo clippy --all-targets` holds it to the lints in its `Cargo.toml`.
- `cargo test --target wasm32-wasip1 -p grove-format --lib --test git_deltas --test errors --test pack_crafted --test checks_crafted --test check_vectors`: the Rust tests that need no git, run under [wasmtime](https://wasmtime.dev), where a `usize` is 32 bits.
- `crates/format/fuzz/fuzz.sh [pack|roundtrip|parsers|checks|all] [seconds]`: fuzzes each target in turn for 30 seconds, or the one named for the seconds given. `pack` feeds the pack reader packs real git made, choosing the caller's answers too, and checks each object's encoding against the pack; `roundtrip` writes objects with the writer and reads them back; `parsers` feeds deltas, pkt-lines, commits, tags, trees and zlib raw bytes; `checks` feeds the object checks and the request parsers raw bytes, and checks that an accepted tree is sorted and an accepted ref name clean. It needs `cargo-fuzz` and the nightly toolchain the script names. A crash it saves becomes a test before it is fixed.
- `cargo deny check advisories`: the crates in `Cargo.lock` against the RustSec advisory database (`deny.toml`), when the lock file changes and before a release.
- `scripts/e2e.sh`: real git and curl against a running instance, including a push stopped at a hook and a server killed during it. The recorded result is [e2e-result.txt](../e2e-result.txt).
- With Podman on a server, set `GROVE_HOST` for SSH, run `scripts/selfhost.sh` once, then `SELFHOST=1 scripts/dev.sh`. Run `SELFHOST=1 BIG=1 bash scripts/e2e.sh` from that checkout on the server. `BIG=1` adds expressjs/express; `MANY=1` adds 30 repositories at once.
- `scripts/perf.sh`: compares an isolated instance with plain git. See [the method and rerun instructions](perf.md).
