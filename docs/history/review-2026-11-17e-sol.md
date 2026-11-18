# Independent review, 2026-11-17

Reviewed grove main at `f64fe8a808502700eed402c56ebe85fbb003322e` and OpenOrange's `f8d1398..14532ade0c16d51521f40ea394d5230cf1997ccb` on `feat/artifacts-binding`. Read `guarantees.md` first, then the design, README, e2e script, implementations, and relevant tests. Read no other `docs/review-*.md` files. No code changes, commits, pushes, VPS commands, or Cloudflare comparisons.

**Result: 2 blockers, 3 should-fix findings, 0 nits. Score: 6.5/10.**

The SQL boundary, quarantine, compare-and-set ref moves, incarnation identities, fencing, and transaction-boundary recovery tests give this a solid foundation. What keeps it from 10 is that the resource guarantees cover the tested shapes better than the general case. Small requests can still make graph walks retain large stored frontiers, and copying captures every ref in one page. Three other explicit promises do not match the implementation. These issues affect both hosts through the shared packages; I found no additional independently verified OpenOrange-only defect in this diff.

## Findings

### 1. Blocker: graph walks retain whole frontiers before applying byte limits

Locations: [select.ts:108](/Users/noah/code/ai/grove/packages/store/src/select.ts:108), [storage.ts:89](/Users/noah/code/ai/grove/packages/store/src/storage.ts:89), and [connected.ts:145](/Users/noah/code/ai/grove/packages/store/src/connected.ts:145).

`getMany()` batches SQL parameters but accumulates all returned compressed objects in one Map. Fetch planning calls it for entire commit/tree frontiers. Reachability and auto-follow also call it for all relevant ref tips or tags. `SEND_BYTES` applies later, when streaming the planned pack. It does not bound these reads. Separately, connectivity's `found()` accumulates the entire frontier as hex strings before the loop checks its inflate budget. Refusing the graph afterward does not undo that allocation.

Concrete failure: a write-token holder builds wide histories or many large annotated tags over multiple valid pushes. A read-token holder's tiny fetch can then load all those compressed objects together. For connectivity, objects accumulated by earlier refused pushes can be named by one merge or wide tree; all sibling rows are fetched before the first over-budget sibling is refused. No request-level byte cap bounds the materialized frontier, and the tag-ref case grows with the stored repository. This can exhaust the host process. This is separate from README's known Rivet response-stream buffering issue: it occurs before pack streaming.

Fix: walk metadata separately and load/process object bodies in byte-bounded runs. Charge connectivity's remaining budget before selecting bodies, rather than after `found()` returns. Apply this to negotiation, selection, and tag following as well as outgoing pack entries. Bound or spill accumulated planning metadata too.

Verified with `/private/tmp/grove-review-bounds.ts`, using the real in-memory Sql adapter and Repository. A valid merge of 48 commits with random messages, each about 349 KiB, published successfully. `repo.send([merge], [], ...)` fetched **12,982,007 compressed bytes in one SQL result during planning**, before consuming its pack generator. With the same graph quarantined and a **4,096-byte** connectivity budget, the walk still fetched **12,982,015 compressed bytes in one result** before refusing. The script wrapped Sql to count returned `zh` bytes. No OOM-scale experiment was run; growth follows directly from both accumulating loops.

Named-test gap: the §2 connectivity test checks the returned verdict with a reduced budget, not bytes selected or retained before that verdict. The fetch e2e test puts its bulk in blobs behind small commits and trees, so it tests the later pack reads, not large commit/tag frontiers. Neither detects this counterexample.

### 2. Blocker: the copy's refs page is unbounded

Location: [copy.ts:68](/Users/noah/code/ai/grove/packages/store/src/copy.ts:68).

`refsPage()` reads every ref, pins every target in one roots string, and encodes every ref into one Buffer. `PAGE_BYTES` only controls object/delta pages. The importer then stores the entire captured refs body as hex metadata in one transaction. The exception for a single large object row does not bound this aggregate of arbitrarily many independently created refs.

Concrete failure: a repository accumulates refs through successive pushes, each within the 1 MiB command limit. A fork past the host's depth limit copies it. Its initial export, transport, and import allocations grow with every ref ever retained; sufficiently many refs exhaust memory or exceed the host's transaction cap before the bounded object pages begin. A caller able to populate refs can prepare this input without exceeding any individual push limit. This is a missing processing bound, not a request for a repository storage quota.

Fix: capture refs durably as a session, export/import them in byte-bounded pages, and keep their roots in bounded rows. Preserve the captured view and source pin across retries. Include ref capture and import transactions in the transaction-size tests.

