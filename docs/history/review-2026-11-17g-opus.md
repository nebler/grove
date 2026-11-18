# Review 2026-11-17g (Opus): grove at 14911ab, OpenOrange feat/artifacts-binding f8d1398..488619e

Independent review. I wrote my findings before reading any earlier review or the completion plan.

**What I ran on the Mac:**
- `pnpm check` in grove: typecheck, lint and 142/142 tests pass.
- `npx tsx scripts/mutations.ts`: all 34 checks' tests fail when their check is removed ("every check's test fails without it"). The tree was clean afterwards.
- OpenOrange's binding tests (`pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts`): 5/5 pass.
- `pnpm --filter ./packages/runtime-node typecheck`: clean.
- The grove copy in OpenOrange's `node_modules` matches grove's HEAD source (`diff -rq`).
- Three probe scripts in my scratchpad (described below).

## Counts

| | grove | OpenOrange (the PR) |
|---|---|---|
| blocker | 0 | 0 |
| should-fix | 3 | 0 (S2 below can be reached through its git route) |
| nit | 6 | 1 |

Score: **grove 8.5/10, OpenOrange PR 9/10.**

## Should-fix

### S1. The file API makes commits and trees over the per-file limit, and the store's own copy then refuses them: such a repo can never be copied
- **Where:**
  - `packages/store/src/commit.ts:54`: the message is only charged to `body`, which allows 64 MiB.
  - `commit.ts:119`: the commit object is stored with no size check.
  - `packages/store/src/trees.ts:78`: a tree is written with no size or entry-count check.
  - The refusal: `packages/store/src/copy-pages.ts:87`.
- **Problem:** `checkCommit` bounds each file (a blob) to `maxFileBytes`, but nothing bounds the objects the commit makes.
  - A message of 40 MiB fits the call's 64 MiB `body` and makes a 40 MiB commit object.
  - A directory's tree grows across commits with no bound: each commit is charged only its own paths.
  - `decodeRows` refuses any row over `maxFileBytes` with a plain `Error`, not a `CopyGap`.
- **Failure scenario:**
  - A repo that ever held such an object can't be copied. Every fork of it past Rivet's depth of 16 fails, and so does every retry: each new session exports the same oversized row.
  - The same repo can't be pushed into another grove either: `indexPack` refuses the entry as over the per-file limit.
- **Verified:** the probe `oversize.mts` uses the real `LIMITS` numbers.
  - A commit with a 40 MiB message lands, then the copy fails: `copy: a row of 41943187 bytes, over the limit of 33554432`.
  - With `maxFileBytes` at 1 MiB, a 40,000-path commit makes a 1.5 MB tree, and its copy fails the same way.
- **Reachability:**
  - On Rivet, the file API is the `commit` action. RivetKit's default message limit (64 KiB) may stop a 40 MiB message, but the growing tree only needs many small commits. I didn't run this over Rivet.
  - OpenOrange exposes no file API, so it can't make these objects.
- **Fix:** in `writeCommit`, refuse with `LimitError` any encoded tree or commit over `maxFileBytes`. Cloudflare's 100,000 entries per folder is a cheap second check in `writeDir`. Also make the guarantee say that every object the store makes fits the per-file limit. The README lists "100,000 entries per folder" as not built, but not that a repo then can't be copied.

### S2. A fetch that wants an id no ref reaches walks the repo's whole history inside a write-blocking transaction
- **Where:** `packages/store/src/send.ts:175-176` calls `pin` (`packages/store/src/pins.ts:38`), which runs `unreachable(tx, …)` and the reach walk of `negotiation.ts` inside `d.transaction`.
- **Problem:** to check a want, the store walks every commit and tag below the refs, up to `REACH_BYTES` (256 MiB, about a million commits). That is bounded, but it all happens inside the transaction that makes the pin. By the store's own `Sql` contract, every other statement on the repo waits for that transaction: pushes, commits, `updateRefs`, gc, and other fetches.
- **Failure scenario:**
  - A read-token holder sends `want 0123…` (any made-up id). The repo's writes stall for one full history walk per request.
  - Requests sent at the same time queue one behind another, so N of them stall a writer about N times as long.
  - Honest clients want tips, which are found at once, so they never hit this.
- **Verified:** the probe `want.mts` makes 20,000 commits, then sends a fetch for a made-up want and a writer's commit right after it.
  - The fetch answered `not our ref` after 626 ms.
  - The commit waited 627 ms.
  - The cost grows linearly with history.
