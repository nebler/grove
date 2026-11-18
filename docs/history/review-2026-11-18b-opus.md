# Re-check of the fixes to the 2026-11-18 reviews (grove 32f0cde..d91a337, OpenOrange e6881f7..4a76cac)

Reviewer: Claude Opus 5.5. A narrow re-check against review-2026-11-18-opus.md and
review-2026-11-18-sol.md, with the same rubric, threat model, known limits and severity rules. I read
both diffs whole and ran only light commands on the Mac.

What I ran:
- `pnpm check` in grove at d91a337: typecheck, lint, 153 of 153 tests pass.
- `pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts` in OpenOrange at
  4a76cac: 7 of 7 pass. Its installed `grove-store` and `grove-artifacts` (`file:` links) are the
  same as grove's working tree.
- The two reproduction scripts, numbers below.
- The new tests run against the old code: `work.test.ts` against `packages/store` at 32f0cde, and
  `lifecycle.test.ts` against `packages/artifacts` at 32f0cde (copies extracted under
  `/private/tmp/grove-review/old/`).
- `/private/tmp/grove-review/mem/mem.mts`: peak RSS of one push whose tree names 900,000 distinct
  missing blobs, old code against new.

Counts: **every earlier finding fixed (nit 8 in part); new: 0 blockers, 0 should-fix, 2 nits.**

## The earlier findings

### Opus 1 (blocker), push check walks in-memory objects again per move, uncharged: **fixed, and the fix is right**

`6ee27d5` and `63d5f09`: all the moves of one `moveRefs` call share one `Graph` (connected.ts). An
object is met once per call (`met`), each body walked in memory is charged to the request's meter
before it is visited, and after the walk `settle` gives every new node a verdict, children first and
without recursion. Each later move only looks up its root's verdict.

`walk.mts` (one commit with a missing parent, a 300,000-entry tree of 10.3 MiB, a 743 KiB pack):

| ref commands | 32f0cde | d91a337 |
|---|---|---|
| 1 | 1.28 s | 1.27 s |
| 20 | 24.8 s | 1.28 s |
| 200 | (about 250 s) | 1.28 s |

Test: "a push's check walks each object once" (`work.test.ts`) counts the blocks of grove-store code
the request runs (V8 precise coverage), so load doesn't affect it. At 32f0cde it fails for the reason
it names: `2733812 blocks for 1 command, 2600153197 for 1,000` (951 times as many). At d91a337 it
passes, and so does "the moves of one push share their walks, and each is still judged on its own",
which checks both orders of a good and a bad move. That test passes on the old code too; it guards
the new graph, not the old bug, and doesn't claim otherwise.

What I checked in the shared graph (part 2 of the brief):
- **A ref can't land on what another move found broken.** A verdict is set once, for good. A move's
  walk stops at a node an earlier move met, and `settle` gives a node the verdict of its first
  broken child, a missing child or a child of the wrong type (`nameProblem`, checked on each edge
  with the type the edge names). The root is checked against its own named type. A node that fsck
  refuses keeps no names, so nothing below it is trusted. Special-file problems are attached to the
  tree that names the blob (`n.special`), and a later walk reads the kept verdict from `special`
  inside the same transaction. Within one transaction, whether an object is whole can only stay the
  same: no move adds or removes objects.
- **Nothing leaves quarantine without a landing move.** Only `checkConnected`'s ok branch clears
  `quarantined` and fills `checked`, and `moveRefs` then always publishes and writes the ref. Any
  other error rolls the transaction back, and the graph is discarded with the call. The walk from
  the root stops at a node that isn't in quarantine. Such a node is published, and a published
  node's closure was published with it. Whole nodes met by a refused move stay in quarantine until a
  landing move reaches them.
- **Each body is charged once, unless a walk ran out of meter.** In memory: charged at the one visit
  `met` allows. Read back: charged by `Db.objects`, as before. After a `LimitError` the graph is
  cleared, and a later move walks again and charges again. That is still bounded: every walk charges
  before it visits, and the meter only goes down. The sum of all walks' work stays within the push's
  1 GiB.
- **1,000 moves and one broken object:** one walk, then O(1) per move. `checkConnected`'s per-move
  work is the root lookup, plus (on landing) a walk down to the first object out of quarantine, and
  each quarantined object is taken out once. `settle` is O(nodes + edges) over the whole call. The
  test above measures exactly this case.