Verified with `/private/tmp/grove-review-copy.ts`. A repository with **70,001 refs** exported a **5,168,954-byte** `refs` page, exceeding **4,194,304** bytes. All refs named an existing valid commit and each name was short. The fixture inserted them directly to keep the probe light; the same ref set can be reached with successive legal pushes. No host-cap or OOM experiment was run.

Named-test gap: "holds a page to PAGE_BYTES, or one row larger than that, framing included" creates one branch and several large files. It never exercises a large refs page. The 4,100-ref batch tests exercise final ref landing and seal, not the size of the captured refs page or its metadata transaction.

### 3. Should-fix: fsck's timestamp conversion is not linear in input bytes

Location: [fsck.ts:118](/Users/noah/code/ai/grove/packages/store/src/format/fsck.ts:118).

`ident()` converts an arbitrarily long decimal timestamp to BigInt before rejecting it as outside the signed 64-bit range. Decimal-to-binary conversion is not a single linear scan. A pack's compressed-size and inflate limits do not make the claim in the §2 fsck row true.

Concrete failure: a highly compressible commit or tag contains a timestamp of millions of decimal digits, below the 32 MiB object limit. Its ref check synchronously performs a needless large integer conversion on the server's event loop before returning the predictable range error. Repeated requests amplify that CPU cost. This is bounded by the object limit, so I classify it as should-fix, not unbounded resource use.

Fix: reject more than 19 digits first, then compare a 19-digit string against the maximum, or convert only the bounded short value. Add a hostile long-timestamp test.

Verified with `/private/tmp/grove-review-probe.ts` calling `fsckObject()` directly. Timestamps of 10,000, 100,000, and 1,000,000 nines took approximately **0.20 ms, 3.59 ms, and 68.03 ms**, respectively, and all returned the same range error. These are illustrative local timings, not a benchmark gate. The code confirms the unbounded-digit conversion. The named oracle test includes only a 20-digit out-of-range timestamp; §2 explicitly names no CPU test for fsck.

### 4. Should-fix: namespace finish does not check lease expiry

Locations: [namespace.ts:103](/Users/noah/code/ai/grove/packages/artifacts/src/namespace.ts:103) and [namespace.ts:125](/Users/noah/code/ai/grove/packages/artifacts/src/namespace.ts:125).

`#step()` compares operation and lease identities, but never `lease_until`. `finish()` uses it unchanged. Thus the §4 statements that every namespace step is conditional on the lease and that `finish` checks the lease are false. `renew()` can also revive an expired lease if no takeover has written yet.

Concrete failure: a runner stops renewing for longer than 60 seconds and later resumes. `get` correctly reports its expired make as NOT_FOUND, but that old runner can make it ready and issue a token without reacquiring an operation through `begin()`. Fences still prevent a runner whose replacement already wrote from making stale host writes; I found no data-corruption consequence here.

Fix: require an unexpired lease for finish and other steps that require ownership. Specify explicitly whether late renewal is permitted; if expiry is intended only to permit takeover, rewrite the guarantee to that narrower contract instead. Add a test where every renewal fails through expiry and the original runner finishes without an intervening takeover.

Verified in `/private/tmp/grove-review-bounds.ts`: `begin()`, expire the row's `lease_until`, observe `get()` reject with NOT_FOUND, then call `finish()` with the original Operation. It succeeds and returns a ready row and token. Existing renewal tests cover a single failed renewal while the lease remains valid, successful continued renewals, and actual takeovers. They do not cover this case and would not detect the absent expiry predicate.

### 5. Should-fix: BOM-prefixed .gitmodules is accepted despite the explicit refusal promise

Location: [gitmodules.ts:209](/Users/noah/code/ai/grove/packages/store/src/format/gitmodules.ts:209).

The parser skips a UTF-8 BOM and validates the following config. It has no unconditional BOM refusal, although §1 explicitly promises that refusal.

Concrete failure: a file-API commit containing `\uFEFF[submodule "x"]\npath=x\nurl=https://example.com/x\n` succeeds and advances main. A caller relying on the stated admission rule can therefore store a file the guarantee says must be refused. The following config is still validated; this probe does not demonstrate an injection vulnerability.

Fix: reject the BOM prefix before parsing, or amend the promise to describe the actual cross-platform parsing policy. Add a BOM case whose following config is valid.

Verified through the public `Repository.commit()` API on in-memory Sql. The commit succeeded and returned a main ref move. `specialFileProblem()` also returned null. The named names oracle test includes only "a BOM, then a bad name". It rejects the bad name, so it passes without enforcing BOM refusal itself.

