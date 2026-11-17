# Independent production review — 2026-11-17f (Sol)

**3 should-fix findings; 0 blockers; 0 nits. Score: 8/10 overall.**

Reviewed Grove `main` at `629b04a6c45f4b76c6741cb2301a47a16e71bb70` and OpenOrange `feat/artifacts-binding`, `f8d1398..7a1288321f8ce19d364dd565af873a4b54be909d`. Report only: no source edits, commits, pushes, dependency installation, or VPS work. The existing untracked completion-plan file was left alone. No previous review or completion-plan documents were read.

The score reflects strong transaction, quarantine, fencing, and recovery design, backed by unusually useful adversarial tests. It falls short of 10 because the advertised commit input bound has holes, git's nested-tag auto-follow is incomplete, and the claimed lifetime bound on special-file parsing does not survive a failed file-API transaction. OpenOrange adds a reasonably thin host and has no separately verified finding in this review. Production host behavior and end-to-end crash recovery remain less strongly verified here than the in-process store behavior.

## Findings

### 1. Should-fix — Commit metadata bypasses the advertised aggregate byte limit

**Location:** [packages/store/src/commit.ts:60](/Users/noah/code/ai/grove/packages/store/src/commit.ts:60), especially the comparison at line 74.

**Problem:** `total` starts with the message length, but its limit is tested only inside the changes loop. An empty changes object skips the comparison entirely. Author name and email are never charged, although both are written twice into the commit object. `commitInput()` checks their types but imposes no length bound. This falsifies guarantees §2's “commit at most a push's 64 MiB” statement and its commit-input table row. Large metadata reaches encoding, hashing, compression, and storage before any later connectivity budget could reject it.

**Concrete failure:** A metadata-only commit can have a message larger than `maxPushBytes` and still land. A commit with one tiny file can also exceed the aggregate limit through its author fields. This affects Grove's file API; OpenOrange currently exposes no corresponding commit method. I do not classify this as an untrusted git-route resource vulnerability.

**Verified:** Ran both inputs through `commitInput()` and `Repository.commit()` on real in-memory SQLite, with `maxPushBytes=1024`, `maxFileBytes=512`. A 2,048-character message with `changes: {}` succeeded and stored 2,195 object bytes. A one-byte file with a 2,048-character author name also succeeded, storing 4,236 object bytes. The comparison uses these same configured limits at production sizes; no large allocation was needed to establish the bypass.

**Test gap:** `bounds.test.ts`, “a commit's paths deeper than 2,048 directories … or over a push's size in all …”, exercises oversized file content across nonempty changes. It passes with both metadata bypasses present.

**Fix:** Charge all caller-controlled commit metadata, including the duplicated signature fields, and test the initial total before processing changes. Keep incremental checks for paths and contents. Add empty-changes/message and author-size cases that assert rejection before writes.

### 2. Should-fix — `include-tag` silently omits nested annotated tags

**Location:** [packages/store/src/select.ts:163](/Users/noah/code/ai/grove/packages/store/src/select.ts:163).

**Problem:** `followTags()` examines only the objects directly named by tag refs, once, and includes one only when its immediate target is already in the outgoing set. It neither follows a tag chain to its final target nor includes intermediate tag objects. A tag pointing at an unreferenced inner tag is therefore skipped even when the inner tag ultimately names a commit being sent. With both tags referenced, the result can depend on ref iteration order.

**Concrete failure:** A protocol-v2 fetch of a branch requesting `include-tag` omits an annotated tag whose target is another annotated tag on that branch. A branch-specific fetch relying on automatic tag following does not receive that reachable tag chain. This affects both hosts through the shared store.

**Verified:** Created a two-commit git repository, annotated tag `v1` on its tip, and annotated tag `outer` on `v1`; removed only the `v1` ref. Pushed `main` and `refs/tags/outer` into Grove. Collected `Repository.send([tip], [], {ofs:true, thin:false, includeTag:true})` and inspected the pack with `ingestPack`. Grove sent nine commit/tree/blob objects and **zero tags**. Real git's `pack-objects --include-tag --stdout --revs` on the same tip sent those objects **plus both tag objects**. This comparison used local git, not Cloudflare.

**Test gap:** The include-tag/GC tests exercise a direct annotated tag. The tag-of-tag tests verify peeling for `ls-refs`; that path does not call `followTags()`.

