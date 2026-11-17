# Independent review, 2026-11-17h

Reviewed Grove main at `93c5f387408bbde4aa1bb30e84dad3e5952a3f88` and OpenOrange `feat/artifacts-binding` at `e22f1b72c5ba869cda02d5fe82dbe0ca9263a2c1`, with OpenOrange scoped to `git diff f8d1398..HEAD`. Report only. No code changes, commits or pushes. Prior review documents and `docs/artifacts-completion-plan.md` were not read.

**Findings: 2 blockers, 1 should-fix, 0 nits. Overall score: 7.5/10.** Grove: 7/10. OpenOrange's PR: 8.5/10, including the shared protocol finding below; no separate verified binding implementation finding.

The graph checks, quarantine, durable operation records, incarnation IDs, fences and recovery tests provide substantial correctness evidence. What keeps the work from 10 is that the required budget parameter does not enforce admission consistently at the public Repository boundary. Two host-call paths still let caller input determine work beyond the allowance, one inside a write transaction. Protocol v0/v1 also lacks annotated-tag advertisement fidelity. The OpenOrange adapter is reasonably small and its implemented binding types match the pinned declarations, but its git behavior inherits the protocol defect. Production confidence also remains limited by the deliberate Mac-only verification scope; I did not rerun the remote crash, real Rivet fork or end-to-end suites.

## Findings

### 1. Blocker: direct receive calls bypass the ref-command budget and can hold an unbounded write transaction

Location: [repository.ts:179](/Users/noah/code/ai/grove/packages/store/src/repository.ts:179), [receive.ts:95](/Users/noah/code/ai/grove/packages/store/src/receive.ts:95).

`Repository.receive(pack, moves, budget)` passes its caller's moves directly to `moveRefs`. Neither layer calls `chargeMoves`. The HTTP parser charges commands, but a host calling the public method bypasses that parser. This contradicts guarantees §2's promise that every host call uses one budget and charges work before doing it. Requiring a Budget in the signature does not protect this entry point.

Concrete failure: a host forwards user-supplied moves with a valid empty pack. Deletions of absent refs require no object reads, so they never consume `inflate`, `read` or `special`. Every deletion still performs ref lookups and a delete inside one transaction. An arbitrarily long moves list therefore monopolizes the repository's write transaction and allocates an equally long result, despite the 1 MiB command allowance. This is an unbounded resource path through the explicitly in-scope host-call API. The existing git HTTP route is protected by its parser; this finding concerns the exported store method.

Fix: enforce command admission before storage or push bookkeeping at the public receive boundary. Arrange the HTTP path so the same commands are charged once, rather than charging again after parsing. Add a direct-public-method test that submits moves beyond the allowance and proves no ref transaction starts.

Verified with an in-memory Repository and production LIMITS. `receive(pack([]), 13_000 distinct absent-ref deletions, callBudget(LIMITS))` returned `unpack: "ok"` and 13,000 results. `budget.left("commands")` remained 1,048,576. The encoded commands exceed that allowance. Source inspection confirms the entire moves loop runs in the transaction at `receive.ts:95`. Probe: [grove-review-h-probe.mts](/private/tmp/grove-review-h-probe.mts). No exhaustion-sized input was run.

### 2. Blocker: file-read path bytes never consume the call budget

Location: [files.ts:136](/Users/noah/code/ai/grove/packages/store/src/files.ts:136), reached from [repository.ts:117](/Users/noah/code/ai/grove/packages/store/src/repository.ts:117) and the Rivet read/stat/list actions.

`findPath` bounds directory depth, but never bounds or charges path bytes. It splits the caller's string and creates a UTF-8 Buffer for each component before looking up an entry. A path with one enormous component passes the depth check. Storage and tree-entry counters constrain the existing repository, while the input allocation remains independent of every allowance. `read`, `stat` and `list` share this path.

Concrete failure: a service exposes the file API and passes a fresh call budget, as documented. A caller supplies a huge nonexistent filename against a tiny existing repository. Grove scans the input and allocates a Buffer proportional to the supplied filename, then returns a miss without consuming any `body` allowance. Increasing the filename increases work and memory without reaching a limit. This can exhaust the host process through a file API call. The public method itself imposes no input-size bound; a separate host transport limit would only add an external restriction absent from the store's guarantee.