## Verification and guarantee audit

`pnpm check` passed: strict TypeScript, Oxlint, **112 tests, 0 failures**. Both diffs passed `git diff --check`. Other probes ran only on the Mac with in-memory SQLite, local git, and small scripts under `/private/tmp`. Local git was 2.50.1. OpenOrange's binding and e2e tests were read, not run. No VPS or running Rivet deployment was used. Tests were not mutated; the assessments below distinguish assertion inspection from demonstrated counterexamples.

### Section 2, every bound-table row

| Input | Enforcement and named-test assessment |
|---|---|
| Push/fetch body | `git-http.ts` bounds held bytes and gunzip output and drains oversized pushes only to its drain threshold. Orange's route bounds before forwarding to the actor. Named hostile tests exercise oversize bodies and gzip expansion. Grove's unit malformed-gzip test passed; host body/memory assertions remain unverified here. |
| Pack entries | `indexPack` checks declared size before inflation, checks result size, and charges aggregate inflation; `HeldBases` checks held bytes. Named e2e bombs target each threshold. Unit header/mutation tests passed. E2e memory results were not rerun. |
| Delta resolution | Indexed waiting lists and an explicit settle stack avoid repeated searches for unresolved bases. Named forward/reversed e2e test compares successful storage timings; it detects the prior order-sensitive behavior but is not a general proof of linear runtime. |
| Ref-update commands | HTTP checks command bytes before calling receive; the named unit test checks refusal and no stored objects. This does not impose the same limit on the separate primitive `updateRefs` API. |
| Connectivity | Objects deduplicated and inflate budget shared across moves. Verdict test passed, but it does not assert pre-budget body reads or memory. Finding 1. Wide-tree test catches argument-spread failures, not large distinct frontiers. |
| fsck | Tree/name checks inspect bounded entries; commit/tag identities contain a large BigInt conversion. Finding 3 falsifies the claimed one-pass bound. No named CPU test, as the document acknowledges. |
| Special files | Size budget precedes blob reads, cached verdicts keyed by object and kind, both names checked. Named budget/cache/alias tests passed. Long-section test directly exercises the old repeated-name cost. BOM refusal is a separate false sentence, finding 5. |
| New ref placement | Directory-key and descendant-range probes replace a scan of every ref. Named test covers both clash directions and delete-before-create. Its short names do not establish a complexity bound for arbitrarily deep ref names. No additional failure claimed here. |
| ls-refs | Prefix sort/dedup and binary search implemented; named 30,000-by-30,000 timing test passed. Peel loop is capped. This bounds prefix matching, not all bytes of repository-sized output. |
| Negotiation | 256 distinct haves used for lookups, commits only acknowledged through reachability. Named e2e blob-haves case avoids reading blobs. It misses retained commit/tag frontiers in reachability, finding 1. |
| Fetch pack | Outgoing entries use byte runs, with one larger object allowed by the implementation. Planning uses different, unbounded reads, finding 1. Also, the named memory test in guarantees says under 64 MiB, while the script now checks under 160 MiB and README explains Rivet buffering. That documented known limit is excluded from findings. |
| Diff | Explicit stack, shared-subtree skip, and cumulative 250,000-entry check implemented. Named DAG e2e test tests early refusal and timing. Not rerun locally. |
| Commit input | Changed-path editing, sorted file/directory conflict detection, depth and aggregate/file limits implemented. Named 200,000-path and input-limit unit tests passed. Named e2e DAG test exercises untouched subtree preservation. |
| Copy page | Object/delta pages use compressed byte sizes plus framing; rows hashed on import. Named test checks one oversized object row. Refs page is outside that enforcement, finding 2. |
| Token | One SHA-256 and unique-hash lookup; scoped/incarnation auth and revocation tests passed. Host checks precede application body reads; Orange route constructs its own access header. Named auth e2e checks were not rerun. |

### Section 5, every crash-step row

The transaction-boundary tests deliberately reject a transaction before its callback, preserving previous committed batches. They exercise restartable disk state between atomic transactions, not torn writes inside SQLite or a real actor process. That matches the stated Sql dependency. These tests passed.

