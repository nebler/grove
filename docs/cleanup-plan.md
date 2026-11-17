# Cleanup plan: from prototype to packages

2026-11-16. The prototype works (`scripts/e2e.sh`: 74 checks, real git, crash tests, a self-hosted control plane).
This plan makes it code someone else can depend on. Nothing here is published; publishing to npm, GitHub or
an OpenOrange PR each needs Noah's go-ahead.

## Why

- **The engine is copied.** OpenOrange's binding has its own copy of `git.ts` and `serve.ts`
  (`packages/runtime-node/src/bindings/artifacts/engine/`), because grove isn't a package yet. The copy fell
  behind as soon as hardening changed grove (deltas, limits, gc).
- **Nothing checks the code.** `tsx` runs TypeScript without type-checking it; there's no linter; 30 `any`s.
- **Only end-to-end tests.** The git formats (pkt-line, objects, packs, deltas) have no unit tests.
- **Prototype leftovers.** A pause-file test hook in the push path, `console.log` as logging, undocumented
  RivetKit environment variables for the page cache, dense one-line functions.

## Target layout

Four packages, described with their APIs in [store-design.md](store-design.md): `packages/store`
(`@<scope>/grove-store`, the primitive), `packages/artifacts` (`@<scope>/grove-artifacts`, Cloudflare's rules),
`packages/rivet` (`@<scope>/grove-rivet`, the actors and the front door) and `packages/openorange` (the binding's
source, what the OpenOrange PR contains). `examples/` and `tests/` stay as they are.

`<scope>` is decided at release (an npm scope under Noah's name). Until then the packages are a pnpm
workspace, and the OpenOrange branch depends on them with `file:` paths to the local checkout.

## The seams

Each package talks to the next through one small interface, so the store runs under both Rivet and OpenOrange
and so tests can stop a change at a fixed point.

| Seam | Methods | Implemented by |
|---|---|---|
| `Sql` | `execute(sql, ...params)`, `transaction(fn)` | RivetKit's `c.db`; OpenOrange's `ctx.storage.sql` + `storage.transaction`; an in-memory SQLite in unit tests |
| `Forker` | `fork(from, to, input)`; reports `already exists` and `too deep` as values, not error strings | RivetKit's `client.<actor>.fork`; OpenOrange's runner fork |
| `Hooks` | `afterBatch(n)`, … | nothing in production; the crash tests (replaces the pause file) |
| `Log` | `info`, `warn` with fields | RivetKit's actor logger; OpenOrange's runtime log; silent in tests |

## Tooling

- pnpm workspace, `tsc --noEmit` with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`;
  zero `any` (a cast at a boundary gets a comment saying why it is safe).
- **Oxlint** with **anti-slop** (Dillon Mulroy's opinionated rules for low-evidence TypeScript,
  github.com/dmmulroy/anti-slop): vendored under `tools/oxlint/anti-slop/` as its README says, pinned
  `oxlint` and `@oxlint/plugins` versions, and credited. Rules that fight the code's honest needs (for example
  `no-runtime-typeof` at a real parsing boundary) are turned off one by one with a reason in the config, not
  silenced inline.
- `node:test` via `tsx --test` for unit tests, like OpenOrange.
- One command, `pnpm check`: typecheck, lint, unit tests. The e2e suite stays on the VPS.

## Steps

Each step ends with every check green: `pnpm check` and `scripts/e2e.sh` (74 checks, `BIG=1`), on the
self-hosted instance.

| # | Work | Exit |
|---|---|---|
| 1 | Workspace and tooling: pnpm, strict tsc, oxlint + anti-slop, `pnpm check`. Fix what they find in the current files, without moving them yet. | `pnpm check` green; zero `any`; e2e green |
| 2 | Unit tests for the formats, with real git as the oracle: pkt-line; object hashes = `git hash-object`; trees and commits byte-identical to git's; pack read (whole, ofs-delta, ref-delta, thin) of packs `git pack-objects` made; pack write read back by `git index-pack` + `git fsck`; deltas applied. | the tests pass; a fuzz of pack parsing finds nothing |
| 3 | Split into `store`, `artifacts` and `rivet` as `store-design.md` says, behind `Sql`, `Forker`, `Hooks`, `Log`, and fill its "doesn't exist yet" list (`stat`, `diff`, `readCommit`/`readTree`/`readBlob`, branches through `updateRefs`, ref changes from pushes, the shared `Namespace`), each with unit tests. The pause file goes; the crash tests use `Hooks`. | e2e green, crash tests included; `rivet` has no logic of its own |
| 4 | Readability: one job per function, names that say it, comments that say why; a deslop pass over the whole diff (narrating comments, redundant guards, speculative error handling, unused abstractions). | review below finds no readability item it would block on |
| 5 | Settings: the page-cache tuning uses RivetKit's documented options if they exist; otherwise the undocumented variables are named, pinned to 3.1.1 and checked at start (a warning if RivetKit ignores them). | memory test (`MANY=1`) gives the same numbers |
| 6 | OpenOrange: the binding moves to `packages/openorange` as thin Durable Objects over `grove-store` and `grove-artifacts`; the OpenOrange branch drops its engine copy and its own namespace rules (`file:` dependencies until published). Its tests (`tests/artifacts`, unit, bindings e2e) run again. | OpenOrange's typecheck and tests green with no copied code |
| 7 | Independent review by an agent that didn't write the code: correctness, crash safety, security of tokens and the git route, readability. Fix or answer every finding. | no open blocking finding (done 2026-11-17: [review](review-2026-11-16.md), all 17 fixed, [guarantees](guarantees.md)) |

About 3–4 days. Step 2 can run alongside 1; step 6 waits for 3.

## Not in this plan

Publishing (npm scope, GitHub repo), the OpenOrange PR itself, the BLOB fix for Rivet (needs a Rust build),
Fern on grove, and the read methods Cloudflare's newer binding has (`log`, `readTree`, `readBlob`, `readFile`).
