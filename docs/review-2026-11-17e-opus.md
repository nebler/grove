# Review 2026-11-17e (Opus)

Scope: grove at `f64fe8a` (main), packages/store, packages/artifacts, packages/rivet, checked against
docs/guarantees.md, store-design.md and README.md. Also OpenOrange `feat/artifacts-binding`,
`git diff f8d1398..HEAD` (`14532ad`), checked against its AGENTS.md and the pinned declarations.
I wrote these findings before reading any earlier review.

What I ran: `pnpm check` in grove (112/112 pass); OpenOrange's binding unit tests
(`pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts`, 5/5 pass); a
script that checks every test named in guarantees.md exists (all do; two names are template
strings); and the scripts in `/private/tmp/grove-review/` (`nan.ts`, `nan2.mts`, `walk3.mts`),
which reproduce B1 and B2 against the real code. I did not run e2e (no VPS) or OpenOrange's e2e.

Counts: **2 blockers, 3 should-fix, 7 nits.** Score: **6.5 / 10.**

---

## Blockers

### B1. A delta whose result-size varint evaluates to NaN turns off the 1 GiB inflate bound for the rest of the pack
`packages/store/src/format/pack-index.ts:69-71, 136-140`; `format/delta.ts:10-21`

- **Problem.** `readVarint` adds `(c & 0x7f) * 2 ** shift` and never limits the number of bytes.
  Once `shift` reaches 1024, `2 ** shift` is `Infinity`, and a zero payload byte gives
  `0 * Infinity = NaN`. `inflatedLength` returns that NaN as `resultSize`. The entry's own size
  is checked with `Number.isSafeInteger`, but the result size is only checked with
  `resultSize > maxObjectBytes`, which is false for NaN. Then `inflated += e.size + NaN` makes
  `inflated` NaN, and every later `inflated > INFLATE_BYTES` check is false. So guarantee §2
  ("what it inflates to in all … by 1 GiB") and its table row ("1 GiB inflated in all") are false.
- **Failure.** A write-token holder puts one ref-delta first: base size 0, then 148 bytes of
  `0x80` and a `0x00`. They follow it with entries of 32 MiB of zeros, about 32 KiB each when
  compressed. A 64 MiB push then holds about 2,000 such entries, which is 64 GB to inflate. Both
  passes run every entry: `indexPack` inflates it, then `ingestPack` inflates it, SHA-1s it and
  hands it to the sink. Only at the end does the push fail with "unresolvable deltas". All of
  this is synchronous zlib and hashing on the event loop, so every repo actor in the process
  stalls. You can repeat it, or run it in parallel.
- **Verified.** `/private/tmp/grove-review/nan2.mts` (`npx tsx … 200`) uses 200 entries
  (6.25 GiB claimed, a 6.5 MB pack). Without the NaN entry it is refused in 156 ms with "the pack
  inflates to over 1024 MiB". With it, the push runs for 5.1 s and fails only at the end with
  "unresolvable deltas". That scales linearly to roughly 50 s per 64 MiB push. `nan.ts` shows the
  same thing on `indexPack` alone. No current test catches it: the e2e "100 of them…" test uses
  honest headers.
- **Fix.** In `inflatedLength`, refuse `!Number.isSafeInteger(resultSize)` as a LimitError.
  Better, make `readVarint` refuse more than 10 bytes, or a value over `2**53`. That protects
  `applyDelta` and every other caller too. Add a unit test with this exact delta header.

### B2. The connectivity walk reads a whole batch of quarantined objects before it charges its budget, so its memory is not bounded by the 1 GiB budget
`packages/store/src/connected.ts:74-86` (`found`), `:140-171`

- **Problem.** `found()` fetches `hex(o.z)` for up to 400 quarantined non-blob objects in one
  query. Their sizes are charged against `walk.budget.inflate` only afterwards, one by one, as
  the frontier is processed. Within one push this is bounded by the pack (at most 64 MiB of `z`).
  But the walk also reaches what earlier pushes left in quarantine. Guarantee §2 and
  store-design.md say so ("objects earlier refused pushes left in quarantine (1 GiB … per call)"),
  but the 1 GiB only bounds what is *inflated*, not what is read. One batch can hold
  400 × 32 MiB of incompressible "tree" bodies, ×2 as hex, plus the decoded Buffer: about 38 GB.
- **Failure.** A write-token holder pushes N packs of incompressible 32 MiB objects typed
  `tree`, each with a stale `expect`, so the ref move is refused and the objects stay in
  quarantine. Storing doesn't fsck them. Then they push one commit whose root tree names them
  all as subtrees. The walk's third level fetches all of them in one `found()` call and holds
  them before the first budget check. With about 20 such pushes (1.3 GB uploaded within gc's
  10-minute delay) that is about 2.6 GB of strings: OOM for the 2 GiB container, which takes
  every repo on the node with it. Pushes that keep overlapping also keep gc deferred
  indefinitely (`#busy`), so the 10 minutes is not a real cap.
