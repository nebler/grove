# Independent production review — 2026-11-17

**2 blockers, 3 should-fix, 0 nits. Overall score: 7/10.** Report only; no implementation changes, commits, or pushes.

Reviewed Grove `main` at `14911ab6838cda1c6ef3029b1a06e16dea87bf42`, and OpenOrange `feat/artifacts-binding` at `488619e17f5df1e313d1d99d536e70eec11ae9ba`, with OpenOrange's changes measured against `f8d1398`. Read Grove's guarantees first, including the limit and crash-step tables, then its design, README and e2e script. Applied OpenOrange's AGENTS.md and checked the pinned Artifacts declarations. Did not read earlier review reports or the completion plan.

The object quarantine, transactional ref updates, incarnation IDs, fencing, and crash tests provide substantial protection. What keeps this from 10 is incomplete enforcement of the central request-budget promise, a reproducible concurrent-read failure, and two narrower discrepancies in recovery and documented limits. Passing tests establish the checks they exercise; they do not establish that every entry point passes through those checks. I did not establish persistent graph corruption or a new failure in the copy/seal crash recovery steps.

## 1. Blocker — reachability reads the entire ref table without a budget

**Location:** [negotiation.ts:43](/Users/noah/code/ai/grove/packages/store/src/negotiation.ts:43), [storage.ts:107](/Users/noah/code/ai/grove/packages/store/src/storage.ts:107). Also [files.ts:51](/Users/noah/code/ai/grove/packages/store/src/files.ts:51).

**Problem:** `reached()` calls `getRefs()` before checking whether there are any targets. `getRefs()` selects and materializes every ref without a limit or budget parameter. Neither `read`, `inflate`, `reach`, nor another counter accounts for ref names, rows, or the resulting maps and arrays. Resolving a single branch through the file API also loads the full ref table. This contradicts §2's promise that every request's storage reads are budgeted before work.

**Concrete failure:** A writable repo accumulates many refs over individually legal pushes. A read-token caller then sends tiny fetch requests, even ones with no haves, repeatedly causing whole-table allocations and scans. Their cost grows with the repository without a request allowance. Long legal ref names amplify memory use. This is a request-work bound missing from an existing API, independent of the explicitly deferred storage quota feature. Both git hosts use this path.

**Fix:** Return immediately for empty targets; resolve individual names with keyed lookups. Page reachability's root refs and charge their count/bytes before materialization, with a finite per-request allowance. Apply equivalent bounded iteration to advertisements and ls-refs, which also assemble the whole ref set and response.

**Verified:** In-memory SQLite, actual `Repository`, Artifacts limits: create one commit and 10,000 tag refs pointing to it; wrap `Sql.execute` to count rows returned by the full-ref query. Call `repo.have([], zeroBudget)`, with **every** counter set to zero. It returns `[]` after reading **10,001 ref rows**. No limit error. Static tracing confirms protocol-v2 fetch invokes `have()` even when there are no have lines. No large-memory exhaustion test was run.

## 2. Blocker — host ref updates do unbounded work outside the request budget

**Location:** [repository.ts:89](/Users/noah/code/ai/grove/packages/store/src/repository.ts:89), [input.ts:212](/Users/noah/code/ai/grove/packages/artifacts/src/input.ts:212), [refs.ts:76](/Users/noah/code/ai/grove/packages/store/src/refs.ts:76).

**Problem:** `updateRefs()` creates a call budget but never charges the input moves, their names, or the number of operations. `refMoves()` first maps the entire untrusted input without receiving any budget. The git pkt-line command limit does not protect this host API. Deletions of absent refs need no object body reads, so an arbitrarily long list can incur allocations, SQL lookups, deletes, and result construction without spending any counter, all in one transaction.

**Concrete failure:** A caller allowed to invoke Grove's Rivet `updateRefs` action submits a large array of distinct absent-ref deletions. It monopolizes the actor's SQL transaction and allocates proportional input/output state instead of being rejected at a finite call allowance. This also permits very large batches of new refs to an already published target. Authentication does not supply the promised work bound.

**Fix:** Create and pass the same budget into host-input validation. Bound move count and charge command/name bytes before mapping or running SQL; enforce the bound in the store API as well as the host parser. Ensure moves that read no object still consume an allowance. Keep the separately documented internal copy jobs explicitly separate.

**Verified:** Constructed `Repository` with Artifacts limits except `maxPushBytes: 1` and `maxRefBytes: 1`. Passed 1,000 moves `{ name: 'refs/heads/no' + i, expect: null, to: null }`. All **1,000 succeeded**. The loop has no other finite counter; increasing the array increases the work. This is reachable through the exported `refMoves` → Rivet action → store path. No resource-exhaustion load test was run.

## 3. Should-fix — gc can turn an overlapping file read into a false absence

**Location:** [files.ts:113](/Users/noah/code/ai/grove/packages/store/src/files.ts:113), [files.ts:122](/Users/noah/code/ai/grove/packages/store/src/files.ts:122), [repository.ts:111](/Users/noah/code/ai/grove/packages/store/src/repository.ts:111).

