# Independent production review — 2026-11-17

Reviewed grove `main` at `b4332baceca0f5f736458891625030d2bce0c5db` and OpenOrange `feat/artifacts-binding` at `c6de303791a9a2c55c115c7a2d37f6215ee8dae4`, the latter as `f8d1398..HEAD`.

**5 findings: 2 blocker, 3 should-fix, 0 nit. Overall: 6/10.**

The package split, quarantine boundary, transactional compare-and-set, durable cleanup marks, and generation check give this a solid foundation. Grove's typecheck, lint, and all 72 tests pass. Production readiness is held back by destructive lifecycle work that is not fenced by its lease, a stale-handle incarnation check lost in OpenOrange's transport, incomplete strict-fsck filename handling, an exponential file-tree expansion, and a fetch pin that does not cover every object it sends. These affect the advertised guarantees, rather than style preferences. The existing tests exercise useful failures but do not cover these particular interleavings or adversarial structures.

## 1. Blocker — an obsolete fork runner can delete branches after the retry publishes the repo

**Locations:** [OpenOrange binding.ts:95](/Users/noah/code/ai/open-orange/packages/runtime-node/src/bindings/artifacts/binding.ts:95), [grove flows.ts:95](/Users/noah/code/ai/grove/packages/artifacts/src/flows.ts:95), [grove flows.ts:48](/Users/noah/code/ai/grove/packages/artifacts/src/flows.ts:48).

The operation/lease check happens when `ns.finish()` publishes the result, after the host's destructive work. The host API receives an incarnation and policy, but no fencing authority. OpenOrange runs `configureFork` even on `exists`, and that operation calls `applyForkPolicy`, including `keepOnly`. An old runner can therefore modify the same incarnation after another runner takes over and completes it. Rejecting the old runner at `finish()` cannot undo those modifications.

**Concrete failure:** runner A forks a target and pauses before applying its default-branch-only policy. Its 60-second lease expires. Runner B retries the same operation, finds the target already present, configures it, and finishes successfully. A caller creates a new `feature` branch on that now-ready target. A resumes, applies `keepOnly(main)`, deletes `feature`, and only then fails with `INTERNAL_ERROR` because its lease was replaced. The current incarnation remains ready with the branch gone.

**Verified:** ran the actual `Namespace`, `forkRepo`, `Repository`, and `applyForkPolicy` against in-memory SQLite and a paused host implementing OpenOrange's fork/configure ordering. Expired A's lease with an SQL update rather than waiting. B completed; a public `Repository.commit({ branch: "feature", ... })` created the branch. Releasing A changed the target's refs from `main, feature` to `main`; A returned `INTERNAL_ERROR`. This is a deterministic seam-level reproduction, not a running Rivet engine reproduction. The OpenOrange host ordering is directly present at the cited lines; native Rivet's atomic fork behavior was not independently reproduced.

**Suggested fix:** fence target-side mutations with an operation generation that the target validates atomically with each mutation. Make completion retire that authority so subsequent configure/import work from either old or completed runners is refused. Long host work also needs lease renewal, but renewal alone does not fence a delayed request. Add the exact expired-live-runner scenario to the lifecycle tests, including a branch written after the retry returns.

**Guarantee affected:** §4's claim that every step is conditional on the operation and lease, and that a runner which lost its make changes nothing.

## 2. Blocker — OpenOrange drops the incarnation when a stale handle looks up its source

**Location:** [OpenOrange binding.ts:81](/Users/noah/code/ai/open-orange/packages/runtime-node/src/bindings/artifacts/binding.ts:81).

`NamespaceState.get` accepts `(name, id?)`, but its RPC implementation only forwards `{ name }`. `handle.info()` and `forkRepo(..., incarnation)` pass the old incarnation correctly, and `ArtifactsNamespaceObject` correctly accepts `b.incarnation`; the transport between them discards it.

**Concrete failure:** obtain a handle to repo A, delete A, and create repo B under the same name. Calling the old handle's `fork("child")` reads B and records B's incarnation as the fork source. The operation forks a replacement repo the handle never represented. The extra `info()` method likewise returns B's metadata instead of `NOT_FOUND`. Token methods forward the incarnation separately and are not the failing path here.

**Verified:** transpiled the unchanged binding module in memory, resolving its grove import to the local source, and exercised the actual `Artifacts` class with a recording internal-object transport. After replacing the transport's row from `old` to `replacement`, the old handle's `info()` returned `replacement`; its `fork()` sent a begin intent with `sourceId: "replacement"`. All three captured get bodies contained only `{ name: "repo" }`. Stopped the fork at begin, before any host mutation. The checked-in stale-handle fixture covers the token path, so it does not catch this omission.

