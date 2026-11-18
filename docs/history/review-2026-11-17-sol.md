# Independent review — 2026-11-17

Reviewed grove `main` at `29dd7328b01f3088550a5703e772836b3246a3bb` and OpenOrange `feat/artifacts-binding` at `22dd6a9b66a98f18bda8ccf62f8ac7b8ab49463e`, including Orange's complete `f8d1398..HEAD` diff. **2 blocker, 6 should-fix, 0 nit findings.** Report only; no source edits, commits, pushes, VPS access, or heavy tests.

Grove's `pnpm check` passed all 66 tests. Oxlint emitted one existing warning. Additional probes ran inline through `pnpm exec tsx -e`, using the existing in-memory SQLite seam and actual store functions. OpenOrange dependencies were not installed locally; its build, conformance CLI, and end-to-end tests were not run. Host conclusions below explicitly identify inspection rather than a running Rivet/Orange reproduction. Read the requested guarantees, design, README, e2e script, prior review, pinned declarations, and Orange contributor rules.

## Findings

### 1. blocker — Clean Orange CI and release installs still require an absent sibling repository

**Location:** [OpenOrange runtime package.json:36](/Users/noah/code/ai/open-orange/packages/runtime-node/package.json:36), [ci.yaml:43](/Users/noah/code/ai/open-orange/.github/workflows/ci.yaml:43), [release.yaml:51](/Users/noah/code/ai/open-orange/.github/workflows/release.yaml:51).

The bundling plugin addresses the earlier runtime external-import problem, but both new dependencies remain `file:../../../grove/packages/...`. The lockfile resolves these to `../grove`. CI, end-to-end CI, website CI, and release check out only OpenOrange before installing; none obtains Grove. The build cannot reach the new bundling step on a clean runner. The dependency also has no pinned Grove commit, so two source builds can incorporate different implementations under the same Orange commit.

**Failure scenario:** Run the existing checks or release workflow on GitHub. There is no sibling `grove` checkout at the lockfile's directory dependency, so dependency installation fails before typechecking or producing a release.

**Suggested fix:** Make the source available reproducibly: vendor it, use an exact published dependency, or check out an explicit Grove revision at the required sibling path in every installation workflow. Then verify a packed installation without that sibling. Bundling alone does not solve obtaining the source.

**Verified by inspection:** manifests, lockfile directory resolutions, bundler resolver, and every workflow's checkout/install sequence. No clean install was executed. This is the remaining part of prior finding 5.

### 2. blocker — Quarantine validates dependencies using permissive parsers and publishes malformed Git objects

**Location:** [connected.ts:24](/Users/noah/code/ai/grove/packages/store/src/connected.ts:24), [objects.ts:21](/Users/noah/code/ai/grove/packages/store/src/format/objects.ts:21), [objects.ts:71](/Users/noah/code/ai/grove/packages/store/src/format/objects.ts:71).

Connectivity is now checked, but the parsing that defines the graph does not validate object structure. A tag without an `object` line has no dependencies according to `named`; an unknown declared tag type becomes `null`, disabling the type check. Duplicate tree names are accepted. A commit with multiple `tree` headers silently uses the last one. These are accepted into the trusted, released set, so subsequent ref moves stop walking them.

**Failure scenario:** A write-token holder pushes a checksummed pack containing a tree with two `100644 a` entries and a commit naming it. Receive-pack reports success for the branch despite the invalid tree. Another accepted commit can contain `tree 1111…` followed by a second, existing tree; the first tree header is never checked. Accepted tags can lack a target or declare an invalid target type. The store's promise of a valid Git graph therefore remains incomplete even though the ordinary missing-child case was fixed.

**Suggested fix:** Validate quarantined objects strictly before release: mandatory and unambiguous commit/tag headers, valid OIDs and declared types, valid tree modes and names, ordering and duplicate-name rules. Reject malformed objects without publishing their refs. Use the validated representation for dependency traversal; add hostile-object tests beyond missing children.

**Verified with inline probes:** A real three-object pack with duplicate tree entries returned `unpack: "ok"`, branch `ok: true`, and `clean: true` from `Repository.receive`. Actual `updateRefs` also accepted a tag containing only `tag invalid`, a tag with `type nonsense`, and a commit with two tree headers whose first tree did not exist. No Git fsck reproduction was run; the verification establishes publication of these exact malformed structures. This extends prior finding 4.

### 3. should-fix — An unrelated file-API commit renames existing non-UTF-8 Git paths

**Location:** [objects.ts:34](/Users/noah/code/ai/grove/packages/store/src/format/objects.ts:34), [files.ts:46](/Users/noah/code/ai/grove/packages/store/src/files.ts:46), [files.ts:87](/Users/noah/code/ai/grove/packages/store/src/files.ts:87).