**Problem:** File reads resolve the commit and read its trees/blobs in separate statements, without a transaction or reader pin. The gc generation guard protects ref moves and explicit pins, but these reads create neither. §8 says gc never deletes what a reader needs; the implementation protects fetch/copy readers but not file-API readers.

**Concrete failure:** `main` contains `a = old`. Another independent commit contains `a = new`. Pause `read('main', 'a')` after it reads the old commit but before it reads the tree. Move `main` to the independent commit and run gc. Resume the read: it returns `null`, although the file exists both before and after the move. The old tree was collected during the read. This can occur when a scheduled gc overlaps an ongoing file read after a force push; it does not require persistent data loss.

**Fix:** Resolve and pin the read's root atomically, retaining the pin until its dependent reads finish, or perform bounded file reads in an isolated transaction. Cover `list`, `stat`, history and diff readers under the same policy.

**Verified:** Used one `Repository` and an in-memory SQLite wrapper that pauses the old tree's `SELECT type, size…` before executing it. After the ref update, gc reported `{ reachable: 3, deleted: 3 }`. Resuming returned **`null`**; an immediate fresh read returned **`new`**. No sleeps or timing assumptions were used.

## 4. Should-fix — repo-handle calls do not trigger promised delete recovery

**Location:** [binding.ts:234](/Users/noah/code/ai/open-orange/packages/runtime-node/src/bindings/artifacts/binding.ts:234).

**Problem:** The binding's root methods invoke `#recover()`, but all methods on handles returned by `get()` bypass it. After a failed destroy sets `#leftovers`, subsequent handle operations never retry the tombstones. The crash table promises recovery on the binding's next call; the implementation and module documentation likewise say later calls retry deletion.

**Concrete failure:** A service keeps a handle to a live repo. Deleting another repo tombstones it, but its wipe fails once. Storage recovers and the service continues using the retained handle for tokens and forks. The deleted repo's storage remains indefinitely until a root `get/list/create/delete` happens or a new binding instance is used. Handle traffic does not finish recovery.

**Fix:** Run the nonblocking recovery hook from handle methods too, preferably through a shared instance call wrapper. Preserve the existing behavior that failed cleanup does not block useful calls.

**Verified:** Instantiated the actual `Artifacts` binding with instrumented internal fetchers. Obtained a live handle, completed initial recovery, then made another repo's wipe fail during delete. After making wipes succeed, `handle.listTokens()` caused **zero additional wipes**, leaving `['dead']` tombstoned. Calling root `artifacts.list()` immediately afterward caused **one wipe** and cleared the tombstone. This reproduction exercised the production binding and a controlled transport fake.

## 5. Should-fix — the advertised 1 MiB special-file bound is false for attributes

**Location:** [gitmodules.ts:233](/Users/noah/code/ai/grove/packages/store/src/format/gitmodules.ts:233), [guarantees.md:110](/Users/noah/code/ai/grove/docs/guarantees.md:110) (the special-file row in §2's input table).

**Problem:** The input table gives both `.gitmodules` and `.gitattributes` a 1 MiB maximum. Only `.gitmodules` enforces that value. Attributes use `ATTR_FILE = 100 << 20`; with Artifacts' ordinary file limit, a 32 MiB attributes file can reach the parser. Its conversion and newline split also allocate substantial additional state. This remains finitely bounded by other counters, so it is not a blocker, but the explicit guarantee is false.

**Concrete failure:** A caller relying on the published per-file parser bound supplies a 2 MiB attributes file consisting of short lines. Grove accepts, reads and parses it, and moves the branch. The named long-section gitmodules test does not cover this distinction.

**Fix:** Enforce the promised attributes size before reading/parsing it, or explicitly correct the table to distinguish the two formats and document the larger attributes parsing bound. Add a boundary test for whichever contract is intended.

**Verified:** With `LIMITS`, committed `{ '.gitattributes': 'x\n'.repeat(1024 * 1024) }`. The **2 MiB** file was accepted and `refs/heads/main` moved successfully.

## Validation and limits of this review

- Grove `pnpm check`: typecheck and lint passed; **142/142 tests passed**, including the existing batch crash tests.
- OpenOrange `pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts`: **5/5 passed**.
- Additional small in-process scripts exercised actual implementations using in-memory SQLite or controlled transport fakes. Findings above distinguish executed evidence from static reachability and extrapolated exhaustion impact.
- Inspected `scripts/mutations.ts`; did not execute it because it rewrites implementation files in place, conflicting with the report-only instruction. Its named mutants test removal of existing checks, not whether additional paths lack those checks.
- Did not run the VPS/e2e scripts, start a server, or compare with real Cloudflare. Excluded the local dependency, pre-existing conformance violations, unbuilt features and acknowledged limits as requested.
- A deletion-only push was explicitly tested and succeeded; it is not a finding. Additional tag-name probes agreed with real git and were also discarded.

Only this report was added. The pre-existing untracked completion-plan file was neither read nor changed.