**Fix:** Follow annotated-tag chains with a visited set and bounded reads; when their final target is being sent, include every missing tag in the chain. Make selection independent of ref order, and retain the existing atomic read-and-pin behavior. Add outer-only and reversed-ref-order cases against git's pack output.

### 3. Should-fix — A failed file-API commit rolls back the promised special-file verdict cache

**Location:** [packages/store/src/connected.ts:102](/Users/noah/code/ai/grove/packages/store/src/connected.ts:102), combined with [packages/store/src/commit.ts:111](/Users/noah/code/ai/grove/packages/store/src/commit.ts:111).

**Problem:** `checkSpecial()` records its verdict in the same transaction as the file-API commit. On a refused ref move, `writeCommit()` throws, rolling back that verdict. An already stored blob can therefore be parsed again on every failed commit that names it `.gitmodules` or `.gitattributes`. Guarantees §1 and §2, including the special-file table row, explicitly promise at most one parse per `(blob, name)` in its lifetime. That promise is false. The per-call byte budget still applies; this is not an unbounded-per-request finding.

**Concrete failure:** Store a blob as ordinary file `plain` containing `[submodule "../../hooks"]\npath = x\n`. Repeatedly try to commit those same bytes as `.gitmodules`. Each attempt correctly refuses the commit, but each parses the same existing blob again rather than reusing a persisted rejection.

**Verified:** Wrapped the real SQLite adapter to count `INSERT OR REPLACE INTO special`. After the successful plain-file commit, two failed `.gitmodules` commits produced counts 1 and 2 respectively, while `SELECT * FROM special` returned `[]` after each attempt. Both failures named the same blob, `83407f4b0ca0dc0a25702a4d85559dad20807287`.

**Test gap:** The special-file budget/cache test uses `updateRefs()`, whose rejected move returns a result without rolling back the surrounding transaction. The existing file-API rejection tests do not check cache persistence or repeated parsing.

**Fix:** Either persist deterministic verdicts independently of a rejected commit while preserving object/ref atomicity, or narrow the documented lifetime guarantee to the cache entries that actually commit. Add a repeated failed-commit test using a blob already stored as a plain file.

## Verification and guarantee audit

Read `docs/guarantees.md` first, including every input-bound row and crash-step row, then the store design, README, and e2e script. Reviewed the store, Artifacts lifecycle/input/token code, Rivet host, and OpenOrange's binding/objects/route, runtime wiring, configuration changes, pinned declarations, and associated tests. Excluded the requested known limits, unbuilt features, sibling dependency arrangement, existing conformance violations, and real-Cloudflare comparisons.

- **Grove:** `pnpm check` passed: TypeScript, Oxlint, **128/128 tests**. This includes the git object/name oracle, resource-bound tests, forced lifecycle races, transaction-size checks, and per-boundary retry tests.
- **OpenOrange:** The documented binding-test command initially failed during module loading: the installed Grove snapshot imported missing `fastEntries`. Without changing the installation or source, reran the same tests using a process-local Node resolution hook mapping `grove-store` and `grove-artifacts` directly to the reviewed sibling source. **5/5 tests passed.** This establishes behavior against the reviewed source, not the validity of the installed dependency snapshot.
- **Additional probes:** The three reproductions above, plus a small pkt-line framing probe. No full-size resource-exhaustion experiment, server startup, e2e run, live Rivet fault injection, or VPS command.
- **Mutation qualification:** I inspected named tests and enforcement placement; I did not remove each guard and rerun its named test. The document's assertion that every listed test was mutation-checked is not independently established by this review. Passing tests below mean no additional verified contradiction, not proof against every possible input or interleaving.

### §2: every per-input bound row

