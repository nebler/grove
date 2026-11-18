# Narrow re-check of the 2026-11-18 fixes

Reviewed grove `32f0cde..d91a337` and OpenOrange `e6881f7..4a76cac`, at those exact heads. Read both earlier reviews, the design's rubric, threat model and known limits, both complete fix diffs, and each added test. This is a re-check of the findings and changes, not another review of untouched code. No implementation edits, commits, pushes, services or VPS commands. This report is the only file created in either repository.

**New findings: 0 blockers, 0 should-fix, 0 nits.** All earlier blocker and should-fix findings are resolved. The profiling part of Opus nit 8 remains, explicitly dated and nonblocking.

## Earlier findings

| Earlier finding | Verdict | Evidence and assessment |
| --- | --- | --- |
| Sol 1, expiry cleanup promise | Fixed | `Namespace.doomed()` now transactionally tombstones unfinished rows whose lease has expired. Both hosts call `finishDeletes`; OpenOrange checks again beside later binding and handle calls. The lifecycle test exercises expiry without another request for that name. The implementation satisfies the clarified recovery trigger. |
| Sol 2, failed make cleanup never retried | Fixed | OpenOrange removes the negative `#leftovers` cache and retains only the in-flight promise. Later calls consult durable state again. This covers create, binding fork, handle fork and a successful replacement whose old incarnation could not be destroyed. The new binding test covers failure after initial recovery and succeeds only after the later call retries. |
| Opus 1, repeated uncharged push walks | Fixed | One `Graph` per `moveRefs` call caches visits and verdicts across refused as well as successful moves. In-memory commit/tree/tag bodies charge bytes before parsing. SQL bodies retain their existing charge. The operation-count regression and original reproduction confirm that commands no longer multiply the graph walk. |
| Opus 2, quadratic fetch negotiation | Fixed | `oldestSent()` runs once when the wants' walk ends. Later removal of had commits can only increase the true minimum, so the saved minimum is conservative. The operation-count regression fails on the old code; all four original reproduction sizes now finish in under two seconds here. |
| Opus 3, crash table for makes | Fixed | Same implementation change as Sol 1. The table now names the actual host recovery triggers instead of claiming that passage of time alone performs cleanup. |
| Opus 4, invariant 5 and item limits | Fixed | The design now says push graph checks charge body bytes, and distinguishes push pkt-lines from file-API tree-entry items. Its graph-sharing and single negotiation-bound claims match the changed code. |
| Opus 5, no adversarial scaling regressions | Fixed | `work.test.ts` counts V8 block executions for the two hostile shapes. This directly detects the repeated tree walk and quadratic minimum scan without relying on wall time on a loaded machine. A third test checks independent per-move results after sharing the graph. |
| Opus 6, misleading gc e2e citation | Fixed | The design cites that scenario for gc liveness; the script explains that it cannot establish fetch/gc exclusion. The existing unit tests remain the evidence for exclusion. No claim that the e2e scenario itself now detects a missing lock. |
| Opus 7, e2e provenance | Fixed | `dev.sh` records the synced revision with a tracked-dirty suffix; `e2e.sh` prints it, OS/kernel/architecture and UTC date. The checked-in result identifies `21a14a3` and its platform. It is platform provenance, not a unique hostname. |
| Opus 8, measurement spread and older profile | Partly fixed | The new measured table gives ranges alongside medians and identifies `15223ed`. The older profile is still explicitly labelled `c718465`, not represented as a fresh profile. That remaining nit does not prevent approval. |
| Opus 9, locks between git HTTP steps | Fixed | The headers explain the per-method lock shares and why intervening gc is safe: send revalidates wants, losing a common commit can enlarge a pack, and deleting a tag can remove its peeled advertisement. |
| Opus 10, alarm-persistence test overclaim | Fixed | The OpenOrange test and module page now say collection happens again after restart. They no longer claim to distinguish a persisted alarm from startup scheduling a replacement. |

## Safety of the changed paths

The shared graph keeps an object's own verdict separate from the type expected by each incoming edge. A missing, malformed or mistyped descendant propagates failure to its ancestors. A bad branch edge does not incorrectly poison an otherwise valid object for a tag. A later move to a broken object or a commit reaching it remains refused. Cached good descendants of a refused move can be published only when a successful move reaches them.

`checkConnected` collects and clears the graph's quarantine flags only after all root checks succeed. `moveRefs` publishes that collected set in the same transaction that lands the ref. A refused move leaves its good but unlanded descendants quarantined. The new mixed good/bad test checks both orders. An additional small probe checked a broken parent followed by its child: neither landed and all three stored objects remained quarantined.

Each ordinary graph-check body is parsed and charged once across the moves: either retained pushed bytes or the database read path, not both. Ordinary blob leaves need no graph-body parsing; special-file validation has its separate charged read and durable per-kind verdict. A probe with the same pack and one versus 1,000 commands charged exactly 584 bytes in both cases. For a push with 1,000 targets sharing one broken object, cached verdicts refuse subsequent moves without repeating the shared graph's bodies or edges. The new scaling test uses distinct broken commits sharing a large tree, which is stronger than repeating one tip. Graph work is proportional to visited nodes and edges plus command processing. Exhausting the meter clears partial graph state; subsequent moves cannot trust unsettled results.

