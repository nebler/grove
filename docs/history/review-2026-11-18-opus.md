# Review of grove (32f0cde) and OpenOrange feat/artifacts-binding (f8d1398..e6881f7), 2026-11-18

Reviewer: Claude Opus 5.5, independent, against the fixed rubric (A correct inside design.md's
threat model, B readable, C fast enough and measured honestly, D tested where it matters).
I read design.md, README.md, docs/perf.md, scripts/e2e.sh, e2e-result.txt and every source file
of the three grove packages, and the OpenOrange diff with its AGENTS.md. I did not open
docs/history/ or docs/artifacts-completion-plan.md before writing the findings below.

What I ran on the Mac:
- `pnpm check` in grove: typecheck, lint and 149 unit tests, all pass (36 s).
- `pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts` in OpenOrange: 6 of 6 pass.
- Two scripts under `/private/tmp/grove-review/` that import grove's `Repository`, its in-memory
  SQLite (`test/sqlite.ts`) and its pack helpers (`test/packs.ts`). They're quoted below.

Counts: **2 blockers, 3 should-fix, 5 nits.**

## Blockers

### 1. A push's graph check walks its in-memory objects again for every ref command, without charging the meter

- **Where:** `packages/store/src/connected.ts:185-213` (the in-memory walk), called once per move from
  `packages/store/src/refs.ts:84` and `:99-117`.
- **Problem:** for each ref move, `checkConnected` walks the push's own objects in memory:
  `fsckObject`, `namesIn` and `specialFiles` over every commit, tree and tag body it reaches. That
  part charges nothing to the meter. Only the objects read back from SQL are charged. A move that
  passes marks what it checked (`pushed.markChecked`), so later moves stop there. A move that is
  refused marks nothing. So every refused move walks the whole in-memory graph again. The number
  of moves is bounded only by `maxRefBytes` (1 MiB, so about 10,500 commands of `old new
  refs/heads/bNNNNN`). The in-memory bodies are bounded by 64 MiB (`PUSHED_BODY_BYTES`), each up to
  32 MiB. Invariant 5 ("work done for untrusted input is bounded, and the bound is enforced in one
  place") is false for this path.
- **Failure scenario (verified):** `/private/tmp/grove-review/walk.mts` pushes one commit whose
  parent doesn't exist, its tree of 300,000 entries (10.3 MiB) and one blob. The pack is 743 KiB.
  With 1 ref command the push takes 1.28 s. With 20 commands to the same commit it takes 24.8 s,
  1.24 s per command, all refused with `missing commit 1111…`. Extrapolated to 1 MiB of commands,
  about 10,500 of them, that is about 3.6 hours of CPU from a 2 MiB request made with one write
  token. A 32 MiB tree triples it. The walk is synchronous between SQL awaits, so the Node process
  is pinned. In grove-rivet that process holds every actor, and in OpenOrange it holds the user's
  Worker too. The request also holds its share of the lock the whole time, so every gc of the repo
  answers "deferred". RivetKit's 10-minute action timeout doesn't stop the work, and the attacker
  can send the request again. (git's own receive-pack also re-checks refs one by one after a
  failed combined check, but in C, and git doesn't claim invariant 5.)
- **Fix:** in `visit`, charge each visited body to the request's meter (`bytes`, as the SQL path's
  bodies are). Then all walks of one push share the push's 1 GiB, like everything else. This
  adds one line and no state. A stronger fix: run one walk over all of a push's targets, and fall
  back to one walk per ref only when that combined walk fails.

### 2. Fetch negotiation is quadratic: `oldestSent` scans every commit to be sent on each round of the client's walk

- **Where:** `packages/store/src/select.ts:223-229` (`oldestSent`), called each round at `:238`.
- **Problem:** once the wants' walk has ended, each round of the client's walk (one level of the
  history under its `have`s) calls `oldestSent()`. That function iterates all of `met`, every
  commit to be sent. Rounds continue "while its commits are newer than the oldest commit about to
  be sent", and commit times are pushed bytes. So a fetch costs O(depth of the had-walk × commits
  sent) CPU. The meter charges each commit read (about 250 bytes) but not the loop. Because the
  set of not-yet-had commits only shrinks, the minimum only rises. A value computed once when the
  wants' walk ends stays a correct, conservative bound.
- **Failure scenario (verified):** `/private/tmp/grove-review/negot.mts` makes two unrelated linear
  branches with `git fast-import`. Branch `a` has NA commits dated 4e9 s, and branch `b` has NB
  commits dated near 0. A fetch then says `have a`, `want b`:

  | NA | NB | ms |
  |---|---|---|
  | 10,000 | 10,000 | 469 |
  | 30,000 | 10,000 | 27,994 |
  | 50,000 | 10,000 | 56,819 |
  | 50,000 | 20,000 | 109,724 |

  The time grows with (NA − NB) × NB. An attacker with a write token pushes the two histories (in
  pushes of 50,000 objects). A read token then pays for one fetch. With 200k and 100k commits it
  is about 1e10 steps, hours of a pinned event loop, while holding a lock share. Honest histories
  can get there too: a clone holding a long, recent `main` that fetches an old orphan branch (a
  `gh-pages`) walks `main` down to the orphan's oldest date, rescanning the orphan each level.