| Input row | Enforcement and named-test assessment |
| --- | --- |
| Push/fetch body | `git-http.ts` authenticates before body consumption and limits stored/decompressed bytes. “a body is read only with the access it needs…” passed. Orange route bounds before actor forwarding; its 4-GiB e2e was inspected, not run. |
| Pack entries | `pack-index.ts` checks header sizes before inflation and delta result sizes before application; aggregate inflation and held bases are separately bounded. Oversize header, honest-zero entries, delta-base, and numeric-parser tests passed. |
| Delta resolution | Indexed waiters plus an explicit stack; “8,000 ref-deltas in a chain resolve in linear time…” passed. No repeated whole-list resolution scan found. |
| Push ref updates | HTTP command-byte check precedes `receive()`/storage. “a push's ref updates over its limit…” passed. Parsing the bounded body still precedes that check. |
| Connectivity walk | `connected.ts` deduplicates identities, checks types, charges inflation, and walks breadth first. Budget and 130,000-entry tests passed. |
| Commit/tree/tag fsck | Date length precedes BigInt conversion; tree entries are iterated with bounded names. Long-date and git-oracle tests passed. |
| Special files | Per-call budget exists; lifetime cache guarantee fails as finding 3. Budget and long-section tests pass without covering rollback. |
| New ref placement | Key/range probes after name validation; lookup-based placement and overlength-name tests passed. |
| `ls-refs` | Sorted prefix filtering and binary search; peel depth bounded. 30,000-by-30,000 prefix test passed. |
| Negotiation | First 256 distinct haves, identity-only initial lookup, bounded commit/tag reachability. First-256 and `REACH_BYTES` tests passed. |
| Fetch planning/pack | Stored-byte runs bound SQL body reads; planning/read-run tests passed. Nested tag auto-follow is incomplete (finding 2). Documented host response buffering remains excluded. |
| GC marking | Chunked nonblob reads and identity marking; read-run/GC tests passed. |
| Diff | Explicit stack, subtree identity skip, entry counter. Exponential-path DAG test passed. |
| Commit input | Depth and file/path checks work; aggregate bound fails for metadata (finding 1). Named aggregate test covers file contents only. |
| Copy page | Export page accounting includes framing; imports check row sizes and object hashes. Page-size, 40,001-ref capture, and bad-row tests passed. Pages are host-originated, not an unauthenticated import API. |
| Token | Random token material, SHA-256 lookup through the unique hash index; auth precedes body parsing. Unit auth tests passed; live token e2e inspected only. |

### §5: every crash-step row

| Stop boundary | Recovery assessment / named coverage |
| --- | --- |
| Push mark, including failed mark write | `finally` balances process count; settlement checks it in its transaction. Failed-mark and `needsGc` race tests passed. |
| Any push object batch | Objects remain quarantined; durable push mark becomes GC work on restart. Multi-batch push retry test passed; SIGKILL e2e not run. |
| Objects stored, error before/in ref move | Settlement records GC need and clears the push mark transactionally. Throw-between-objects-and-refs test passed. |
| Refused or successful push with surplus objects | Quarantine/GC state survives; host schedules afterward. Unit behavior checked; live scheduling e2e not run. |
| Deleted/moved ref | GC mark is in the ref transaction. Seal/GC tests passed; no durability gap found in that placement. |
| Create/fork record | Intent, operation, lease, incarnation and tombstone recovery inspected. Interrupted-create, expired-runner and failed-make tests passed. |
| Fork becomes copy, some pages imported | Cursor and page writes share fenced transactions. Resumable page-copy tests passed. |
| Copy final release/ref batches | Retry traverses already released objects too. “a copy's last step: every ref lands…” injects transaction-boundary failures and passed. |
| Seal initial/drop batches | Durable `sealGc` and repeated bounded ref deletion. 4,100-ref seal boundary test passed. |
| Seal GC batches | Fenced GC steps and persisted mark. Same seal boundary test passed. |
| Seal final settings/fence retirement | Same-fence repeat refused; namespace retry receives a larger fence. Stale-policy runner tests passed. |
| Delete tombstone | Name/incarnation separation and per-tombstone cleanup. Interrupted-delete tests and Orange's failing-destroy recovery test passed. |
| Any GC step | All dead objects reenter quarantine before delete batches; generation/busy checks are transactional. GC boundary and ref/pin/push race tests passed. |

For the remaining guarantee sentences, traced ref compare-and-set and directory conflicts (§3), make leases/fences and delete/source races (§4), captured-ref sessions and publication ordering (§6), read-only checks inside writes (§7), quarantine access, byte-preserving tree edits and fetch pins (§8), and host error translation (§9). No additional reproducible defect was established. No claim is made here that the unrun Rivet/Orange e2e checks or host-internal fork/destroy atomicity were independently verified.