The fetch change can walk extra client history, but cannot omit an object the client lacks. `had` is established only through common commits and their ancestors. Saving an older lower bound cannot mark another commit had or remove a wanted commit; it only postpones the stopping point. The regression also checks the exact object count for the unrelated wanted branch.

`doomed()` selects `state <> 'ready' AND lease_until <= now` in a transaction. `renew` and `finish` serialize with that transaction. A runner with an unexpired renewed lease is excluded, and ready rows are excluded even though their lease is zero. A runner whose lease really expired already cannot finish or renew successfully under the existing contract. A probe verified that only an expired make was returned while a ready repository and a renewed live make survived. No blanket `abandonMakes` was introduced on OpenOrange startup.

## Changed design claims

Checked every changed passage of `docs/design.md`: invariant 3's recovery description, invariant 4's narrowed e2e citation, invariant 5's charging and graph-walk explanation, the push path, delete recovery, the seal/make/delete crash rows, and the bytes/items limits rows. They agree with the code under the documented host contract. Recovery is triggered by host startup or later binding use, rather than by an autonomous expiry timer; failed destroys remain durable for another recovery. The 60-second lease and the distinction between Rivet's dead local runners and OpenOrange's independently live runners are preserved.

## Commands and reproductions

- Grove `pnpm check`: typecheck and lint passed; **153 tests passed**, none failed or skipped, about 34.8 seconds.
- OpenOrange `pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts`: **7 passed**, none failed or skipped. Injected failures emitted the expected logs.
- Original `/private/tmp/grove-review/walk.mts`, 300,000 entries: 10.3 MiB tree, 724 KiB pack. Initial one/20/1,000-move runs took **5,406 / 2,391 / 1,911 ms**. Repeated one/20 runs took **1,384 / 1,375 ms**. All were refused for the same missing parent. These are observations, not a controlled speed comparison.
- Original `/private/tmp/grove-review/negot.mts`:

| NA | NB | Objects sent | Current ms | Earlier review ms |
| ---: | ---: | ---: | ---: | ---: |
| 10,000 | 10,000 | 10,001 | 469 | 469 |
| 30,000 | 10,000 | 10,001 | 935 | 27,994 |
| 50,000 | 10,000 | 10,001 | 1,409 | 56,819 |
| 50,000 | 20,000 | 20,001 | 1,689 | 109,724 |

Each negotiation acknowledged one common tip. Earlier numbers are the prior review's evidence, not new baseline runs. `uptime` showed load averages **13.64 / 7.08 / 5.28** during this re-check; another reviewer was running tests. Scaling conclusions rely on operation counts and code, not cross-run timing ratios.

### Do the new tests detect the old failures?

All added tests pass at the fixed heads. For baseline checks, extracted old code under `/private/tmp` without changing either checkout.

- **Push scaling:** source inspection shows the old refused walk has no successful-check cache to stop later commands. The full 20,000-entry baseline replay was stopped after roughly 96 seconds to keep Mac work light. Replaying the same assertion with only the tree reduced to 200 entries failed for the intended reason: **80,608 blocks for one command versus 26,953,039 for 1,000**, exceeding the 2x threshold. The unmodified test's larger tree strengthens that distinction.
- **Fetch scaling:** the unmodified new test on `32f0cde` failed its 2.6x bound with **1,179,237 versus 4,312,264 blocks** for twice the commits. Its exact object-count assertion passed first.
- **Independent moves:** the unmodified mixed good/bad test **also passes on `32f0cde`**. It protects established behavior during the graph rewrite; it is not a reproducer of an old bug and should not be described as one.
- **Expiry recovery:** the unmodified added lifecycle test on `32f0cde` failed specifically at `the lapsed incarnation is destroyed`, with the incarnation still present. Its earlier live-lease preservation assertion passed.
- **OpenOrange cleanup:** the new test with the old `e6881f7` binding failed at the final cleanup assertion, receiving `[]` instead of `['new']`. The old binding suppressed recovery after the initial successful pass, exactly as reported. Other supporting files were the current test fixture; this isolates the changed binding behavior.
- The renamed restart e2e test changes no assertion and is expected to pass on the old code. The added SAFETY comment changes no behavior.

The large real-git e2e and performance suites were read, not rerun. The recorded 135/135 result is evidence from the fix pass, not a run performed for this report.

## Scores

Nine means no blocker, an accurate design contract, and remaining work that would not stop approval at a company that cares about quality. It does not mean no possible improvement.

| Scope | Score / 10 |
| --- | ---: |
| Grove A, correct within the threat model | 9 |
| Grove B, readable | 9 |
| Grove C, fast enough and measured honestly | 9 |
| Grove D, tested where it matters | 9 |
| Grove overall | 9 |
| OpenOrange pull request | 9 |

A now has the missing metering, bounded shared work and truthful recovery contract. B's added graph machinery has a stated purpose and separates meeting, settling and publishing. C has deterministic adversarial work measurements and disclosed timing ranges; the dated profile remains useful historical evidence. D now catches both work regressions and the two cleanup defects, with independent-move coverage guarding the larger rewrite. The OpenOrange change removes the faulty cache across every binding/handle entry point. No score is below nine, so no below-nine remediation is required.