- **Fix:** do the reach walk outside the transaction. Inside it, check only that `refsVersion` hasn't changed and pin, retrying once if it has. Or first refuse, with one indexed lookup, any want that isn't a stored object out of quarantine. That second fix alone handles made-up ids, though a real old commit still costs a walk.

### S3. A diff charges `entries` after it has read a tree and built a Map of all its entries
- **Where:** `packages/store/src/trees.ts:106` builds the Map, and `trees.ts:110` charges `entries`.
- **Problem:** §2's rule says every parser charges the budget "before doing the work, so the work past a counter's allowance is never done". For `entries`, the whole tree is parsed into `RawEntry` objects and a `Map` first, and only then is its size charged. `inflate` bounds the bytes, but not the objects built from them.
- **Failure scenario:** a directory of 300,001 entries (allowed: per-folder limits aren't built) is parsed in full, as 300,001 entry objects, before the diff is refused at 250,000.
- **Verified:** the probe `diff.mts` grows one directory to 300,001 entries in six commits, then diffs it. It is refused (`over 250000 tree entries`) only after `readTree` returned all the entries, as the code order shows.
- **Fix:** charge `entries` from the raw tree before building the Map: charge per entry while `parseRawTree` iterates, or count its NULs first. The mutation script's "entries: diff" row would still hold.

## Nits

- **N1** `packages/store/src/budget.ts:15`: the doc of `objects` says it also counts "the objects outside it its thin deltas name". It doesn't: the thin-base lookup (`readCharged`) charges only `read` and `inflate`. guarantees.md's table is right. Fix the comment. *Verified by reading.*
- **N2** `packages/store/src/repository.ts:172-190`: `peel`, `have`, `send` and `receive` default their budget (`= fetchBudget()` and so on). That contradicts "a required parameter, so no path runs without one". A host that calls `have` then `send` for one request gets two fetch allowances. Make the parameter required on the public methods, or document that a host passes one budget per request. *Verified by reading.*
- **N3** `packages/store/src/files.ts:49` and `:51`: `resolve` does more work than it needs.
  - By id, it inflates the whole object (up to 32 MiB for a blob id) just to learn its type.
  - By name, it loads every ref, then peels the tip with a full read.
  - Every caller (`commitAt`, `entryAt`, `readCommit`) then reads the same commit again, so each file-API read at a branch inflates the tip twice and loads all refs.
  - Fix: `SELECT type` for the id check, `getRef` lookups for names. *Verified by reading.*
- **N4** `packages/store/src/repository.ts:197`: only the first concurrent push writes the `pushStarted` mark. Suppose that write fails (row 1 of the crash table) while a second push has already counted itself (`#pushing === 2`, so it skips the write). The second push then runs with no durable mark. A crash during its object batches leaves quarantined objects with neither `pushStarted` nor `gcNeeded`, so no gc is scheduled until some later write sets a mark. This is narrow (a storage write error, a concurrent push, then a crash), but row 2 of the crash table ("the `pushStarted` mark") is then false. Fix: every push writes the mark, which is idempotent. *Unverified: reasoned from the code.*
- **N5** `packages/store/src/files.ts:143`: `list` charges no `entries` and returns every entry of a directory. Given S1, that directory isn't capped at 32 MiB either. §2 doesn't promise a bound here, but it is the one tree read without a per-entry bound. *Verified by reading.*
- **N6** `scripts/mutations.ts:61`: the script edits the source in place and restores it in `finally`. A Ctrl-C during a long test run (Node's default SIGINT handler exits without running `finally`) leaves a check removed in the working tree, and nothing warns about it. Fix: run in a temporary copy or worktree, or restore the file on SIGINT. *Verified by reading.*

OpenOrange:
- **O1** (nit) `packages/runtime-node/src/bindings/artifacts/objects.ts:247`: `/import` takes `fence` from the query string as `Number(...)`, while the other routes take theirs from the JSON body. It is checked downstream (`checkFence` refuses NaN), so this is only an inconsistency. *Verified by reading.*

## Falsifying guarantees.md

**§2, budgets.** I traced every parser and read reachable from a git request or a host call:
- pkt-lines; a push's commands; the pack header, its entry headers, inflation, delta results, held bases and thin bases;
- the connectivity walk and special files;
- negotiation (haves and wants); fetch planning, include-tag and the pack stream; ls-refs peel;
- every file-API read and history call; a commit's input; a copy page and its rows.

Each one charges before it reads or inflates: by sizes in the same query (`sizesOf`, `readCharged`) or before the run is fetched (`readObjects`, `getDeltas`). The only work done before its charge is S3, the diff's entries. The work that isn't charged is bounded elsewhere or is owner-controlled:
- reads of all refs (`getRefs` in `resolve`, `followTags` and the advertisement);
- lookups of stored sizes and delta bases for objects already selected (and charged);
- the 256 haves' id lookup.

Nothing I found lets an untrusted caller cause unbounded work. The closest is S2, which is bounded but held inside a transaction. All 34 mutations are confirmed.

**§5, crash steps.** Each row matches its code path. The exception is N4: row 2's mark is missing in one narrow interleaving.
- I checked the ordering of push mark and settle against `needsGc`, and the release and ref batches of `land` (rerun with `through`).
- `seal`'s `sealGc` mark is written in the same transaction as the refs it drops.
- gc puts objects back into quarantine before any delete, and each step checks the generation and `busy`.
- A gc stopped half-way leaves dead objects in quarantine. Those can't be thin-pack bases or by-id reads until a later gc deletes them. They are dead, so this is fine.

**§1, §3, §7, §8.** I found no counterexample.
- `walkGraph`'s type checks cover names at the same level and across levels.
- A branch can't name a tag object.
- A special-file verdict is written in the moving transaction, and that transaction commits even when the move is refused.
- `clear` retires fences, and each write re-reads read-only in its own transaction.

**Lifecycle concurrency.** I found no counterexample.
- The lease and fence logic holds across the awaits I traced: a renewal racing `finish`, a delete during `make`, a takeover after the lease lapses, and a stale runner's seal racing a retry's (its gc's `busy` re-checks the fence).
- Rivet's `releaseLeases` on wake depends on RivetKit not sleeping the actor with an action in flight. I believe that holds, but didn't verify it.

## Code quality, as a Rivet engineer judging it for their own repo

**Budget** is simple: about 40 lines of class plus four factories, each with a short doc line per counter, which is the right size. Merging "diff entries" and "log commits" into one counter is a small conceptual stretch, but acceptable.

**Push and fetch** are readable for a newcomer, one concern per file:
- push: `gitHttp` → `receivePack` → `Repository.receive` → `storePack` and `ingestPack` (index, then resolve) → `moveRefs` → `checkConnected`;
- fetch: `uploadPack` → `commonCommits` → `send` (pin, select, follow tags, plan, stream).

**fork, copy and gc** are harder:
- The copy state machine is encoded in cursor strings (`refs:<s>:<v>:<after>`, `objects:…`, `deltas:…`), `meta` keys (`copy:*`) and `captured` rows. It is correct, but a newcomer has to rebuild it from three files.
- A small typed cursor (a parse and format pair) would help.

**Comments** are dense but almost always say why, which is good. Their style (long, subordinate-clause-heavy sentences) is sometimes harder to read than the code, as in `sizesOf`'s doc and `land`'s.

**Over-engineering:** little. Small examples:
- `Waiting<K>`/`HeldBases<K>` as classes could be maps.
- `Level` is a one-method class.

**Long lines:** many are over 150 characters (several SQL strings and `[a, b] = [x, y]` tuple assignments). These read worse than the rest.

**Naming** is good (`Budget.charge`, `checkConnected`, `release`, `seal`). `special`, `named` and `through` are a little cryptic without their doc comments.

**OpenOrange's PR** follows its AGENTS.md:
- conventional commit titles;
- unit tests next to the code that start no process;
- an e2e area at `tests/artifacts/`;
- the module page in the required order, with everything detailed inside `<AiContext>`;
- the binding marked partial.

The `sqlOf` adapter's queue keeps grove's `Sql` contract (statements wait for an open transaction in registration order), and it has a test of its own. The route bounds the body before RivetKit buffers it, refuses before reading, and rebuilds headers from an allowlist, so a client can't forge `x-artifacts-access`.

## What keeps it from 10

**grove (8.5)** has a strong core:
- bounds proven by mutations;
- `git fsck --strict` as an oracle;
- crash tests at every transaction;
- a disciplined lifecycle.

Three things keep it below 10:
- The store doesn't apply its own per-file limit to the objects it writes. As a result, a repo can reach a state its own copy path permanently refuses (S1).
- One bounded but large walk runs inside a transaction any read token can trigger (S2).
- The "charged before the work" rule has one exception the mutation script can't see, because the charge exists and only its order is wrong (S3).

Below those: double reads in `resolve`, the copy state machine spread across strings, and prose comments that sometimes outweigh the code.

**OpenOrange (9)** is a clean, well-tested adapter. What it lacks is its own review surface: its correctness rests almost entirely on grove, including S2, which its git route exposes. One nit remains.