Tree names are arbitrary Git filename bytes, but `parseTree` decodes them with lossy UTF-8 replacement. The file API flattens that decoded tree and rebuilds every entry, including untouched files, from strings. Distinct byte names can also collapse to the same map key.

**Failure scenario:** Push a valid repository with a filename whose byte is `ff`, then use `commit({changes:{other:"b"}, ...})`. The untouched filename becomes UTF-8 `ef bf bd` (the replacement character). Multiple invalid-byte filenames can silently lose entries when flattened into a string-keyed map.

**Suggested fix:** Preserve raw names when reading and rebuilding trees, including map identity. If the public string API cannot address such a path, preserve it untouched or explicitly reject the operation before changing refs; do not rewrite it lossily.

**Verified with an inline probe:** Stored a raw tree containing `31303036343420ff00` followed by the blob OID, published its commit, then committed only `other`. The resulting root contained `other` and `�`; the original filename was changed. No filesystem encoding assumptions were involved.

### 4. should-fix — GC can delete objects from an active fetch

**Location:** [send.ts:123](/Users/noah/code/ai/grove/packages/store/src/send.ts:123), [send.ts:151](/Users/noah/code/ai/grove/packages/store/src/send.ts:151), [repository.ts:193](/Users/noah/code/ai/grove/packages/store/src/repository.ts:193).

`send` plans OIDs and returns a lazy stream. It pins neither those objects nor their roots. GC protects pushes and export sessions, but not fetches. Once a ref is deleted or force-pushed, a scheduled GC can remove objects before the stream's next SQL batch reads them.

**Failure scenario:** A clone/fetch plans old tip A; another client deletes that branch or force-pushes unrelated history; scheduled GC runs; the fetch reads its next batch and fails with `missing object`. HTTP may already have sent a successful status and part of the pack. Slow clients make the window larger.

**Suggested fix:** Pin fetch roots for the complete planning/streaming lifetime, with cleanup on stream completion and cancellation, or use a stable storage snapshot. GC must honor that pin. Test a ref deletion and GC between planning and consumption and between stream batches.

**Verified with an inline probe:** Called `send([A], [], ...)`, removed A's only ref, ran `gc`, then consumed `chunks`. Consumption threw `missing object 6cdcac6ecd33358dfe196377c4386685fbdb9779`.

### 5. should-fix — Interrupted-push recovery consumes its evidence before scheduling durable cleanup

**Location:** [repository.ts:175](/Users/noah/code/ai/grove/packages/store/src/repository.ts:175), [Rivet repo.ts:97](/Users/noah/code/ai/grove/packages/rivet/src/repo.ts:97), [Orange objects.ts:137](/Users/noah/code/ai/open-orange/packages/runtime-node/src/bindings/artifacts/objects.ts:137).

`interruptedPush` deletes `pushStarted` and returns true. Only afterward does either host persist its schedule/alarm. A crash or scheduling error between those steps leaves neither marker nor scheduled recovery. The same evidence gap exists when `receive` removes the marker in `finally` before its host handles `clean: false`.

**Failure scenario:** Restart after a push died between object batches. The marker is cleared; the process crashes before the GC alarm is set. The next restart finds nothing and leaves the abandoned objects indefinitely. This contradicts guarantee 5's recovery at every step.

**Suggested fix:** Retain a durable `gcNeeded` intent until successful collection, or acknowledge the interrupted-push marker only after durable scheduling. Make both startup and failed-push scheduling repeatable across crashes and errors.

**Verified:** An inline probe wrote `pushStarted`, called `interruptedPush` (true), and reconstructed `Repository` on the same SQL database. A second check returned false without any GC or schedule. Host source confirms scheduling follows that destructive read. The precise host crash window was verified by inspection, not process termination. Prior finding 9 is only partly fixed.

### 6. should-fix — Successful pushes can retain arbitrary unreachable packs without scheduling GC

**Location:** [receive.ts:105](/Users/noah/code/ai/grove/packages/store/src/receive.ts:105), [Rivet repo.ts:115](/Users/noah/code/ai/grove/packages/rivet/src/repo.ts:115), [Orange objects.ts:164](/Users/noah/code/ai/open-orange/packages/runtime-node/src/bindings/artifacts/objects.ts:164).

`clean` means every requested ref move succeeded, rather than that the push left no garbage. A pack can include objects unreachable from any requested ref; even an empty move list makes `every` true. Both hosts schedule GC only for `!clean` or an interrupted push. There is no independent periodic collection in these hosts.