- **Verified,** in-process, against the real `checkConnected` and `memorySql`:
  `/private/tmp/grove-review/walk3.mts`, with an inflate budget of 1 MiB.
  - 40 × 8 MiB of junk: the largest single query result held 640 MiB of hex before the walk refused.
  - 160 × 8 MiB of junk: 2,561 MiB.

  Not run end to end over HTTP. The named test ("a walk reads at most its budget…") checks the
  inflate count, not what is read.
- **Fix.** Charge before reading. Select `oid, type, size, quarantined` first, without `z`. Then
  read `z` in runs bounded by bytes (as `send.ts` does with `storedSizes` and `runs`), refusing
  once the budget is gone. Alternatively, refuse at store time any non-blob over a much smaller
  per-object limit: git trees and commits are rarely over a few MiB.

---

## Should-fix

### S1. A fetch's object selection holds a whole tree level in memory: "a read token's fetch holds little whatever the repository holds" is false
`packages/store/src/select.ts:64` (`walkTrees`), `:108` (`selectObjects`), `:41`

- **Problem.** Every walk in `select.ts` calls `getMany(d, frontier)`. That returns a Map of
  every object in the frontier, compressed bytes included, before any of them is parsed.
  `getMany` batches its queries 400 at a time, but it accumulates the results. So a fetch holds
  every tree at one depth at once (and every commit at one generation). Guarantee §2 says "So a
  read token's fetch holds little whatever the repository holds", and the table bounds only the
  pack ("read 8 MiB … at a time"). The selection before the pack isn't bounded at all.
- **Failure.** A repository whose widest tree level is large (a monorepo with many directories,
  or one built to be wide through several ordinary 64 MiB pushes) makes every clone, including
  one with a read token, hold that whole level at once. Several clones at once multiply it.
  The cost is proportional to the repository, not to the request.
- **Verified** by reading the code; not measured.
- **Fix.** Process each `getMany` batch as it arrives, as `gc.ts`'s `reachable` does inside
  `inBatches`, instead of collecting the whole frontier. Or narrow the sentence in §2 to the
  negotiation and the pack.

### S2. OpenOrange: in copy mode, a fork racing a delete of its source makes an empty "fork" instead of failing
`open-orange/packages/runtime-node/src/bindings/artifacts/binding.ts:117-131, 133`; grove
`packages/artifacts/src/flows.ts:117-141`

