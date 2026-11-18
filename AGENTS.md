# AGENTS.md

Rules for anyone, human or agent, who writes code in this repository. What grove is and why is in [docs/design.md](docs/design.md); how to run and check it is in [docs/development.md](docs/development.md).

If the code and the docs disagree, stop and say so. Don't silently pick one.

## Every input is hostile

A pack, an object, a delta, a ref name and a pkt-line come from whoever pushes. Code that reads one:

- never panics, aborts, overflows or loops without a bound on any input;
- allocates nothing whose size the input chose before that size is checked against a limit the caller set;
- refuses what git refuses and accepts what git accepts. Real git is the judge: a test builds the input with git, or hands git the output.

## TypeScript

`pnpm check` must pass: strict TypeScript, Oxlint with the anti-slop rules, and the unit tests. A lint rule that fights an honest need is turned off in `oxlint.config.ts` with its reason, never inline.

## Rust

`crates/` holds grove's Rust. From the repository root these must be clean: `cargo fmt --check`, `cargo clippy --all-targets`, `cargo test`, and `cargo check --target wasm32-unknown-unknown`.

- **No async, no I/O, no threads** in `crates/format`. A function takes bytes and returns values or an error. Where the TypeScript calls back (to look something up, to store something), the Rust is a state machine the caller drives one step at a time.
- **No `unsafe`.** The crate forbids it.
- **No panics.** No `unwrap`, `expect`, `panic!`, `unreachable!`, unchecked indexing or unchecked arithmetic outside tests. The lints in `Cargo.toml` enforce this. An exception is an `#[allow]` on the one expression, with a comment saying why it cannot fail.
- **No lossy casts.** A number read from the input is a `u64` until it has been compared with a limit; then `usize::try_from`. Remember that `usize` is 32 bits on wasm32.
- **Allocation can fail.** A buffer whose size comes from the input is reserved with `try_reserve_exact`, and a failure is an error.
- **Errors are enums written by hand**, with `Display` and `std::error::Error`. No `anyhow`, no `thiserror`.
- **Borrow from the input** where it is natural, and say so: every struct or function with a lifetime has one line saying what borrows from what. Where a value is copied or owned instead, say who owns it.
- **Plain code.** No macros beyond the standard derives. No generics or trait objects unless the code is clearly worse without them.
- **Dependencies:** `sha1` and `flate2` with its pure-Rust backend. Anything else: ask first, and say why the standard library isn't enough.

## Tests

- A test's name is a sentence saying what holds. A test is short enough to read in one screen.
- Every claim in a module's doc comment has a test that fails if the claim is false.
- A bug found in review gets its test before its fix.

## Comments

Say why, not what, in full sentences. Each module opens with a short description of the format it reads or the job it does. No commented-out code.

## Don't

- Don't add a file or an abstraction for later.
- Don't reformat or rename code you aren't changing.
- Don't push. This repository has no remote.