- **Fix:** compute `oldest` once, when `wantRound` first comes up empty, and keep it. That removes
  the per-round call.

## Should-fix

### 3. design.md's crash table is wrong for OpenOrange's makes

- **Where:** `docs/design.md`, crash table, row "a make (create, fork, clone)": "…or the lease
  lapsing (OpenOrange), makes it a tombstone; the repository is destroyed".
- **Problem:** a lapsed lease makes nothing a tombstone. Only a later `begin` for the same name
  does that (`packages/artifacts/src/namespace.ts:65-67`). OpenOrange has no `abandonMakes`, and
  `finishDeletes` only handles `doomed`. `flows.ts:144-146` says this correctly, and so does
  OpenOrange's own page (`docs/modules/artifacts.mdx:185-187`). A make whose Worker died keeps
  its half-filled repo object until someone asks for that name again, maybe forever. The row is
  invisible to `get` and `list`, but its storage stays.
- **Fix:** reword the row: "a request for the name after the lease lapsed (OpenOrange) makes it a
  tombstone". Optionally list the storage it keeps until then under known limits.
- **Verified** by reading `namespace.ts`, `flows.ts` and OpenOrange's `objects.ts` and `binding.ts`.

### 4. Invariant 5's text and the limits table claim a bound the push check and the negotiation don't have

- **Where:** `docs/design.md`, invariant 5 and the limits table (items "tree entries", 262,144 for a push).
- **Problem:** the doc says each request's work is bounded by its `Meter`, and that tree entries
  count as items. A push's check never charges tree entries: the 300,000-entry tree above passes a
  push whose item allowance is 262,144. Its walk isn't charged in bytes either (blocker 1). Items
  are charged only by the file API's tree reads (`files.ts:45`) and `diffTrees`. As written, the
  table tells a reader that a push of a 300k-entry tree, or the CPU of its check, is bounded by
  the meter. Neither is.
- **Fix:** after fixing blocker 1, say which counters a push's check charges (bytes). Also say that
  tree entries are items for the file API only, or charge them in `visit` too.
- **Verified** with `walk.mts` (the 300,000-entry tree lands, and the move is refused only for the
  missing parent).

### 5. The perf suite and the unit tests never exercise the two worst cases above

- **Where:** `scripts/perf.sh`, `docs/perf.md`, `packages/store/test/bounds.test.ts` and `limits.test.ts`.
- **Problem (rubric C/D):** perf.md measures typical operations honestly. But the "hostile input:
  bounded" e2e section and `limits.test.ts` check bytes and items, never CPU per byte of input. So
  both a linear-but-huge factor (blocker 1) and a quadratic (blocker 2) passed every check. Each is
  one short test in the style of the existing "8,000 ref-deltas … resolved in linear time" e2e
  check: time grows linearly with input.
- **Fix:** with the two fixes, add (a) a push of many refused commands on one large tree, asserting
  either LimitError or time roughly independent of the command count, and (b) a fetch across two
  unrelated histories with lying dates, asserting time linear in NA + NB.

## Nits

6. **The e2e check cited for invariant 4 can't fail if gc ignored the lock.** `scripts/e2e.sh:258-266`
   ("a gc among 40 clones … every clone made around the gc is whole"): the clones fetch `main`, and
   gc deletes only `gone`'s three objects, which no clone needs. A gc that took no lock would pass
   too. The unit test "a fetch planned before its branch is deleted still sends its whole pack"
   (`reads.test.ts:50`) is the real evidence. Fix: let the clones fetch `gone` while a racing
   `push :gone` and gc run, or drop the e2e citation from invariant 4. *Verified by reading.*
7. **`e2e-result.txt` doesn't say which commit or machine it ran on**, though the README calls it
   "the last run". Fix: have `e2e.sh` print `git rev-parse HEAD` and the date first. *Verified.*
8. **perf.md reports medians only, with load up to 3.9 on 4 vCPU.** The spread isn't shown, and the
   "what cost most" profile is from `c718465`, not the measured commit. Both are labelled, so this
   is a nit. Fix: add min and max beside each median (runs.tsv has them).
9. **`repository.ts:1-4` says "every public method takes the lock, and none calls another"**, while
   `gitHttp` calls several in a row for one request (`have` then `send`; `refs` then one `peel`
   per tag), each with its own share, so a gc can run between them. That is harmless as built: the
   common commits a gc could remove don't change what is sent. But a reader following invariant 4
   has to work that out. Fix: one sentence in git-http.ts's header saying a gc between those steps
   is safe, and why.