- **Problem.** `forkRepo` reads the source row, and only that is checked as ready. A delete of
  the source proceeds while the fork runs (`beginDelete` looks only at the source's own row). In
  OpenOrange, destroy means `wipe` (`Repository.clear`), so the source object still exists, empty.
  - In fork mode this fails safe: the child inherits `fence = MAX_SAFE_INTEGER` and `sealed`,
    and `configureFork` throws FencedError.
  - In copy mode (a fork past Rivet's depth), `exportPage("refs")` on the wiped source
    succeeds: `pin` doesn't check read-only. The copy lands no refs, `configureFork` seals the
    fresh target, and `finish` marks an empty repo ready as a fork of the deleted source.

  Guarantee 4's tested behaviour ("a fork whose source is gone leaves the name free") holds on
  Rivet, where the destroyed actor 404s, but not on this path.
- **Failure.** A caller gets `fork()` → success with no history, after the source was deleted.
- **Unverified.** I found this by reading; it needs a fork chain deeper than 16 plus a race.
- **Fix.** Make `exportPage` refuse on a repository whose fences are retired (cleared), or have
  `copyFrom` check `copiedFrom`/`sealed` on the source. Or check the source row again in `finish`.

### S3. `needsGc` can clear the push mark of a push that started during its await
`packages/store/src/repository.ts:197-201`

- **Problem.** `needsGc` reads `this.#pushing === 0` and then awaits `getMeta("pushStarted")`. A
  push can start inside that await: it counts itself, then writes the mark. `settlePushes(true)`
  then deletes the mark anyway. It needs an earlier mark still on disk (left by a push that was
  killed), with the host's start-up `needsGc` and a new push arriving together.
- **Failure.** If the new push is then killed after storing batches, the crash-step row "a
  push's object batch (killed) … the `pushStarted` mark" doesn't hold: no mark, and possibly no
  `gcNeeded`. Its quarantine waits for some unrelated write to set `gcNeeded`. The result is a
  disk leak, not corruption.
- **Verified** by reading the interleaving; not reproduced.
- **Fix.** Check `this.#pushing === 0` again after the await, or do the read and the settle in
  one transaction that checks the count.

---

## Nits

1. **The walk's refusal names the constant, not the budget.** `connected.ts:166` says "over
   1024 MiB …" whatever is left of the shared budget. With a 1 MiB budget, or with 1 GiB shared
   by many moves, the message is wrong; the bounds test asserts that wrong text. Name the budget
   left, or say "the call's budget".
2. **Negotiation and want checks walk the whole history for one unreachable id.**
   `select.ts:179-200` (`reached`) stops early only if every target is found. One `have` or
   `want` of a commit that is published but no longer reachable (a deleted branch before gc)
   walks every commit of every ref, on every round. That is true to the letter of §2 ("stops
   once all are found"), but it costs O(history) per request. Cache the result for the
   generation, or bound the walk.
3. **`writeDir` recurses.** `trees.ts:71` recurses once per opened directory. It is bounded by
   `MAX_PATH_DEPTH` (2,048), so it is safe. But §2 says "No walk recurses on what it reads";
   that is true because this recursion is on the input, which is worth saying in the sentence.
4. **`moveRefs` looks up `current` in an array.** `refs.ts` does
   `r.checked.includes(current)` per move, which is O(checked). Use the Set the walk already has.
5. **`readVarint` has no byte limit.** Beyond B1, it is the root cause, and `applyDelta` only
   escapes because `Buffer.alloc(NaN)` throws. One fix in `readVarint` covers both.
6. **OpenOrange: module-level mutable origin.** `runner.ts` keeps `artifactsOrigin` as
   module-level mutable state. It works, but it is the only global the binding adds. It could be
   passed to `createBindings` once the address is known.
7. **Comment density.** Nearly every function carries a multi-sentence prose comment, and some
   restate the code: `release`, `quarantine`, `saveCursor` and `copyUnderWay`. The *why*
   comments are good: fences, the `hex(z)` workaround, deletions first, and `through`. A newcomer
   reads `push → receive → moveRefs → checkConnected` easily. `gc.ts` and `copy.ts`'s `land` are
   the clearest parts of the store. `lifecycle.ts`'s `seal` loop (`for (let more = true; more;)`,
   with the transaction returning the loop condition) is the hardest to follow; a plain
   `while (await dropBatch())` would read better.

---

## What I tried that held

- **Ref moves.** Compare-and-set is inside the transaction. Every ref writer goes through
  `moveRefs`: push, `commit`, `updateRefs`, the copy's `land` and `seal`.
- **Reads.** By-id reads, `have`s and thin-pack bases go through `getPublished` or exclude the
  quarantine.
- **gc.** The generation is checked in every gc transaction. Every new pin bumps it. The fetch
  pin's check and insert happen in one transaction.
- **Fences.** `checkFence` refuses NaN, stale fences and equal fences once sealed. `clear`
  retires them, and a wiped source's fork in fork mode fails as it should.
- **Lease takeover and incarnations.** The op stays, the lease is new, and an old runner's
  `#step` finds nothing. Tokens are bound to `repo_id`.
- **Pack parsing.** Entry sizes go through `isSafeInteger`; ofs-delta offsets below 12 are
  refused; junk after the last entry is refused; pkt-line lengths must be four hex digits.
- **The front door.** It forwards only git's three paths, drops the client's `rvt-*` parameters,
  and never forwards a client-sent `x-grove-authorization`.
- **OpenOrange route.** It checks the token and write scope before reading the body, holds at
  most `limit + 1` bytes, and strips its own header from the answer. Its RPC matches routes with
  `Object.hasOwn`.
- **API fidelity against the pinned `Artifacts` / `ArtifactsRepo` declarations.** Fields, the
  `defaultBranchOnly` default of true, ttl bounds, and `revokeToken` by id or plaintext all match.
- **Guarantees.md's test references.** Every test named there exists.

## OpenOrange against AGENTS.md

- Commit titles are conventional.
- Unit tests sit next to the code, and the e2e test is in `tests/artifacts/`.
- `support.json` marks the binding partial.
- The module page follows the page format: `BindingStatus`, a Quickstart in Steps, How it works,
  then one `AiContext` holding Compatibility, Limits, … and Conformance.
- No workerd or Miniflare code is mirrored, so no permalinks are needed. The route cites
  Cloudflare's git-protocol doc.

## Score: 6.5 / 10

What keeps it from 10 is that guarantees.md's §2 table, its strongest claim, has two holes, and
a write-token holder can reach both: a NaN in one varint turns off the 1 GiB inflate bound
(B1), and the walk's budget limits what it inflates but not what it reads (B2). Neither is
exotic. Both come from bounds that are checked after the work they are meant to bound, and the
same pattern shows up again in S1. The lifecycle (leases, fences, incarnations, tombstones) is
careful and well tested, and I couldn't break it on Rivet; the one gap I found (S2) is a narrow
OpenOrange race. Code quality is high: small modules, honest names, little cleverness. But the
prose is dense enough that the comments become a second copy of the code, and the machinery
needed to be crash-safe (fences, leases, op ids, sealGc, generation) is a lot for a newcomer to
take in at once. If B1 and B2 were fixed, each with a test that would have caught it, this would
be an 8.5.
