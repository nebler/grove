# Independent review: grove and OpenOrange Artifacts

Reviewed grove `main` at `32f0cde9e1eec21c1ba064551c4f61bb635d8d89` and OpenOrange `feat/artifacts-binding`, diff `f8d1398..e6881f77851eacda3488876587bf5215f083120d`, against rubric A–D supplied for this review. No implementation changes, commits, or pushes.

**Counts: 0 blocker, 2 should-fix, 0 nit.** One finding concerns grove's design contract; one concerns the OpenOrange PR. Neither demonstrates corruption or unauthorized access.

## Findings

### 1. Should-fix — lease expiry does not perform the cleanup promised in the crash table

**Location:** grove `docs/design.md:151`; implementation `packages/artifacts/src/flows.ts:147`, `packages/artifacts/src/namespace.ts:150`; OpenOrange `packages/runtime-node/src/bindings/artifacts/objects.ts:157`.

**Problem:** The make crash row says that the lease lapsing on OpenOrange makes the incarnation a tombstone and destroys it. There is no expiry sweep or alarm on the namespace object. `get` merely hides an unfinished row; `list` filters it out; `finishDeletes` sees only existing tombstones. Only another make of that same name, or an explicit delete, tombstones the expired incarnation. Restarting the OpenOrange namespace only migrates its schema. This is a false recovery guarantee under A, rather than an integrity failure.

**Concrete failure:** A Worker stops after filling a fork but before `finish` or `abandon`. Its lease expires. The application continues using other names, or only calls `list`. The invisible unfinished incarnation and its storage persist indefinitely instead of being cleaned up on expiry. A subsequent make of the same name still correctly starts a new incarnation.

**Suggested fix:** Prefer correcting the design's invariant 3 wording and crash table to describe cleanup on a subsequent make/delete of that name, matching the existing flows comment and OpenOrange's Storage documentation. If automatic expiry cleanup is required, implement a durable sweep instead; do not call `abandonMakes` on every OpenOrange namespace restart, since Worker runners can still be alive elsewhere.

**Verified:** A small `/private/tmp/grove-review-expiry.mts` probe used the real `Namespace` and in-memory SQLite helper. It called `begin`, advanced the durable lease to an already expired value, then called `list` and `doomed`. Output: `list { repos: [], total: 0 }`, `doomed []`, while SQL still contained `{ name: 'dead', state: 'creating', lease_until: 0 }`. Source tracing confirmed no OpenOrange expiry hook. No service or real clock wait was needed.

### 2. Should-fix — OpenOrange forgets to retry cleanup after a failed create or fork

