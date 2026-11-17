# Independent production review, 2026-11-17

Reviewed Grove `main` at `acdeb4e0078f3c6b10f8f486814fef92a7a30288` and OpenOrange `feat/artifacts-binding` at `8dbce0f6d63ff87bbb214cd2640a8ff2cc5b4dee`, including its diff from `f8d1398`. No prior `docs/review-*.md` file was read. No source was edited, committed, or pushed. This report is the only persistent file created by the review.

Result: **1 blocker, 3 should-fix, 0 nits. Score: 6.5/10.**

The package split, explicit SQL contract, quarantine, compare-and-set refs, durable operation records, and fenced lifecycle writes provide a strong foundation. The score remains below a production bar because a normal commit can publish content Git's strict checks reject, fork GC can undo a promised visibility boundary, a valid filename silently disappears, and validation permits quadratic CPU work. Existing tests pass despite these failures. OpenOrange inherits the first two problems through its bundled store. I found no additional verified defect specific to its adapter. Its pinned binding surface and partial-support registration are consistent with the declared supported subset, including the documented unsupported import operation.

## 1. Blocker: a shared blob bypasses the `.gitmodules` checks

Location: [connected.ts:105](/Users/noah/code/ai/grove/packages/store/src/connected.ts:105), with the single-kind check at [connected.ts:114](/Users/noah/code/ai/grove/packages/store/src/connected.ts:114).

The connectivity walk records special files as `Map<oid, kind>`. One blob can occur under both special filenames. The last occurrence overwrites the earlier required check. The root tree is visited before its children, so a nested `.gitattributes` can replace the root `.gitmodules` classification.

Concrete failure: commit these two paths with identical contents:

```text
.gitmodules
sub/.gitattributes
```

```ini
[submodule "../../hooks"]
 path = x
 url = https://example.com/x
```

`Repository.commit()` succeeds and publishes the commit. The blob only receives the attributes line-length check. Git rejects the equivalent reachable graph with `gitmodulesName: disallowed submodule name: ../../hooks`. A writer can therefore defeat the submodule security validation by adding an alias. The same connectivity code checks smart-HTTP pushes in both hosts. This contradicts guarantee 1, including the claim that Grove is never less strict than Git 2.50.

Suggested fix: record every required classification per OID, then run both checks where appropriate. A set of `(oid, kind)` pairs or an OID-to-set map is sufficient. Add regression cases for aliases in one tree and across tree depths, through both commit and receive.

Verified: an in-memory repository using the existing SQLite seam accepted the graph through `updateRefs`, and independently through ordinary `Repository.commit({changes, message})`. A temporary Git repository containing the same blob and trees failed `git fsck --strict --no-dangling` on local Git 2.50.1. The existing 89-case names/content oracle tests classify special files separately and do not exercise this alias interaction. No running host was required for this reproduction.

## 2. Should-fix: a fork inherits source pins, and GC republishes its dropped history

Location: [lifecycle.ts:60](/Users/noah/code/ai/grove/packages/store/src/lifecycle.ts:60), [gc.ts:91](/Users/noah/code/ai/grove/packages/store/src/gc.ts:91), and [gc.ts:161](/Users/noah/code/ai/grove/packages/store/src/gc.ts:161). OpenOrange's integration is [binding.ts:103](/Users/noah/code/ai/open-orange/packages/runtime-node/src/bindings/artifacts/binding.ts:103).

A host fork copies the source's `exports` table along with its objects and refs. Those pins belong to source readers, whose completion removes pins only from the source. `seal(defaultBranchOnly)` quarantines the dropped branches but leaves the copied pins. GC includes pinned roots in `live`, then removes every live object from quarantine. It consequently makes the dropped history readable by ID again.

Concrete failure: begin a fetch of a non-default branch, fork the database while its pin exists, and finish that fetch on the source. Seal the child with only its default branch. Before GC the dropped commit reads as null. After the child's scheduled GC it reads successfully, although the child still has only its default ref. GC also clears `gcNeeded`. When the orphaned pin expires, nothing schedules another collection, so the dropped objects can remain published indefinitely until another write triggers GC. Fetch-by-want still checks actual ref reachability; the demonstrated exposure is the store's by-ID read API, which Rivet also exposes as actor actions. OpenOrange inherits the storage and cleanup failure, though its current public binding does not expose these by-ID methods.

Suggested fix: discard inherited reader/export sessions in the child as part of fork finalization. Also distinguish roots retained for an in-flight reader from roots whose objects may be published, and retain or schedule cleanup when expiring pins are the only reason unreachable objects survive. Keep these changes in the fenced finalization transaction where applicable.