**Suggested fix:** implement `get: (name, incarnation) => call(object, "get", { name, incarnation })`. Extend the stale-handle test to call `fork()` and assert `NOT_FOUND` and no new target; cover `info()` if retaining that extension.

**Guarantee affected:** §4's incarnation-bound handles and the OpenOrange errors documentation's promise about handles after delete/recreate.

## 3. Should-fix — strict fsck misses NTFS fallback short names for special files

**Location:** [grove fsck.ts:147](/Users/noah/code/ai/grove/packages/store/src/format/fsck.ts:147).

The short-name regular expressions only match the full six-character prefix followed by a one-digit suffix. Git's fallback NTFS matching also recognizes shortened hash prefixes with longer numeric suffixes. For example, `gi7e~123` aliases `.gitmodules`; `gi7d~123` aliases `.gitattributes`. Grove accepts either as a symlink and releases the graph from quarantine.

**Concrete failure:** push a commit whose tree contains mode `120000`, name `gi7e~123`, pointing at an existing blob. Grove considers the tree well formed and permits its ref. A strict Git receiver rejects the tree as `gitmodulesSymlink`. This defeats the explicit promise to reject the filesystem spellings of special-file symlinks; it is separate from the documented omission of checks on the blob's contents.

**Verified:** `fsckObject("tree", bytes)` returned `null` for both aliases. In separate in-memory Grove repositories with the target blob present, `Repository.updateRefs` accepted a tag ref naming each tree. Local Git rejected the `.gitmodules` tree, both at ordinary `hash-object -w -t tree` validation and at `fsck --strict` after insertion with `hash-object --literally`. Git also diagnosed the attributes alias as `gitattributesSymlink`; the modules alias alone suffices for the strict-rejection finding. Checked the matching rule against [Git v2.47.0 path.c](https://github.com/git/git/blob/v2.47.0/path.c#L1276-L1328).

**Suggested fix:** implement Git's complete fallback short-name algorithm, retaining any intentionally stricter policy explicitly. Add oracle cases for short prefixes with multiple numeric suffix digits and suffix boundary cases, and exercise publishing a commit containing the tree.

**Guarantee affected:** §1's strict-fsck and NTFS spelling guarantees. The existing 50-case oracle set does not prove the general claim.

## 4. Should-fix — small accepted tree DAGs cause exponential file-operation work

**Location:** [grove files.ts:50](/Users/noah/code/ai/grove/packages/store/src/files.ts:50); callers include [history.ts:49](/Users/noah/code/ai/grove/packages/store/src/history.ts:49) and [commit.ts:60](/Users/noah/code/ai/grove/packages/store/src/commit.ts:60).

`flatten` recursively enumerates paths with no depth, expanded-entry, byte, or work budget. A valid Git graph can reuse the same child tree under two directory names at every level. Each level adds one small object but doubles the number of paths materialized. Push object-count and inflate limits do not bound this expansion.

**Concrete failure:** an attacker pushes roughly 30 trees, each containing directories `a` and `b` pointing at the preceding tree, above a one-file leaf. A later file-API commit or diff enumerates roughly a billion paths and repeatedly reads the same small set of objects, exhausting the shared process's memory/CPU. No malformed object, oversized file, or large push is necessary. An unrelated file edit also invokes this expansion.

**Verified:** built the DAG with the actual object encoders and SQLite store. At depths 12 and 13, `flatten` returned 4,096 and 8,192 paths. Published the depth-13 graph through public `Repository.updateRefs`, which accepted it. A public `diff("main", "main")` returned zero changes but performed 32,768 object reads (instrumented the SQL seam's object queries). Stopped at that small size; did not run an exhaustion test. Exponential growth at larger depths follows from the two recursive calls per level.

**Suggested fix:** put explicit work, expanded-entry, total-path-byte, and depth budgets on file operations, failing predictably before exhaustion. Update commits by traversing only affected tree paths and preserve untouched subtrees; diff trees structurally and skip identical subtree OIDs. Memoizing object loads alone does not bound the number of expanded paths or the output map.

**Guarantee affected:** the intended hostile-input resource boundary. The pack limits in §2 remain useful but do not establish bounded downstream processing of accepted data.

## 5. Should-fix — include-tag fetches send objects outside their pin

**Location:** [grove send.ts:177](/Users/noah/code/ai/grove/packages/store/src/send.ts:177).

`send` pins the client's wants, then appends annotated tags discovered by `followTags`. Those tags point to the pinned graph, but the graph does not point back to the tags. The tags therefore are not protected by the fetch's pin. Deleting a tag and running gc after fetch planning can remove a planned pack object.

**Concrete failure:** plan a fetch of main's commit with `includeTag: true`, while `refs/tags/v1` names an annotated tag targeting that commit. Delete v1 and collect garbage before the pack's object entries are consumed. The pack stream fails mid-response with `missing object <tag>`, even though the fetch has an unexpired pin.

**Verified:** reproduced through public `Repository` methods on in-memory SQLite: committed one file, published its annotated tag, called `send([commit], [], { thin: false, ofs: true, includeTag: true })`, deleted the tag with `updateRefs`, ran `gc`, and consumed the planned stream. Planning reported 4 objects; gc reported 3 reachable and 1 deleted; consumption threw `missing object 449a4a01e0e0b3018e5b52c807bfcb11f9032f03`.

**Suggested fix:** capture the auto-follow tags and pin them atomically with their selection, before gc can delete them; preserve the existing wants authorization. Add the same plan/delete/gc/consume test with `includeTag` enabled. The current fetch pin test covers the wanted commit graph but not supplemental tags.

**Guarantee affected:** §8's statement that gc never deletes what a reader needs and that a fetch sends its whole pack while pinned.

## Guarantee and recovery coverage assessment

Read `docs/guarantees.md`, `docs/store-design.md`, `README.md`, the e2e script, store format/protocol/storage/file/copy/gc paths, artifacts lifecycle/token/input paths, Rivet actors/front door, and the OpenOrange binding integration diff and pinned Artifacts declarations. Existing `docs/review-*.md` files were not opened.

| Guarantee | Assessment from this review |
| --- | --- |
| 1. Whole, well-formed graphs | Transactional connectivity/type checks and quarantine release are present. Finding 3 disproves the full strict-fsck claim. Interrupted gc batches are explicitly not tested. |
| 2. Bounded hostile input/auth order | Body, inflate, delta-base and pack limits have concrete code and test coverage. Finding 4 leaves accepted graph processing unbounded. No live front-door memory measurement was rerun. |
| 3. Compare-and-set/ref names | Shared transactional mover, component checks, deletion-first ordering and prefix collision query are present; no additional verified defect reported. |
| 4. Incarnations/operations/leases | Findings 1 and 2 invalidate the general serialization and stale-handle claims. Existing dead-runner/delete tests do not cover a live expired runner modifying an already-published retry. |
| 5. Crash-step table | Durable push/gc marks, copying cursor, tombstones and retry records exist, and the named unit tests pass. This is not proof of every crash boundary: no stopped-between-delete-batches test exists, as the table admits; live host crash tests were not rerun. |
| 6. Copy publication | Captured refs/pins, per-page transactions, source identity and final connected ref publication are present; cursor expiry tests pass. This does not fence overlapping lifecycle runners (finding 1). |
| 7. Read-only | Namespace token scope and repository write checks exist. No independent additional defect established. |
| 8. Reader visibility/pins/byte paths | Quarantine-aware by-id access and generation checks are present. Finding 5 disproves full fetch pin coverage. Finding 4 affects file operations on valid byte-preserving graphs. |
| 9. Error codes | Shared conversion and binding guards exist, with the named tests passing in Grove. No new verified code-mapping defect reported. |

The implementation therefore does not make every sentence of the guarantees true, and the documented tests do not exhaustively prove every crash/interleaving claim. The table distinguishes explicit gaps from reproduced failures; explicit untested boundaries are not counted again as separate findings.

## Validation and limits

- `pnpm check` in grove: successful typecheck and lint, **72/72 tests passed**.
- Small inline TypeScript probes exercised real Grove SQL/Repository/lifecycle code. Git oracle probes used temporary repositories and removed them.
- The OpenOrange handle probe used its actual binding module transpiled in memory with a recording transport; its dependency resolution was redirected to local Grove without writing build artifacts. OpenOrange has no installed `tsx` or resolvable `grove-artifacts` package in this checkout, so its full test suite was not run and no dependencies were installed.
- OpenOrange's pinned `Artifacts`/`ArtifactsRepo` signatures and the new partial support registration were inspected. The declared unsupported import and remote-origin differences are documented. No additional verified surface mismatch is reported.
- No VPS, heavy e2e run, server, deployment, commit, push, or code edit. Only this report was added. The known sibling `file:` dependency decision, real-Cloudflare behavioral comparison, and 119 pre-existing conformance violations are excluded.
- No finding is presented as an unverified suspicion. Runtime/engine behavior beyond the deterministic seam probes is explicitly identified above; this review does not claim exhaustive production or crash validation.