**Location:** OpenOrange `packages/runtime-node/src/bindings/artifacts/binding.ts:179` and `:215` (also the handle's `fork` at `:260`); grove `packages/artifacts/src/flows.ts:77`.

**Problem:** Once initial recovery succeeds, `#leftovers` is false. `createRepo`/`forkRepo` can subsequently abandon an incarnation and swallow a failed destroy, leaving a durable tombstone. The binding never sets `#leftovers` for these failures. Only `delete` does. Consequently later binding calls skip `finishDeletes` even after storage becomes healthy. This also affects a failed destroy of an expired incarnation replaced during a make. The disk record is correct, but the binding's extra in-memory record suppresses recovery.

**Concrete failure:** First complete a normal binding call and initial recovery. A subsequent create fails during init; its cleanup wipe also fails transiently. The create rejects and frees its name. Restore storage, then make repeated `list` or handle calls: the wipe is never retried. In a long-lived runtime, old repository storage remains until a fresh binding instance starts recovery.

**Suggested fix:** Remove the `#leftovers` negative cache and retain only the in-flight recovery promise, so later calls consult durable tombstones. If that extra namespace lookup is unacceptable, mark cleanup potentially pending around every make, including handle forks, on success as well as failure: a replaced incarnation's destroy can fail while its replacement succeeds. Add a focused binding test after initial recovery has finished, with one failing make cleanup followed by healthy storage and another call.

**Verified:** `/private/tmp/orange-review-recovery.mts` imported the actual `Artifacts` class with lightweight RPC responses representing a successful initial recovery, a failed init, an abandoned incarnation, and a first wipe that fails while later wipes would succeed. After the failed create and two more `list` calls (awaiting `Artifacts.recovered` each time), output remained `{ wipes: 1, doomed: [ 'i' ] }`. These are ordinary host I/O failures, not a malicious host. Existing binding tests cover failed deletes, but do not exercise this transition.

## Scores

| Scope | Score / 10 | Assessment |
| --- | ---: | --- |
| grove A — correct within the threat model | 8 | Ref CAS, quarantine publication, transactional writes, and gc exclusion have clear implementation paths. Finding 1 makes the written crash contract false. |
| grove B — readable | 9 | Push, fetch, fork, and gc have named entry points and short module paths. The more involved fetch selection and delta planning explain their purpose; I found no clear readability failure under the stated rubric. |
| grove C — fast enough, measured honestly | 9 | The comparison uses the same machine/client, explicit repetitions, whole-container CPU and memory, and a git baseline with fsck enabled. Large push/clone/memory gaps and engine-state sensitivity are disclosed and profiled. |
| grove D — tested where it matters | 9 | Real-git e2e scenarios cover main paths, races and crashes; in-process tests target graph checks, transaction failures, limits and stream lifetime. The requested check passed all 149 tests. |
| grove overall | 8 | Approve after making the crash contract accurate in finding 1. |
| OpenOrange PR overall | 8 | Thin host integration, pinned interface coverage, and real-git scenarios are appropriate; the live binding's cleanup suppression in finding 2 needs correction. |

**To raise grove A to 9:** Resolve finding 1 by documenting the actual retry-triggered cleanup, or by implementing the promised expiry cleanup.
Keep a focused assertion that an expired make remains isolated and that retry/delete cleans its incarnation.

**To raise grove overall to 9:** Make the design's recovery claims agree with the implementation as described in finding 1.
No broader feature work or performance redesign is required by this review.

**To raise the OpenOrange PR overall to 9:** Resolve finding 2 and add its focused regression case, including a replaced incarnation whose cleanup fails while the new make succeeds.
Keep the existing binding tests and type contract passing; no comparison with the real Cloudflare service is requested here.

## Review evidence and limits

- Read `docs/design.md` first, then README, performance documentation, e2e script and implementation/test paths. Read OpenOrange's AGENTS.md and pinned Artifacts declarations, and inspected its branch diff.
- Traced the five invariants: quarantine and graph validation before ref publication; per-move transactional CAS; crash markers and incarnation tombstones; the shared/exclusive lock and streamed-pack lifetime; body, inflation, traversal and argument budgets. Traced each crash-table category through its transaction/cleanup boundary. Only the verified exceptions above are findings; this is not a proof of the absence of other defects.
- `pnpm check` in grove: typecheck and lint passed; 149 tests passed, none failed or skipped. OpenOrange's requested `pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts`: 6 passed. Its expected injected-error log output did not indicate a suite failure.
- Read the real-git e2e scenarios; did not run them, start services, use a VPS, or rerun performance measurements. Performance judgment is from the documented methodology and measurement script. Fixed server ordering and load variation limit precision, and the docs disclose those caveats; they do not explain away the large observed gaps.
- Additional small oracle probes for unusual tag names agreed between git and grove and produced no finding. A suspected upload-buffering gap was not established for grove's native HTTP path and is not reported as a defect.
- Findings were written before reading any permitted historical plan. No earlier reviews or artifacts completion plan were consulted.

After the findings were written, skimmed only `docs/history/simplify-plan.md` to check its non-goals. They match the review scope: no resumption of dead makes, concurrent gc, oversized deep clones, mutation-testing requirement, or bounds on trusted host jobs. Neither finding asks for those features. No historical finding was used to generate this report.