Fix: admit and charge caller-supplied path and ref bytes at the public file-read boundary before path splitting, UTF-8 conversion or SQL binding. Apply this consistently to read/stat/list and other public methods that accept caller-sized strings. Use an initial string-length check to reject clearly oversized strings before scanning their UTF-8 byte length. Add tests for a shallow oversized path and for a budget with no body allowance.

Verified using a committed one-file repository. With a Budget whose `body` allowance was zero, `read("main", "a".repeat(2 << 20), budget)` returned null. Instrumenting `Buffer.from` confirmed it converted the entire 2 MiB component; the body counter remained zero. Production call budgets likewise do not charge this path. Probe: [grove-review-h-probe.mts](/private/tmp/grove-review-h-probe.mts). No exhaustion-sized input was run.

### 3. Should-fix: protocol v0/v1 advertisements omit peeled annotated tags

Location: [git-http.ts:112](/Users/noah/code/ai/grove/packages/store/src/git-http.ts:112). Also affects OpenOrange through [objects.ts:236](/Users/noah/code/ai/open-orange/packages/runtime-node/src/bindings/artifacts/objects.ts:236).

The non-v2 upload-pack advertisement emits HEAD and each stored ref, but never emits `<peeled oid> refs/tags/<name>^{}` for annotated tags. The separate v2 `ls-refs` implementation does peel tags. Supporting v0/v1 clone does not establish correct v0/v1 ref discovery, and the current end-to-end peeling test uses the client's default protocol.

Concrete failure: a client using `git -c protocol.version=0 ls-remote --tags` gets the annotated tag object's ID but cannot obtain its peeled commit from the advertisement. Scripts selecting tag commit IDs from the `^{}` records receive no result. This is observable git fidelity behavior in both hosts, outside the listed known limitations.

Fix: peel annotated tags while building the upload-pack v0/v1 advertisement, using the same request budget and tag-depth bound as v2, and emit their peeled records. Keep receive-pack advertisement semantics separate. Add a protocol-version-0 test for both a tag and a tag of a tag.

Verified by creating a published annotated tag in an in-memory Repository and inspecting `gitHttp`'s advertisement without a version-2 header. It contains the tag ref and no `refs/tags/v1^{}` record. A tiny native bare git repository with an annotated tag emits that record from `git upload-pack --stateless-rpc --advertise-refs`. No network server or Cloudflare comparison was used. Probe: [grove-review-h-probe.mts](/private/tmp/grove-review-h-probe.mts).

## Verification and coverage

- Read `docs/guarantees.md` first, including every promise, the §2 limit and input tables, and all 13 crash-step rows. Read `docs/store-design.md`, README and the end-to-end script. Traced request admission, pack ingestion, connectivity, reads, ref moves, pins, gc, copying, sealing and lifecycle flows across store, artifacts and Rivet.
- `pnpm check` passed: typecheck, lint and all 154 tests. This includes the existing transaction-failure recovery tests. I inspected their mechanisms; this review does not claim an independent process-kill test for each crash row.
- `pnpm exec tsx scripts/mutations.ts` passed all 46 checks. Every selected test failed when its check was removed or reordered. The script's temporary mutations were restored. The new direct-call findings exercise admission paths outside those mutation cases.
- Reviewed OpenOrange's scoped implementation and integration diff against its AGENTS.md, pinned Artifacts declarations, binding documentation and tests. `pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts` passed all seven tests.
- Independently checked the suspected OpenOrange cancellation/drain issue with an IncomingMessage probe. It did not reproduce and is not a finding. No separate crash, concurrency, security or API defect in the binding was verified beyond the shared protocol issue.
- Did not run a VPS, production instance, real Cloudflare comparison, heavy suites or excluded pre-existing failures. Did not report the local dependency, unimplemented features, declared known limits or unrelated conformance violations.

The review introduced only this report in either repository. After this review's mutation run completed and a status check showed no tracked changes, a separate concurrently running mutation process began changing store files. I left that process and its temporary changes untouched. Grove's existing untracked completion-plan document was left untouched and unread. Temporary probes and command logs are under `/private/tmp`.
