# AGENTS.md

Rules for anyone, human or agent, who writes code in this repository. What grove is and why is in [docs/design.md](docs/design.md); how to run and check it is in [docs/development.md](docs/development.md).

If the code and the docs disagree, stop and say so. Don't silently pick one.

## Every input is hostile

A pack, an object, a delta, a ref name and a pkt-line come from whoever pushes. Code that reads one:

- never panics, aborts, overflows or loops without a bound on any input;
- allocates nothing whose size the input chose before that size is checked against a limit the caller set;
- refuses what git refuses and accepts what git accepts. Real git is the judge: a test builds the input with git, or hands git the output.

## TypeScript

`pnpm check` must pass: strict TypeScript, Oxlint with the anti-slop rules, and the unit tests. Build the Node addon first with `scripts/build-addon.sh` (and `scripts/build-addon.sh --counting` for `crates/format-napi/test/allocations.test.ts`, [docs/development.md](docs/development.md#checks)). A lint rule that fights an honest need is turned off in `oxlint.config.ts` with its reason, never inline.

## Rust

`crates/` holds grove's Rust. From the repository root these must be clean: `cargo fmt --check`, `cargo clippy --all-targets`, `cargo test`, `cargo check --target wasm32-wasip1 -p grove-format`, and `cargo build --tests --target wasm32-wasip1 -p grove-format` (the tests must build for 32 bits too; `cargo check` misses a constant that overflows a 32-bit `usize`, which only a build reports).

Before handing back a change to a parser, also run the tests on 32 bits (`cargo test --target wasm32-wasip1 -p grove-format --lib --test git_deltas --test errors --test pack_crafted --test checks_crafted --test check_vectors --test ingest_crafted --test walk_ids --test walk_crafted --test walk_check --test connect_vectors --test walk_select --test walk_plan --test select_vectors`, under wasmtime) and the fuzzer, half a minute for each of its targets (`crates/format/fuzz/fuzz.sh`). A crash the fuzzer finds becomes a test before it is fixed.

Follow, in this order: this file; the [Pragmatic Rust Guidelines](https://microsoft.github.io/rust-guidelines) (its file for agents is [all.txt](https://microsoft.github.io/rust-guidelines/agents/all.txt)); the [Rust API Guidelines](https://rust-lang.github.io/api-guidelines/). Where they disagree with this file, this file wins.

- **No async, no I/O, no threads** in `crates/format`. A function takes bytes and returns values or an error. Where the TypeScript calls back (to look something up, to store something), the Rust is a state machine the caller drives one step at a time.
- **No `unsafe`.** `crates/format` and `crates/format-napi` forbid it. The addon's `#[napi]` macro expands to `unsafe` code, which rustc does not lint inside an external macro's expansion, so the forbid holds for every line written by hand there and the build refuses one. `crates/format-alloc-tests`, a crate of tests that is never published, holds the one exception: an allocator that refuses on request, so a test can check that memory the host cannot give is an out-of-memory error and not an abort. No allocator can be written without `unsafe`; its `GlobalAlloc` impl is the only place `unsafe` is allowed.
- **No panics.** No `unwrap`, `expect`, `panic!`, `unreachable!`, `assert!`, unchecked indexing or unchecked arithmetic outside tests. The lints in `Cargo.toml` enforce this. An exception is `#[expect(clippy::..., reason = "...")]` on the one expression, never `#[allow]`: the reason says why it cannot fail, and the build says when the exception is no longer needed.
- **No result dropped.** A `Result` is handled or returned. No `let _ =` on one.
- **No lossy casts.** A number read from the input is a `u64`. It becomes a `usize` only through `usize::try_from`, and it is compared with the caller's limit before anything is allocated or indexed with it. Remember that `usize` is 32 bits on 32-bit targets (`wasm32-wasip1`).
- **Allocation can fail.** Anything that grows with the size of the input (an object's bytes, a commit's parents, a tree's entries, a pack's index of entries) is reserved with `try_reserve` or `try_reserve_exact`, and a failure is an out-of-memory error of its own, never reported as a malformed input. Small things of a fixed size (a header, a length, an id in hex) are written into an array on the stack, not into a `Vec` or a `String`. So on the paths a push or a fetch drives, the crate's own code makes no allocation that aborts, with two stated exceptions: the reader's map of held bases (the standard library cannot grow a B-tree fallibly, and the caller's object count bounds it) and the fixed working memory `flate2` allocates for itself. `crates/format-alloc-tests` refuses allocations on purpose to test this. A function that returns a `String` for a person to read (`to_hex`, `Display`) allocates plainly and is not on those paths.
- **Errors are enums written by hand**, with `Display` and `std::error::Error`. No `anyhow`, no `thiserror`. An error that wraps another returns it from `source()`. Every variant has a stable code (`code()`, such as `pack.not_a_pack`) that a binding hands to JavaScript unchanged, and keeps the offset or the id that locates the failure.
- **One state, one shape.** Things that cannot both be true are variants of one enum, not two optional fields. Units that must not be mixed up (an offset in a pack, a distance back from one) are told apart by their types where a caller could swap them.
- **Match every variant.** No `_ =>` arm on an enum of this crate: a new variant must be a compile error at every match.
- **A limit for everything the input sizes.** The bytes handed in (a pack, a request body) have a limit of their own, checked before anything is hashed, inflated or copied: what a pack inflates to does not bound how long the pack is.
- **A broken invariant is an error.** Where a sum or a subtraction cannot fail because of something checked earlier, use the checked form and return the crate's invariant error, or `#[expect]` the lint with the reason. No `saturating_` or `wrapping_` arithmetic beside a comment that says it never saturates: if the comment were wrong, the answer would be.
- **Borrow from the input** where it is natural, and say so: every struct or function with a lifetime has one line saying what borrows from what. Where a value is copied or owned instead, say who owns it.
- **Plain code.** No macros beyond the standard derives. No generics or trait objects unless the code is clearly worse without them. No clone that only quiets the borrow checker: say who owns the bytes instead. A type that owns bytes on the heap (a `Vec`) does not derive `Clone`: a derived clone allocates plainly, and a caller who needs a copy makes it where it can handle there being no room.
- **Deterministic.** No clocks, randomness, threads or printing. Use `BTreeMap` and `BTreeSet` for deterministic iteration. `clippy.toml` bans each with its reason.
- **Small public surface.** A module exports what a caller needs and nothing else; the rest is private.
- **Dependencies:** `sha1` and `flate2` with its pure-Rust backend. Anything else: ask first, and say why the standard library isn't enough.

### The Node addon

The crate that exposes `crates/format` to JavaScript (`crates/format-napi`, built by `scripts/build-addon.sh`) only translates types. `packages/store/src/format/addon.ts` is the only TypeScript file in `packages/store/src` that imports `grove-format-napi`: a start without a loadable addon fails at once with one line naming `scripts/build-addon.sh`. `packages/git` (`grove-git`, git's smart HTTP) does not import the addon: it reaches the store's wrappers through `grove-store/transport`. The format wrappers (`ingest.ts`, `requests.ts`) and the four walk drivers (`reached.ts`, `marked.ts`, `checked.ts`, `selected.ts`) call through `addon.ts` ([docs/development.md](docs/development.md)). The addon keeps the core's lints and its `clippy.toml` bans, and adds no dependency beyond `napi`, `napi-derive` and `napi-build` (and, for its unit tests and for its counting build, a test's build with feature `counting` that `scripts/build-addon.sh --counting` makes, the counting allocator of `crates/format-alloc-tests`).

Every check and every limit stays in the core crate; `test/bindings` and `crates/format-napi/test` test the addon's interface. Its loader (`index.js`) refuses bytes in a typed array over a `SharedArrayBuffer` before the addon is called, with an `Error` of the shape below whose code is `napi.shared_buffer`, blamed on the host, telling the buffer by an intrinsic that a changed prototype does not fool (Node's `types.isSharedArrayBuffer`): another thread may write the bytes while the core reads them, and napi-rs 2 cannot tell that buffer from an `ArrayBuffer`, since Node 24's `napi_get_arraybuffer_info` reads either.

An error crosses as its code, its cause's code if it wraps one, whose fault it is (the input's, a limit's or the host's own), whether it is a limit, and its message: every error enum implements `CodedError` (in `crates/format/src/lib.rs`), and one function (`thrown`) turns any of them into a JavaScript `Error` with `code`, `causeCode`, `blame`, `isLimit` and the core's message. The addon's own errors use `napi.*` codes (`napi.busy`, `napi.panic`, `napi.bad_number`, etc.). Whose fault an error is comes from `blame` alone, never from the code's spelling. A code is a stable name a host may act on otherwise, for example to choose its own wording for one refusal, and an error the host makes in its place keeps it. An argument of the wrong type is an `Error` with no `blame`, whose code is napi's status for it (`InvalidArg`, `StringExpected`, `NumberExpected`). A reading of a request that fails says what it had counted as its error's `spent`; and the addon writes what it counted, whether it returned or failed, into the caller's counter (`Counted`, `[lines, bytes]`) as soon as the core returns and before any JavaScript value is made, so that a setter that throws as the answer is made does not lose the charge (`test/bindings/requests.test.ts`).

A number the addon cannot take is refused (`napi.bad_number`), never taken as the largest it can: a size (`maxPackBytes`, `maxObjectBytes`, `maxBaseBytes`, a step's budget, a request's bound's `lines` and `bytes`, a side-band's packet size, a walk's `maxBytes` and a step's `maxIds`, and `maxTotalBytes`) is at most `MAX_SIZE` (2^53 - 1), so a caller that wants no limit clamps to it knowingly. A value the addon keeps between calls (`PackStream`, `ReachWalk`, `CheckWalk`, `SelectWalk`, `PlanWalk`, whose ids, answers and stored objects to mark cross packed in one buffer each, so that no array of a caller's is read element by element inside a Rust frame) owns its bytes: it cannot borrow from a buffer JavaScript handed in. Bytes are never borrowed past one call. The addon reads a buffer JavaScript handed in where it lies during a call (`hashObject` does) and copies what it keeps.

A panic must not reach the host. Everything an exported function does once napi's generated glue has converted its arguments (translating them, calling the core, and making the value JavaScript gets back) runs inside one catch, `catching_panics` (a panic unwinding out of napi's generated callback would abort Node), and a panic throws an `Error` whose code is `napi.panic`, which needs the default `panic = "unwind"` in every profile; a method of a kept reader runs its call into the core inside a second catch, `run_or_poison`, the one that throws the reader away. A reader that panicked, or a reader whose batch could not be made JavaScript values (its objects would be lost), is thrown away.

JavaScript can run during a method of a kept value (a setter on `Object.prototype` runs as the addon sets a property) and call the same value again. napi-rs 2 checks nothing when it makes `self`, so the methods take `&self`, the state is in a `RefCell` each borrows for its whole length, and a call made while one runs throws `napi.busy`. For the same reason nothing that can run JavaScript happens while a slice of bytes JavaScript handed in is alive (JavaScript could detach the buffer under it): inside the borrow only the core runs and only Rust values are made, and JavaScript values and errors are made after it ends. A value the addon keeps between calls can be freed by its caller at once (`close`), and tells V8 what it holds (`napi_adjust_external_memory`).

## Tests

During development, `pnpm test:fast` runs everything except the workspace engine and benchmark script suites. Run those with `pnpm test:slow`. Use `pnpm check` for the full check before handing back a change.

- A test's name is a sentence saying what holds. A test is short enough to read in one screen.
- Every guarantee docs/design.md states has a test that fails if the guarantee is false.
- A test's expected value is written out or comes from git, never computed by the code under test or by a copy of its logic.
- Compare whole values, not one field of them.
- A bug found in review gets its test before its fix.

## Comments

None. A name, a type, a small function or a test's name says what the code does. A reason the code cannot say (why an order of steps is crash-safe, why a limit has its value, what a platform does) goes in [docs/design.md](docs/design.md), in a sentence or two, beside the guarantee it explains.

The only comment lines are the ones the build requires: a `// SAFETY:` line where the lint asks for one on a type assertion, and the `reason` of a Rust `#[expect(...)]`. If code needs a comment to be understood, change the code: rename, split the function, give the value a type.

## Don't

- Don't add a file or an abstraction for later.
- Don't reformat or rename code you aren't changing.
- Don't push.