**Failure scenario:** A write-token holder repeatedly sends valid, under-limit packs of unrelated blobs alongside a successful/no-op ref update. Every response is clean and no cleanup is arranged. Even without malicious input, successful force-pushes and deletions can leave obsolete history permanently because they also count as clean. Per-push bounds do not constrain retained disk usage across requests.

**Suggested fix:** Schedule eventual GC after successful object ingestion and ref removal/replacement too, coalescing durable alarms. Alternatively, determine residual quarantine/unreachable work conservatively and persist a collection intent whenever it may exist.

**Verified with an inline probe:** `Repository.receive` accepted a one-blob pack with no moves, returned `{unpack:"ok", results:[], moved:[], clean:true}`, and increased stored objects. Inspection confirms both hosts omit scheduling for that result.

### 7. should-fix — Ref validation accepts invalid components and conflicting ref hierarchies

**Location:** [refs.ts:26](/Users/noah/code/ai/grove/packages/store/src/refs.ts:26), [refs.ts:31](/Users/noah/code/ai/grove/packages/store/src/refs.ts:31).

The regex rejects `.lock` only at the end of the complete ref, so it accepts `refs/heads/a.lock/b`. The SQL primary key prevents exact duplicates but not a ref and its descendant, such as `refs/heads/main` and `refs/heads/main/child`. Such refs cannot be faithfully created by ordinary Git clients using the files ref backend.

**Failure scenario:** Push a child branch under an existing branch, or a branch containing an intermediate `.lock` component. Grove acknowledges it and advertises it; downstream clients cannot install the advertised refs. Creating this state requires no malformed object pack.

**Suggested fix:** Implement Git's component rules completely, and enforce ref prefix conflicts transactionally with CAS. Consider the final set of moves when supporting deletion of a prefix and creation of its child in one request.

**Verified:** Actual `updateRefs` accepted both `refs/heads/a.lock/b` and `refs/heads/main/child` while `main` already existed. Local `git check-ref-format refs/heads/a.lock/b` returned nonzero. The prefix-conflict check is absent from the complete ref-update transaction; no network clone of that state was run.

### 8. should-fix — The required Cloudflare behavioral comparison remains absent

**Location:** [Orange artifacts.mdx:186](/Users/noah/code/ai/open-orange/docs/modules/artifacts.mdx:186), [generated-types-fixtures.ts:7](/Users/noah/code/ai/open-orange/packages/cloudflare-conformance/src/generated-types-fixtures.ts:7), [AGENTS.md:16](/Users/noah/code/ai/open-orange/AGENTS.md:16).

The previous review's missing documentation, support registration, and static fixture are now supplied. However, the added conformance fixture compares generated types; the new behavioral tests still exercise only Orange. The module document explicitly says no test compares Artifacts with Cloudflare. This leaves the requested behavioral-conformance workflow incomplete; same-shaped interfaces and Orange-only assertions cannot establish Cloudflare semantics.

**Failure scenario:** An incorrect default, validation rule, or error behavior is encoded into both implementation and Orange-only expected values and passes every new test. The earlier default-branch-only error illustrates why this distinction matters.

**Suggested fix:** Add deterministic behavioral comparison fixtures for supported operations, options/defaults, token behavior, and errors against the pinned Cloudflare environment; record genuine deviations. Run the prescribed conformance check. Keep `partial` until unsupported operations and comparison gaps are accurately covered.

**Verified by inspection:** the complete diff, generated-type fixture, Artifacts e2e suite, support registration, and explicit conformance disclosure. No Cloudflare calls were made. This is the outstanding portion of prior finding 17.

## Disposition of the 17 earlier findings

“Addressed” means the original failure mechanism is removed in the reviewed source, with the limits of host verification stated above; it is not a claim of exhaustive testing.