Verified: created two independent branches, planned a fetch of the second, copied all six database tables into a separate in-memory database to model the host snapshot, and drained the source fetch. After child seal, `readCommit(secret)` was null. Child GC returned `{reachable: 6, deleted: 0}` and the same read became non-null. After expiring the child's copied pin, `needsGc()` was false and the commit remained readable. This verifies the store failure; a live Rivet or OpenOrange fork was not run. The existing default-branch-only test has no inherited pin, so it misses this interaction. Guarantees 5 and 8 promise stronger cleanup and isolation than this sequence provides.

## 3. Should-fix: the file API silently drops a file named `__proto__`

Location: [input.ts:176](/Users/noah/code/ai/grove/packages/artifacts/src/input.ts:176).

`commitInput()` copies caller-supplied paths into an ordinary `{}` using property assignment. Assigning a string or null to `changes["__proto__"]` invokes the inherited prototype setter rather than defining an own property. Byte contents can change the accumulator's prototype instead. Subsequent `Object.entries(c.changes)` omits that path.

Concrete failure: send JSON `{"changes":{"__proto__":"hello"},"message":"m"}` through the Rivet file API. Validation succeeds and the commit lands, but the requested file is absent. A delete using that key is likewise dropped, leaving an existing file untouched. `__proto__` is a valid Git filename, so success with a silently omitted change is data loss at the API boundary.

Suggested fix: construct the validated entries with `Object.fromEntries`, or use a null-prototype dictionary. Test this exact key for string contents, byte contents, and deletion through the validation seam and repository API.

Verified: parsed the JSON above, passed it through exported `commitInput`, and observed `Object.keys(result.changes)` equal `[]`. Committing that result succeeded; reading `main:__proto__` returned null. The existing malformed-content tests do not cover property names with prototype setter behavior. This seam is used by Grove's file API; OpenOrange's current Artifacts binding does not offer commit.

## 4. Should-fix: file-change validation blocks the event loop with quadratic work

Location: [commit.ts:47](/Users/noah/code/ai/grove/packages/store/src/commit.ts:47).

For each written path, `checkCommit()` searches every written path with `find(q => q.startsWith(p + "/"))`. Independent sibling files take the full search every time, producing quadratic work before the first database operation. The API has no change-count or aggregate-content bound that controls this scan. The pack inflater's CPU budget does not cover file API commits.

Concrete failure: submit a commit containing 16,000 independent files named `file0` through `file15999`, each containing `x`. Local validation alone consumed about 2.3 seconds synchronously. Increasing the count increases the pairwise scans quadratically, so a small JSON request can monopolize the node's JavaScript event loop and delay unrelated actors. This conflicts with guarantee 2's claim that file API work is bounded by what it touches.

Suggested fix: replace the all-pairs scan with a path-component trie, or check each path's ancestor prefixes against a set of written paths. This makes work proportional to path bytes rather than the square of the number of changes. Add a regression check based on work counts or input structure rather than a fragile wall-clock threshold.

Verified: invoked the actual exported `checkCommit()` with valid independent siblings and the production file limit. Small local probes at 4,000, 8,000, and 16,000 entries confirmed the expected growth; the 16,000-entry case took 2,279 ms. No database, host, or large file contents were involved. The existing file API tests cover conflicts and limits but do not detect this algorithmic cost. This affects Grove's exposed commit action, not OpenOrange's current binding methods.

## Verification and coverage limits

Read Grove's guarantees, crash-step table, store design, README, and end-to-end script. Inspected the store's formats, connectivity, refs, receive, fetch planning, file/history operations, GC, pins, copy sessions, lifecycle fencing, namespace operations, tokens, input checks, and Rivet host wiring. Reviewed OpenOrange's branch diff, contributor rules, pinned Artifacts declarations, binding and object adapters, route, runner integration, config parsing, build bundling, conformance registration, and relevant tests.

`pnpm check` passed in Grove: TypeScript, lint, and all 78 tests. The probes above used existing imports, in-memory SQLite, and small temporary Git repositories. No probe source files were saved. OpenOrange's focused binding-test command could not start: `pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/binding.test.ts` returned `Command "tsx" not found`; that checkout has no `node_modules/.bin`. I did not install dependencies. Its runtime end-to-end tests and the heavy Grove script were not run.

The passing suite does not establish every sentence of the guarantees. The first two findings are explicit counterexamples to those promises, and the existing tests do not contain their triggering interactions. The already disclosed missing GC-batch crash hook remains a verification limit, not an additional finding. The step-table recovery code and existing lease/fence interleaving tests were inspected, but this review did not perform a new exhaustive crash-state or mutation-testing campaign. No live-host result is claimed for an in-memory reproduction. The requested publishing, real-Cloudflare, historical-conformance, and documented-limit exclusions were honored.