| Stopped after | Enforcement and named-test assessment |
|---|---|
| Push mark, including failed mark | `#pushing` decremented in finally; named failing-mark test checks subsequent gc runs. |
| Any push object batch | Trigger quarantines inserts; durable push mark recovered by `needsGc`. Multi-batch test fails each transaction and retries. Real SIGKILL e2e section read, not run. |
| Objects, then ref error | Finally settles quarantine/gc mark atomically. Named hook-throw test checks leftovers and collection. |
| Refused push or extra objects | Settling checks quarantine; hosts schedule afterward and on start. Named extra-blob and Orange restart/alarm tests inspect scheduling or eventual collection. Host persistence not independently rerun. |
| Branch deletion or rewind | `moveRefs` sets gc-needed in its transaction. Named gc/seal tests exercise collection after dropping refs. |
| Create/fork record | Namespace begin records intent and lease before host work. Resume, replacement, tombstone, and takeover tests passed. Expiry alone is not enforced at finish, finding 4. |
| Copy's intermediate pages | Page, fence, and cursor transaction together. Named stop/resume and expired-session tests passed. They do not establish the refs-page byte bound, finding 2. |
| Copy release/ref batches | Retry walks through released objects, releases remaining quarantine and skips landed refs. `batches.test.ts` fails boundaries and checks all refs and readable blobs. |
| Seal's initial batches | Drops remaining refs in bounded transactions and records sealGc. Named 4,100-ref boundary test checks final refs, object count, and transaction rows. |
| Seal's gc steps | Uses the same gc steps with fence check inside each mutation transaction; named boundary test retries with a larger fence. |
| Seal's final settings/fence | Final transaction writes settings, clears mark, retires fence. Named stale-runner test exercises writes after a newer runner sealed. |
| Delete tombstone | Namespace tombstones by incarnation before host destruction; startup/binding recovery walks tombstones independently. Unit recovery tests passed; Orange failure test read. |
| Gc quarantine/release/delete steps | All dead objects quarantined before deletion; generation and busy checks occur inside each transaction. Named fail-each-boundary test verifies surviving graph and final garbage collection. |

### Remaining guarantee sentences and OpenOrange PR

| Promise group | Review result |
|---|---|
| §1 graph/type/git validation | All ref-moving paths converge on connectivity or copy validation. Quarantine, type checks, strict tree/name rules, special aliases, cached prior plain blobs, and gc quarantine ordering have targeted tests. Oracle and alias tests passed. No graph-corruption counterexample verified. Explicit BOM refusal is false, finding 5. The oracle suite is a corpus, not proof of equivalence for all git input. |
| §2 prose outside table | Body/auth order, fixed front-door upstream errors, route restrictions, pack trailer/pkt lengths, changed-path commits and bounded diff have implementation checks and named cases. "A read token's fetch holds little whatever the repository holds" is false, finding 1. The broad no-recursion sentence also overstates implementation: `trees.ts` writes changed directories recursively, though changed paths have a depth cap. No separate reachable failure verified. |
| §3 compare-and-set | Current refs read within the mutation transaction; each move returns its own result; deletes processed first; names and directory clashes validated. Named stale-expect/clash tests passed. |
| §4 lifecycle | Random incarnation ids, recorded intent comparison, increasing fences, fenced page/policy writes, held-make delete refusal, and cleanup by id implemented. Paused-host race tests passed. Lease expiry promise fails independently of replacement safety, finding 4. |
| §6 copies and bounded transactions | Source refs pinned, cursors bound to sessions/source, imported object hashes checked, dead imports quarantined, final connectivity traverses released objects, and final moves batched. Named tests passed. Captured refs are unbounded, finding 2. |
| §7 read-only | Namespace token scope and store transaction-time settings checks both implemented. Clear retires fences and makes repository read-only. Named delayed push/commit/ref tests passed. |
| §8 reader visibility and fidelity | Published-object reads exclude quarantine; fetch wants checked and pinned together; include-tag pinning, generation checks, writer busy checks, and later gc tested. Byte-preserving tree edits, executable mode, tag resolution, prototype keys, author/message validation have targeted passing unit cases. Pin expiry/renewal timing and actual host streaming not rerun. |
| §9 errors | Error mapping centralized; Orange binding guard and object RPC mask unexpected internal text; failed initialization promise cleared for retry; route catches namespace transport/JSON failures and strips pushed header. Named Orange unit/e2e assertions were inspected, not executed. |
| Orange pinned API and AGENTS | Binding/result/token/handle types match the pinned declarations, including defaultBranchOnly's documented default. Support remains partial; implementation, module docs, static checks and behavioral fixtures added together. Reviewed runner routing/fork integration, build/config/protocol changes and conformance changes in the diff. No new independent finding verified. Pre-existing violations, sibling dependency, documented unsupported operations, storage quota absence, and real Cloudflare comparison excluded as requested. |

This is an independent falsification review, not production certification. The two blocker scenarios are demonstrated at small scale with the same accumulating code paths; process exhaustion and host transaction-limit failures were deliberately not induced on the Mac.