| Prior issue | Disposition and independently checked mechanism |
| --- | --- |
| 1. Delete destroys a replacement | Addressed: immutable incarnation keys, tombstones by ID, conditional operation transitions, and held-lease exclusion. Paused-host race tests pass and exercise the actual flows. |
| 2. Copy versus source GC | Addressed for the reported schedule: persisted captured roots feed source GC, pages renew the session, and finalization runs connectivity in its publication transaction. The test actually removes/rewinds source refs before GC and completes the old captured graph. Session-expiry schedules are not tested. |
| 3. Unbounded pack inflation | Addressed: header sizes are checked before inflate, `maxOutputLength` constrains both indexing and resolution, delta result sizes are prechecked, and retained bases share a 256 MiB counter. The large hostile e2e cases were inspected, not rerun. |
| 4. Disconnected receive-pack | Partly addressed: new-object quarantine and typed traversal fix ordinary missing/wrong-type descendants across all publication paths. Malformed-object parsing remains finding 2. |
| 5. Published imports | Partly addressed: the esbuild resolver bundles both bare Grove imports into the runtime. Obtaining pinned source in clean CI/release remains finding 1; a packed installation was not tested here. |
| 6. Retry changes fork intent | Addressed: persisted source incarnation, options and operation/lease identity; `sameIntent` rejects mismatches, and work reads the recorded intent. Copy resume checks its recorded source. |
| 7. Unbounded request buffering | Original unbounded paths addressed: route/method allowlist and write authorization precede Orange buffering; compressed and decompressed bodies have finite limits. Orange's outer route still buffers about 65 MiB even for fetches, before the store applies 8 MiB; guarantee 2's exact 8 MiB holding claim therefore applies only to the store layer. |
| 8. Fork into deleted Orange name | Addressed structurally: object keys use new incarnation IDs, so an old emptied object cannot collide with the new target. The updated host scenario exists but was not run here. |
| 9. Orange never collects garbage | Partly addressed: durable alarm, startup interruption check, and failed-push result handling now exist. Findings 5 and 6 cover remaining recovery and scheduling holes. |
| 10. Abandoned lifecycle work | Addressed for the reported faults: persisted expiring leases replace the in-memory guard; Orange's first binding call finishes tombstones and Rivet wake does the same. Worker loss does not depend on namespace object loss. |
| 11. Read-only creates | Addressed: `RepoHost.init` carries `readOnly` through both hosts into repository settings before publication. The store's write guards cover receive, commit, and updateRefs. |
| 12. Fork default | Addressed: omitted `defaultBranchOnly` becomes true; explicit false is preserved. Orange adds an omitted-option multi-branch scenario. |
| 13. Duplicate file/directory names | Addressed for file API changes: conflicting writes are rejected, and existing ancestors/descendants are replaced before building trees. Arbitrary pushed trees still need validation (finding 2). |
| 14. Oversized copy pages | Addressed: the query selects row lengths first, budgets compressed bytes before loading bodies, and allows one oversized row. Imports remain atomic with cursor advancement. The page test passes but does not itself exercise a row larger than the page budget. |
| 15. Unnegotiated sideband | Addressed: legacy capabilities choose raw, 1000-byte side-band, or side-band-64k framing; v2 framing remains separate. Raw behavior follows directly from the stream branch; existing CLI tests pass. |
| 16. List timestamps | Addressed: both hosts read actual per-incarnation push timestamps for the returned page. Orange has a list/get agreement assertion. |
| 17. Conformance/docs workflow | Partly addressed: partial support registration, MDX page, and static generated-type fixture exist. Behavioral comparison remains finding 8. |

## Guarantee audit

| Guarantee | Assessment of implementation and evidence |
| --- | --- |
| 1. Whole graphs of right types | The normal typed dependency traversal is real, but permissive parsing weakens the promise (finding 2). Quarantine-before-GC-deletion is ordered before any delete batch; the document correctly admits there is no crash-at-delete-batch test. |
| 2. Hostile input bounded/auth before reading | Finite body/inflate/base limits are implemented, and the e2e hostile generators target the relevant paths. Large hostile tests were not run here. Orange's outer fetch buffer is larger than the stated store limit, as noted above. No claim of bounded total concurrent-request memory was established. |
| 3. Every move CAS | Publication paths do use the shared transaction and compare expected refs. Existing stale-expect tests pass. CAS alone does not enforce valid ref hierarchies (finding 7). |
| 4. Lifecycle serialization and matching retries | Incarnations, operation IDs, persisted intent, and lease tokens implement the core claim. Tests force the original deletion/recreation and lost-runner schedules rather than checking only happy paths. Real host lifecycle failures were not induced. |
| 5. Recovery at every step | Too strong: the interrupted-push marker-to-alarm gap is finding 5. Tests exercise one push interruption and selected lifecycle failures, not every persistence boundary. |
| 6. Copy publication and pages | Captured-root retention and final connectivity checks address the original dangling-copy failure. Mid-copy source-GC and restart tests pass. Expired-session restart, crash at final publication, and one oversized row are not demonstrated by the named tests. The page budget counts compressed row bodies rather than all framing bytes. |
| 7. Read-only in both places | Correctly wired in inspected source and tested at the store boundary; create/fork host tests are present. Orange/Rivet end-to-end enforcement was not independently rerun. |

The existing tests provide useful evidence for the repaired schedules, but passing them does not establish all-step crash safety or complete Git object validity. The production blockers above remain outside those tests.
