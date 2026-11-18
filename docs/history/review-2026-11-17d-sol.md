# Independent production review — 2026-11-17

Reviewed grove `main` at `e29b99ed4ddd6d96c11a21d86ab7d5e7f0a257b4` and OpenOrange `feat/artifacts-binding` at `72e2cddc9e1e09b65d75d7c18475785ff8581877`, with OpenOrange scoped to `f8d1398..HEAD`. No prior `docs/review-*.md` was read. No code was edited, committed or pushed.

**Verdict: 1 blocker, 3 should-fix, 0 nits. Score: 6.5/10.**

The package boundaries, quarantine invariant, incarnation identity, fenced lifecycle writes and generation checks are thoughtful and mostly supported by useful behavioral tests. What keeps this from 10 is that byte limits still permit severe synchronous algorithmic amplification, an ordinary valid git object can exceed JavaScript's argument limit, and one transient write failure poisons the live repository's GC bookkeeping. These are production availability and git-fidelity gaps despite a green suite. OpenOrange inherits all four through the store it bundles; I found no additional independently verified defect in its binding surface. Its pinned method/result types and partial-support registration are consistent with the declarations reviewed.

## Findings

### 1. Blocker — `.gitmodules` validation amplifies a small file into quadratic synchronous work

**Location:** [packages/store/src/format/gitmodules.ts:208](/Users/noah/code/ai/grove/packages/store/src/format/gitmodules.ts:208), with the section concatenation at line 169 and repeated name validation at line 215.

**Problem:** The parser constructs the full `section.submodule.key` string for every key. The callback scans that full name with a regular expression and scans/splits the submodule name again with `goodName`. A section of length S followed by K short keys costs O(S × K), although the input is only O(S + K). The work is synchronous on the hosting JavaScript thread. The 32 MiB file limit and pack inflation limits do not bound this amplification to a practical CPU budget.

**Concrete failure:** A write-token holder pushes a commit containing a `.gitmodules` with one very long, valid submodule name and many `path=x` lines. This blocks the process while connectivity validation runs, affecting other repositories sharing that process. A file well below the file limit already consumes a full second; increasing both dimensions remains permitted. The same validation runs on the file API and on copied graphs.

**Verified locally:** Called the actual `specialFileProblem('gitmodules', blob)` with `'[submodule "' + 'a'.repeat(S) + '"]\n' + 'path=x\n'.repeat(K)`. All three were accepted (`null`):

| S | K | Input bytes | Synchronous time |
| ---: | ---: | ---: | ---: |
| 16,384 | 1,024 | 23,567 | 71 ms |
| 32,768 | 2,048 | 47,119 | 274 ms |
| 65,536 | 4,096 | 94,223 | 1,086 ms |

This is measured fourfold work for each doubling of input, not a claim based only on a large hypothetical allocation. Also exercised `Repository.commit` with the 94,223-byte case, proving the validator is on the actual write path. No maximum-size attack was run.

**Suggested fix:** Parse section identity separately from each key, validate a submodule name once when entering its section, and dispatch on the short key without reconstructing or rescanning the section. Add a regression with a long section and many short keys that checks work scales with input. This contradicts guarantee §2's broad hostile-input CPU promise; the existing gitmodules oracle cases check verdicts, not this cost.

### 2. Should-fix — `ls-refs` lets a read token request refs × prefixes work

**Location:** [packages/store/src/upload-pack.ts:78](/Users/noah/code/ai/grove/packages/store/src/upload-pack.ts:78).

**Problem:** `wanted` runs `prefixes.some(...)` for every ref. Neither prefix count nor their combined comparison cost is capped. The 8 MiB negotiation-body limit still permits hundreds of thousands of distinct prefixes. The 256-have bound applies to another command and provides no protection here.

**Concrete failure:** A read-token holder sends `command=ls-refs` with many nonmatching `ref-prefix` arguments to a repository with many refs. Almost no response data is generated, but the shared process synchronously checks every pair. Repeating that request consumes CPU without requiring write access or a large upload. Large repositories can be assembled over multiple permitted pushes.

**Verified locally:** Invoked the actual exported `uploadPack` with a minimal repository stub supplying refs, real pkt-line encoding and v2 dispatch. Instrumented `String.prototype.startsWith` only for comparison counting, restoring it after each call. With N refs and N distinct nonmatching prefixes:

| N | Body bytes | `startsWith` calls | Time with instrumentation |
| ---: | ---: | ---: | ---: |
| 1,000 | 31,918 | 1,002,002 | 26 ms |
| 4,000 | 130,918 | 16,008,002 | 252 ms |
| 10,000 | 328,918 | 100,020,002 | 759 ms |

The request in the largest check is under 4% of the allowed body size. No runtime server was started for this check.

**Suggested fix:** Match through a prefix trie or sorted, collapsed prefixes with a bound on total work; alternatively reject excessive prefix complexity explicitly. Add an adversarial ls-refs test. Guarantee §2's bounded-negotiation tests cover haves and bodies, leaving this reachable command unprotected.

### 3. Should-fix — a valid wide tree throws a stack overflow during connectivity validation

**Location:** [packages/store/src/connected.ts:107](/Users/noah/code/ai/grove/packages/store/src/connected.ts:107).

**Problem:** `next.push(...named(t, data))` turns a tree's entry count into a JavaScript function-argument count. The runtime argument limit is much smaller than what the permitted tree-object size can hold. This is independent of the documented tree-depth limit.

**Concrete failure:** A tree with 130,000 distinct sorted filenames, all pointing at the same blob, needs only two distinct objects and is 4,550,000 bytes. It fits the push object-count and file-size bounds. Moving a ref onto it throws instead of publishing a valid graph; a commit containing that tree takes the same path. The missing Cloudflare folder-entry limit is documented, but a runtime exception on a valid git tree is an additional behavior, not enforcement of that limit.