- **Memory:** the graph keeps every node for the whole call, where the old check kept one move's map
  and one level. With 900,000 distinct missing blobs in one 31 MiB tree (in memory, near the 64 MiB
  limit for kept bodies), peak RSS was 1.49 GiB new and 1.30 GiB old (that includes the script's own
  buffers), with the check 4.8 s against 4.1 s. That is the same order as before, and both are
  bounded by the push's byte allowance. For express, docs/perf.md reports the same memory after
  `63d5f09`. Not a finding.
- The `reached` set (used to mark gc needed) now stops at objects an earlier move of the same call
  took out. The old walk stopped there too. At worst a spurious gc hint, which is harmless.

### Opus 2 (blocker), quadratic fetch negotiation: **fixed, and the fix is right**

`13db75f`: `oldest` is computed once, when the wants' walk ends. `negot.mts` (`have a`, `want b`, with
a's dates all newer than b's):

| NA | NB | 32f0cde | d91a337 |
|---|---|---|---|
| 10,000 | 10,000 | 469 ms | 596 ms |
| 30,000 | 10,000 | 27,994 ms | 934 ms |
| 50,000 | 10,000 | 56,819 ms | 1,392 ms |
| 50,000 | 20,000 | 109,724 ms | 1,668 ms |

Every run sent NB + 1 objects (b's commits and its tree). Load was 3 to 11 during the runs, so only
the shape counts, and it is now linear.

**Can it miss an object the client lacks?** No. After the wants' walk ends, `met` stops growing and
`had` only grows, so the true oldest unsent commit can only get later. An earlier, smaller bound only
keeps the client's walk going longer. That walk marks as had only commits below the client's own
haves, which the client has. Stopping later never removes a commit the client lacks. `wantRound`
can't become non-empty again once it is empty (`wantNext` is then `[]`). The break test is the old
one, with `wantsEnded` in place of `!wantRound.length`.

Test: "a fetch's negotiation is linear" (`work.test.ts`) fails at 32f0cde for the reason it names
(`1177222 blocks, then 4324269 for twice the commits`, 3.7 times against a limit of 2.6), and passes
now. It also asserts that nothing is left out (`objects === nb + 1`).

### Opus 3 and Sol 1 (should-fix), the crash table's lapsed make: **fixed, by making the sentence true**

`ffd537b`: `Namespace.doomed()` now runs in one transaction. It first tombstones every unfinished make
whose `lease_until <= now` (`#abandonLapsed`), then lists the tombstones. `finishDeletes`, the
recovery of both hosts, destroys them. OpenOrange runs it beside every binding call, and grove-rivet
on every namespace wake (after `abandonMakes`, which now shares the helper). Test: "a make whose
runner died is destroyed by the host's next recovery once its lease lapses, though nobody asks for
its name" (`lifecycle.test.ts`). It fails at 32f0cde on `the lapsed incarnation is destroyed`, and
passes now.

**Can it destroy a ready repository?** No. `state <> 'ready'` is part of the same transaction's select,
and `finish` sets `ready` in its own transaction.

**Can it destroy a make whose runner is alive and holds its lease?** Not while the lease holds:
`renewing` renews every 20 s, and the selection takes only leases that have ended. A runner that is
alive but lost its lease (renewals failing for 60 s, or an event loop pinned that long) is treated as
dead, exactly as a `begin` for the name already treated it. Its writes go to an emptied or destroyed
incarnation, its `finish` fails, and `abandon` tombstones the id again. This is the documented
design (namespace.ts's header), now reached sooner. Sol warned against `abandonMakes` on every
OpenOrange restart, and the fix doesn't do that: it uses the lease only.

### Opus 4 (should-fix), invariant 5 and the limits table: **fixed**

The meter's header, invariant 5 and the limits table now say that a push's check charges bytes for
each body it walks in memory, and that tree entries are items for the file API only. The push's
item allowance is now listed as pkt-lines. That matches the `charge("items", …)` calls: pkt-lines,
ref pages, the file API's ids and tree entries, a diff's entries and a log's commits.

### Opus 5 (should-fix), no test of work per byte: **fixed**

`work.test.ts`, above. It counts work instead of timing it, which is the better choice on a shared
machine.

### Sol 2 (should-fix), OpenOrange's negative cache skipped recovery after a failed make: **fixed, and the fix is right**

`53658ff` removes `#leftovers`. `#recover` now starts `finishDeletes` beside every call unless one is
already under way. New test: "a create whose cleanup fails after recovery ran is cleaned up beside a
later call". By reading: at e6881f7, `#leftovers` is false after the first recovery, a failed
create's failed wipe never set it, and the later `list` would skip recovery, so `finished` stays
`[]` and the last assertion fails. I didn't run it against the old binding, because that needs a
checkout of the OpenOrange repository. The case Sol also named (a replaced incarnation whose destroy
fails while the new make succeeds) has no special path any more, so this covers it. See new nit 1
for what this costs.

### Nits 6 to 10

- **6 (e2e for invariant 4 can't fail): fixed by dropping the claim.** Invariant 4 now cites the e2e
  check only for "gc isn't starved", and a comment in `e2e.sh` says the unit tests show the rest.
  That is true.
- **7 (e2e-result.txt names no commit): fixed.** `dev.sh` writes `.revision` and `e2e.sh` prints it:
  `grove 21a14a3 on Linux … aarch64, 2026-11-18T03:01Z`, 135 of 135 PASS. 21a14a3 contains every
  code change of the pass.
- **8 (perf: medians only; profile from another commit): fixed in part.** Each metric now has its
  range and the load. The table is at `15223ed`, and perf.md says plainly that `63d5f09` came after
  it, with a same-machine measurement of the check (2.67 s to 2.88 s). The "what cost most" profile
  is still from `c718465`, and it is labelled.
- **9 (repository.ts "none calls another"): fixed.** git-http.ts's header now explains why a gc
  between two methods of one request is safe. I checked it against `send`'s doc: a want no ref
  reaches is refused under `send`'s own share.
- **10 (OpenOrange alarm test name): fixed.** It is renamed to "…, again after a restart", and the
  module page is updated.

## New findings

No blockers and no should-fix.

### Nits

1. **OpenOrange: every binding call now sends the namespace object a `doomed` request, a transaction,
   beside it, and nothing measures that cost.**
   `packages/runtime-node/src/bindings/artifacts/binding.ts:178-190`. With `#leftovers` gone, each
   call that finds no recovery under way starts `finishDeletes`. That is one more namespace request,
   and it opens a transaction. That transaction is queued ahead of the call's own namespace
   statements (`objects.ts`'s queue), so "never in its way" holds for the destroys but not quite for
   this one round trip. It is correct, and Sol offered it as the simpler fix. It is the one
   per-call cost the pass added without a number. Fix: measure a `get` or `list` before and after,
   or skip the request while nothing can be pending: no make or delete since the last empty
   `doomed`, and no lease that could have lapsed.
2. **grove: a dead branch in `nameProblem` suggests a state that doesn't exist.**
   `packages/store/src/connected.ts:171`: `c.verdict === undefined ? "missing …" : null`. A node
   without a type is never visited, so it never gets a verdict: `n.verdict ??= why` applies only to
   trees with `special`. The `null` arm can't run. A reader of the new graph code, which is the
   densest code in the store, has to work out that it is dead. Fix: return the "missing" reason
   whenever `c.type === undefined`.

## design.md's changed sentences, against the code

- Invariant 3: "Both hosts run one recovery, `finishDeletes` … `doomed` first makes a tombstone of
  every make whose lease lapsed." True (flows.ts:147-150, namespace.ts:212-218, rivet's
  namespace.ts:126-129, OpenOrange's binding.ts:178). The test it names exists and checks it.
- Invariant 4: the e2e citation narrowed to liveness. True.
- Invariant 5: the pkt-line reader, the pack reader and the check's in-memory bodies charge the one
  meter; a push's moves share one walk; a fetch bounds its negotiation once. True of the code this
  pass touched. The two tests it names exist and count work.
- Push step 3: "on one graph that all the moves share … the objects a landing move found whole leave
  quarantine." True.
- Delete paragraph and the crash table's seal, make and delete rows: true for both hosts as written.
  On grove-rivet, a make's runner runs in the namespace actor, so "its runners died with it" holds,
  and a failed destroy waits for the next wake, as the row says.
- The limits table: the counters each request charges match the `charge` calls.

## Scores (out of 10)

| | before | now |
|---|---|---|
| grove A: correct inside the threat model | 5 | 9 |
| grove B: readable | 8 | 8 |
| grove C: fast enough, measured honestly | 8 | 9 |
| grove D: tested where it matters | 7 | 9 |
| **grove overall** | **5** | **9** |
| **OpenOrange pull request** | **6** | **9** |

- **B (8):** the new `Graph` is correct but dense (`met`, `open`, `next`, `quarantined` and
  `verdict` on one node, two passes and a third walk for `checked`). `Db`'s near-duplicate lookups,
  named in the first review, are untouched.
  To raise it: name the node's states in one comment or type (met, found, settled), drop the dead
  branch (nit 2), and merge `Db`'s lookups into two or three.
- A, C and D are at 9. Re-profiling at the measured commit and measuring nit 1 would make C
  complete, but neither would stop an approval.