10. **OpenOrange's test "collects what a refused push stored, on an alarm that survives a restart"**
    (`tests/artifacts/artifacts.test.ts:321`) passes even if alarms didn't persist: on restart,
    `#start` calls `#gcIfNeeded(gcSoonMs)` and schedules a fresh gc from quarantine. Fix: rename it
    ("…, again after a restart"), or assert the alarm time read back before the restart.

## Things I checked and found true

- Invariant 1: every ref move goes through `moveRefs`, and every new object is quarantined in its
  own transaction (`Tx.putObjects`). Fetches, `have`, thin-pack bases (`publishedObject`) and reads
  by id see only published objects. A refused commit's objects stay quarantined and are re-checked
  when named again.
- Invariant 2: CAS read in the moving transaction, deletions first, each move on its own.
- Invariant 3 and the crash table, apart from finding 3: a push between batches, gc steps (dead
  back into quarantine before any delete), seal, delete and tombstones all hold.
- Invariant 4: FIFO lock, `heldUntilRead` releases on end, error, return or 30 s idle, gc waits
  15 s then defers, and seal and clear take the lock alone.
- Pack reading: header sizes and safe integers, bounded inflate, base memory capped at 256 MiB,
  linear resolution, junk after the last entry refused, the trailer checked. Pkt-lines are strict
  hex and charged.
- The front door forwards only git's three paths. `/bundle` and `/clone` stay behind the gateway.
  OpenOrange's route builds `x-artifacts-access` itself and copies four headers, so a client can't
  forge access.
- The limits table's numbers match the code (apart from finding 4).

## Scores (out of 10)

| | score |
|---|---|
| grove A: correct inside the threat model | 5 |
| grove B: readable | 8 |
| grove C: fast enough, measured honestly | 8 |
| grove D: tested where it matters | 7 |
| **grove overall** | **5** |
| **OpenOrange pull request** | **6** |

What would raise each to 9:

- **A (5):** charge the in-memory check to the meter (blocker 1), compute `oldestSent` once
  (blocker 2), and fix the two design.md sentences (findings 3 and 4). Each fix is a few lines.
  Nothing else I found threatens the invariants.
- **B (8):** the paths are short and each file's header names its steps. Push touches git-http,
  repository, receive, pack-read, db, refs and connected; gc is one file. What costs a reader time
  is `Db`, 444 lines of near-identical lookups (`lookUp`, `lookUpOfType`, `lookUpForCheck`,
  `lookUpCommitsAndTags`, `published`, `publishedCommits`…), and terse one-letter locals (`d`, `s`,
  `o`, `p`, `w`) across long functions (`walkGraph`, `walkCommits`). Merging the lookups into
  two or three, and a sentence on the multi-share git request (nit 9), would make it a 9.
- **C (8):** the comparisons are same-machine, the baseline is fair (fsck on, gc'd and un-gc'd
  git both shown), and the gaps are explained. To reach 9: show the spread, re-profile at the
  measured commit, and add one adversarial CPU measurement each for push and fetch (finding 5).
- **D (7):** e2e with real git is broad and mostly sharp. To reach 9: tests that would have caught
  both blockers (finding 5), and an invariant-4 e2e check that can fail (nit 6).
- **grove overall (5):** capped by the two blockers. With them fixed and tested, and design.md
  corrected, I'd score it 8 to 9.
- **OpenOrange (6):** the diff is a thin, careful host. It bounds bodies before RivetKit buffers
  them, the transaction adapter is tested, every failure becomes an ArtifactsError, handles are
  pinned to their incarnation, it follows AGENTS.md (conventional commits, `support.json`
  partial, a module page in the required format, unit tests beside the code, e2e under
  `tests/artifacts/`), and its own tests pass. But it exposes grove's git route on the runtime's
  origin, in the same process as the user's Worker, so both blockers become a way for any token
  holder to stall the user's Worker. To reach 9: pick up grove with the two fixes, and fix nit 10.
  Nothing else in the diff would stop me approving it.

## After the findings: docs/history/simplify-plan.md's non-goals

(Skimmed only after the findings above were written, as the brief allows.)

The plan's non-goals: resuming a half-made repo (none is resumed: a retry gets a new id), gc
running while requests run (gc takes the lock alone), forks past the depth of repos over the
clone cap (refused with INVALID_INPUT, nothing left), mutation testing (`scripts/mutations.ts`
isn't in the tree), and limits on a trusted host's own jobs (gc and seal run unmetered). All five
match what I saw in the code. None of them covers either blocker: both are a request's work
(a push's check, a fetch's negotiation), not a host's job.