**Verified locally:** Built that tree with `encodeTree` using `f000000` through `f129999`, mode `100644`, and one existing blob. `fsckObject('tree', tree)` returned `null`. Stored the blob/tree through the real SQL helper and called `Repository.updateRefs` for `refs/tags/wide`. It threw `RangeError: Maximum call stack size exceeded`. This verifies the public ref path and its actual connectivity implementation; it does not claim a live HTTP push was exercised.

**Suggested fix:** Append graph edges with an ordinary loop, and inspect other object/ref-dependent argument spreads for the same limit. Add a wide-tree public-API regression. The current fsck verdict cases and the 12,000-file transaction test do not cover this width.

### 4. Should-fix — failure to write the first push marker permanently leaks the active-push count

**Location:** [packages/store/src/repository.ts:164](/Users/noah/code/ai/grove/packages/store/src/repository.ts:164).

**Problem:** `#pushing` is incremented before awaiting `setMeta('pushStarted', ...)`, outside the `try/finally` that decrements it. If that statement rejects once, the repository instance remains at one active push forever. Later pushes increment and decrement around that leaked count; GC always returns deferred, and `needsGc` cannot settle a dead push because it requires a zero count.

**Concrete failure:** One transient SQLite write error occurs as a push begins. Storage then recovers and later pushes work, but garbage left by rejected pushes and deleted branches is never collected while this instance remains alive. Repeated GC alarms cannot repair it. A restart repairs the in-memory count, which is a recovery workaround rather than normal error recovery.

**Verified locally:** Wrapped the existing in-memory SQL seam to throw exactly once when `params[0] === 'pushStarted'`, then delegate every subsequent operation unchanged. After `init`, the first `receive(Buffer.alloc(0), [])` rejected with the injected error; the second returned `{ unpack: 'ok', results: [], moved: [] }`; `gc()` still returned `{ deferred: 'a push is under way' }` with no push running. No database corruption or permanent storage fault was needed.

**Suggested fix:** Put marker acquisition under cleanup that always balances the increment, including marker-write failure, while preserving the durable mark if its outcome is uncertain. Add a transient-error regression before the first object batch. Existing crash/error tests inject later in the operation and therefore do not detect this failure.

## Guarantee and test assessment

Read `docs/guarantees.md`, `docs/store-design.md`, README, the e2e script, store/artifacts lifecycle and graph code, Rivet host wiring, and OpenOrange's binding/objects/route, integration diff and pinned Artifacts declarations. The following distinguishes inspected evidence from execution or a universal proof.

| Promise group | Assessment |
| --- | --- |
| §1: well-formed, whole graphs | Quarantine, type checks and special-file checks are centralized. Oracle tests check actual acceptance/rejection and would detect removing those checks for their fixtures. Finding 3 exposes an untested valid width. No mutation testing was performed. |
| §2: bounded hostile input | Not established: findings 1 and 2 are measured counterexamples to practical CPU bounds. Pack/gzip/body/have limits do not cover them. |
| §3: CAS and ref names | Public tests exercise stale expectations, conflicts and deletes; the implementation checks and writes in one transaction. No additional verified defect found. |
| §4: incarnations, leases and fences | Tests force paused host work and stale-runner writes, checking final state rather than only error strings. Host writes carry fences and handles carry incarnation IDs. No additional verified defect found. |
| §5: crash-step table | Durable push/GC marks, copy cursor and seal marker paths are present. Finding 4 adds a pre-batch error hole. As the table itself acknowledges, GC intermediate steps and some release batches lack stop-at-every-step tests; passing the suite is not evidence those interruptions were executed. |
| §6: copy and bounded transactions | Copy pages, final releases and GC have explicit batching, with row-count instrumentation for the tested workload. Copy expiry/pins and stale fences have behavioral tests. This does not prove arbitrary repository sizes or every host-native page limit. |
| §7: read-only | Namespace access and store writes both check it; the clear-versus-push regression checks the final ref state. No additional verified defect found. |
| §8: readers, pins and bytes | Tests inspect completed packs, GC outcomes, rejected by-ID reads and retained raw names. Planning precedes the bounded pack emitter; no blanket memory proof for every graph shape follows from the 100 MiB blob scenario. No additional independently verified defect reported. |
| §9: errors | OpenOrange's five local tests pass, including retry after failed startup and unexpected-error redaction. The HTTP route strips its push metadata header. These tests do not cover the internal RangeError in finding 3. |

OpenOrange's AGENTS.md requires partial registration, pinned static conformance and behavioral coverage for a new API slice. The branch supplies those registrations, fixtures and local behavior tests, plus its documented deviations. No new live Cloudflare comparison was attempted, and the known baseline violations and sibling dependency decision were excluded. I did not establish that every sentence of the guarantees is true; the counterexamples above prevent that certification.

## Validation and limits

- `pnpm check` in grove: passed typecheck, lint and all **96 tests**, zero failures/skips.
- OpenOrange `pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts`: **5 passed**, zero failures/skips. Its error logs are expected fault-injection output.
- Ran the four focused local reproductions above through stdin, with in-memory SQLite and small inputs. No additional reproduction files were created.
- Confirmed OpenOrange's installed `grove-store` copies of `format/gitmodules.ts`, `upload-pack.ts`, `connected.ts` and `repository.ts` are byte-identical to the reviewed grove files. Findings therefore apply to its current dependency as well as to the sibling source.
- Inspected e2e assertions, but did not run server/e2e, VPS, maximum-size attacks or real Cloudflare tests. Native host behavior beyond the local seams is not claimed verified. No speculative deletion/page-cap issue is included as a finding.
- Both worktrees were clean before the review report was written. This report is the only intentional file change.
