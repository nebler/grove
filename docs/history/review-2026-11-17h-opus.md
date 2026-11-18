# Review 2026-11-17h (Opus): grove at 93c5f38, OpenOrange feat/artifacts-binding (f8d1398..e22f1b7)

Independent review. I read docs/guarantees.md, store-design.md, README.md and all of
`packages/store/src`, `packages/artifacts/src` and `packages/rivet/src`, then the OpenOrange diff.
I did not read the other reviews or the completion plan before writing this. Every finding marked
*verified* has a script in `/private/tmp/grove-review/` that runs against grove's own test helpers
(`npx tsx --test /private/tmp/grove-review/<file>` from the grove checkout).

What I ran on the Mac:
- `pnpm check`: 146 of 147 passed. `requests.test.ts` died with a V8 out-of-memory error. Another
  reviewer's mutation script was editing grove's sources at the same time. Run alone with a clean
  tree, the file passes 8/8 in 1.7 s, so this is not a finding.
- `npx tsx scripts/mutations.ts`: 46/46 checks; each test fails without its check, as §2 says.
- OpenOrange `pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts`: 7/7.
  The grove copy in its `node_modules` is byte-identical to grove's `src`.

## grove

### Summary

| # | Severity | Where | One line |
|---|---|---|---|
| G1 | blocker | `pins.ts:63-77`, `send.ts:171-199` | Each fetch leaves its pin's roots in `pinned`. Only gc deletes them, and gc runs only when `gcNeeded` is set, so storage grows with every fetch |
| G2 | should-fix | `gc.ts:169-191` with `connected.ts:138-155` | gc that races partway through its quarantine batches leaves reachable objects in quarantine. By-id reads return null and thin-pack bases are refused until a later gc |
| G3 | should-fix | `pins.ts:18,30`, `gc.ts:183` | Every fetch's pin advances the generation, so a repo fetched more often than one gc takes never finishes a gc |
| G4 | should-fix | `copy.ts:147-192` | A copy's last step never removes refs that an earlier try landed. A retry in a new session lands refs from two moments, or never lands |
| G5 | should-fix | `gc.ts:112`, `pins.ts:76` | §2's "gc… pages its tables 2,000 rows a query" is false for `refs` and `pinned` |
| G6 | nit | `git-http.ts:79-80` | A protocol-v2 `info/refs` reads every ref (up to 1,048,576), then drops them |
| G7 | nit | `format/pktline.ts:5-9`, `upload-pack.ts:189` | `pkt()` writes a five-digit length for a payload over 65,516 bytes. An `ERR` line can echo a long want |
| G8 | nit | several | Readability: one name for two things, a cryptic name, a three-mode query builder, very dense comments |

### G1 (blocker): every fetch leaks its pin rows; nothing deletes them unless the repo needs gc

**Where:** `pins.ts:24-31` (`pinRoots` inserts a row per root), `pins.ts:63-66` (`unpin` deletes
only the `exports` row), `pins.ts:68-77` (the only `DELETE FROM pinned` is in `pinnedRoots`, which
only gc's `mark` calls), `send.ts:175-197` (every fetch pins its wants, and with include-tag its
tags too).

**Problem:** `unpin` ends a pin by deleting its `exports` row and leaves its `pinned` rows. The
comment calls them "the roots of ended ones", which go "with the next `pinnedRoots`". But
`pinnedRoots` runs only inside `collectGarbage`. Hosts schedule gc only when `needsGc()` is true:
Rivet in `repo.ts:77-79`, OpenOrange in `objects.ts:217-219`. That needs a refused push, a deleted
branch, or a fork's dropped branches. A repo that is only read never sets `gcNeeded`, so its
`pinned` table grows with every clone and fetch, forever. Expired `exports` rows from abandoned
streams accumulate the same way.

**Failure:** a holder of a read token sends v2 fetches that want every commit of the history. Each
want must be a commit a ref reaches, so each request writes up to min(commits, about 160,000 within
the 8 MiB negotiation body) rows, each with a primary-key index entry. The rows are written before
planning, so they stay even when the request is refused by its budget or the stream is dropped.
Nothing reclaims them. The repo's SQLite grows linearly with requests, and Rivet's per-actor storage
eventually fills, after which pushes fail. Legitimate CI clones leak one row or more per clone. The
in-memory `Set` that gc's `pinnedRoots` builds grows with it, and so does the one `SELECT DISTINCT`
that reads them (G5).

**Verified:** `pin-leak.test.ts`: 300 commits, then 20 fetches that each want every commit and read
their pack whole. Result: `pinned rows: 6000, live pins: 0, needsGc: false`.

**Fix:** `unpin` deletes the pin's own rows in the same transaction as its `exports` row, in
MOVE_ROWS batches: `DELETE FROM pinned WHERE id = ?`, with a rowid LIMIT loop if one pin can be
large. Have `startPin` also sweep expired pins and their rows a batch at a time, so a stream dropped
without `cancel` is reclaimed without gc. Add a test that N fetches on a repo with no garbage leave
`pinned` empty.

### G2 (should-fix): a gc that races mid-quarantine leaves reachable objects unreadable by id

**Where:** `gc.ts:169-191`. The dead objects are quarantined in MOVE_ROWS batches in oid order,
not in graph order, and any later transaction can end with GcRaced. `connected.ts:148-155`: the
ref-move walk stops at an object out of quarantine, which it takes to be whole together with
everything below it.

**Problem:** say gc has quarantined batch 1 of the dead set when a ref move re-reaches part of that
set, for example `updateRefs` restoring a branch deleted 10 minutes earlier, or a push of history
the client still had. If the walk meets an object from a later batch (still out of quarantine), it
stops there, and that object's children from batch 1 stay in quarantine. The move bumps the
generation, so gc gives up with "deferred". Nothing is deleted, which is correct. But objects the
new ref reaches now sit in quarantine. Every published-only read treats them as nonexistent until a
later gc releases them as `held`:
- `readBlob` and `readTree` by id
- `getPublished` for a thin pack's bases, so a client that fetched the branch gets its next thin
  push refused with a missing base
- `have` acknowledgements
- `unreachable` for a wanted tag target

Rivet retries gc after 60 s; under G3 that retry can keep failing.

**Verified:** `gc-restore.test.ts` (6 trials). A deleted branch's commit with 3,000 files; gc
paused after its first quarantine transaction; `updateRefs` restores the branch, which lands; gc
returns deferred. In 5 of 6 trials, 1,999 to 2,000 objects the branch reaches stayed in quarantine,
and `readBlob` of one returned `null`.

**Fix:** when gc gives up before its first delete step, have it release, in its own batches, the
dead objects that were out of quarantine when it marked. `mark` already pages `quarantine`, so it
can record which ones those were. They were whole when gc began and nothing has been deleted.
Leave alone the ones that were already in quarantine (a refused push's). Another option is to
quarantine the dead set top-down (commits and tags, then trees by depth, then blobs), so the walk
never stops above a quarantined child.

### G3 (should-fix): a steadily fetched repo never completes a gc

**Where:** `pins.ts:18` (`startPin`) and `pins.ts:30` (`pinRoots`) call `bumpGeneration`.
`gc.ts:183` gives up when the generation moved.

**Problem:** every fetch pins, and so moves the generation, and every gc transaction aborts when it
has moved. gc marking takes seconds (README: 3.2 s for express). A repo cloned or fetched more often
than that defers every gc and retries every 60 s indefinitely. Its garbage is never collected:
refused pushes' objects and deleted branches. Under G1 its pin rows are never collected either.
guarantees.md §8 and OpenOrange's docs ("Ten minutes later, an alarm collects every object no ref
reaches") don't mention this.

**Verified:** `gc-starve.test.ts`: a deleted branch, and one clone of `main` during each gc's
marking. Five gc runs gave five `deferred: a ref moved or a read began during gc`.

**Fix:** a pin made through `pinUnmoved` or `refsPage` pins only roots that the refs reached at an
unchanged `refsVersion`. If no ref moved since gc marked, those roots are already in `byRefs`. If a
ref moved, the move itself advanced the generation. So the pin's own `bumpGeneration` adds nothing
to safety. Dropping it, and keeping it only where a pin could name something the refs don't reach
(none today), removes the starvation. Before changing this, check the argument against
`gc gives up when a ref moves…` and the fetch/gc tests in `gc.test.ts`.

### G4 (should-fix): a retried copy lands refs from two moments, or never finishes

**Where:** `copy.ts:171-192`. `land` moves each captured ref that differs and never deletes a ref
missing from the current capture. A retry that starts a new export session goes through
`exportPage` → `refsPage(d, null)`. That happens when the session expired, or after a `CopyGap`
reset to `refs`. The new session's capture then lands on top of whatever the previous try's `land`
had already moved.

**Problem:** §6 says "what it captures is the refs at one moment", and §5 says each step "reads
what is left, so any can be repeated". Neither holds after a stop inside `land`'s ref batches, or
between them and the final transaction, once the retry runs in a new session. Refs the source
deleted in the meantime survive in the copy. If the source replaced `a` with `a/b`, the retry's
`moveRefs` refuses `a/b` ("conflicts with refs/heads/a"). That throws `CopyGap`, the copy starts
over, and it fails the same way on every retry: the fork can never finish.

**Verified:** `copy-stale.test.ts`: a copy whose final `copiedFrom` transaction fails once; then
the source deletes `a` and creates `a/b`, and the session expires. Retry:
`the copy is missing objects (refs/heads/a/b: conflicts with refs/heads/a); it starts over`. Copy
refs: `[a, main]`. Source refs: `[a/b, main]`.

**Fix:** in `land`, before the ref batches, delete refs the current session didn't capture, in
MOVE_ROWS batches, fenced. Nothing reads a repository being made, and its refs only ever come from
captures. Add a step to `batches.test.ts` that changes the source's refs between the failed try
and the retry.

### G5 (should-fix, a §2 sentence that is false; low impact)

**Where:** guarantees.md §2 says "gc's marking reads 8 MiB of stored objects a query, never a blob,
and pages its tables 2,000 rows a query". The README says the same. Two queries in the code don't
page:
- `gc.ts:112`: `SELECT oid FROM refs` reads every ref in one query.
- `pins.ts:76`: `SELECT DISTINCT oid FROM pinned …` reads every pinned root in one query. A copy
  pins every ref, and G1 makes this table unbounded.

The "gc pages" mutation covers only `pages()`.

**Failure:** at 1,048,576 refs, one result set of 1M rows crosses RivetKit's native boundary at
once. That is tens to hundreds of MB, where the rest of gc holds itself to 2,000 rows.

**Verified** by reading.

**Fix:** page both with `refPages`-style keyset queries (the budget is unbounded there), or reword
the sentence.

### G6 (nit): a v2 advertisement reads every ref for nothing

**Where:** `git-http.ts:79-80`. `advertisementOf` calls `repo.refs(fetchBudget())` before
`advertise` looks at `v2`. The v2 capability advertisement lists no refs, and every modern
`git clone` and `git fetch` begins with it. So each one reads and charges up to 1M refs (4 GiB of
names at the bound) that `ls-refs` then reads again.

**Verified** by reading.

**Fix:** read the refs only on the v0/v1 path.

### G7 (nit): `pkt()` can write a malformed length

**Where:** `pktline.ts:7`. `(body.length + 4).toString(16).padStart(4, "0")` gives five digits past
65,535. `upload-pack.ts:189` puts `e.message` in an `ERR` pkt-line, and `not our ref ${stray}`
echoes a want that can be a 65,511-byte line.

**Failure:** only the sender's own response is broken framing.

**Verified** by reading.

**Fix:** truncate what is echoed, and have `pkt()` throw past 65,516 bytes.

### G8 (nits): code quality, as I'd judge it for my own repo

- `named` means two things: `files.ts:38` reads an object or throws MissingObject, and
  `connected.ts:35` is a generator of the objects something names. In a newcomer's grep they
  collide.
- `steady` (`files.ts:25`) is the name for "retry once the generation moved". Something like
  `retryIfGcRaced` would say it.
- `sizesOf` (`reads.ts:67`) is one function with three body modes and an optional quarantine join,
  each spliced into the SQL. It's correct, but it's the hardest code in the read path to review. Two
  named queries (one for the walk, one for the rest) would read better.
- Comment density is very high, and much of it restates guarantees.md in prose that is hard to
  parse. An example is "a page asks for one past what is left at most" (`storage.ts:119`). The why
  comments are good. What costs a newcomer is the summarizing doc comments on every small function.
- Push (`receive.ts`) and gc (`gc.ts`) read well. Fetch is spread over six files (`upload-pack`,
  `send`, `select`, `negotiation`, `pins`, `reads`), and a newcomer has to hold all six to see one
  fetch. A paragraph at the top of `send.ts` naming the steps in order would help.
- `Repository.readBlob` and `peel` aren't wrapped in `steady` while every other read is. That is
  right for reads by id, but say so where they are.

### What I tried that held

- Charging before work. I followed every untrusted entry point to the first read:
  - `gitHttp`, `readBody` and `gunzipBody`
  - `readPktLines`
  - `parseMoves`
  - `commonCommits`, `unreachable` and `reached`
  - `selectObjects`, `followTags` and `entriesOf`
  - `lsRefs` and `peel`
  - the file API: `resolve`, `treeEntries`, `findPath`, `log`, `diffTrees`, `editTree`,
    `checkCommit`
  - `updateRefs` (`chargeMoves`)
  - `importPage`

  None did work in proportion to its input before charging. The uncharged lookups are constant per
  request or bounded by lines already charged.
- Locks during unbounded work. A push's ref-move walk runs inside the ref transaction, and is
  bounded by the push's 1 GiB. A fetch's walk runs outside any transaction. Only the host's own jobs
  (gc, `seal`, a copy's last step) run unbounded, and those take many short transactions.
- Crash steps. I traced each row of §5, apart from G4's. The push mark, settle, seal's
  `sealGc`/fence, tombstones and the gc steps each leave what the table says, and the retry reads it.
- Lifecycle interleavings: a slow runner overtaken by a replacing create, a delete during
  `renewing`, `abandon` after a tombstone, and resume with a new fence after a sealed same-fence
  try. All hold.
- Security:
  - tokens are hashed and scoped to an incarnation
  - the front door uses `get`, not `getOrCreate`
  - the export path is reachable only behind the gateway
  - `x-artifacts-access` is set only by the route
  - prototype keys in commit input and options are handled

### Score: 7/10

The design is careful and its documentation is unusually honest: 46 checks, each with a test that
fails without it, and a crash table that mostly holds. What keeps it from 10 is that the parts of
the lifecycle no single request exercises still have holes. Pins leak storage on any repo that is
only read (G1, a blocker under the rules: unbounded storage reachable by a read token). The fix that
made pins safe for gc also lets steady reads starve gc (G3). A gc that races in its quarantine
phase leaves reachable objects unpublished (G2), and a retried copy can mix two moments of refs
(G4). All four are a few lines each to fix. Beyond those, the code is harder to read than it needs
to be: the comments are dense, the fetch path is spread thin, and a few names are cryptic.

## OpenOrange (`git diff f8d1398..HEAD`, as a PR against its AGENTS.md)

### Summary

| # | Severity | Where | One line |
|---|---|---|---|
| O1 | should-fix (inherited) | `objects.ts:217-224` | G1 and G3 reach Orange as they are: a read-only repo's pin rows are never collected, and a fetched repo's alarm defers every gc |
| O2 | nit | `docs/modules/artifacts.mdx`, Storage | Two gc sentences don't match the code |
| O3 | nit | `objects.ts:117-126, 251-254` | A stale fork runner's FencedError is logged as an internal error with a stack trace |

### O1 (should-fix, inherited from grove)

The repo object schedules its alarm only when `needsGc()` is true (`objects.ts:217-219`). So G1's
pin rows are never collected on a repo that is only read, and G3's starvation defers every alarm on
a busy one (`gcRetryMs`, every 60 s). There is no Orange-specific fix: take grove's.

**Verified:** the same store code; the binding's grove copy is identical to grove's `src`.

### O2 (nit): the docs promise more gc than the code does

**Where:** `docs/modules/artifacts.mdx`, Storage:
- "Ten minutes later, an alarm collects every object no ref reaches": not on a repo fetched more
  often than one gc takes (G3).
- "A fork that keeps only its default branch collects the others' objects within a second": grove's
  `seal` deletes them before the fork is ready (§8). That is stronger than the docs say, and it is
  what readers should rely on.

**Fix:** say what `seal` does, and note the deferral until G3 is fixed.

**Verified** by reading.

### O3 (nit): a fenced-out runner is logged as an internal error

**Where:** `objects.ts:117-126` and `251-254`. `configureFork` and `importPage` throwing grove's
FencedError (a runner a retry overtook, which is expected) go through `toArtifactsError` →
INTERNAL_ERROR, and `answer` prints `artifacts: internal error` with the stack.

**Failure:** after any retried fork, the runtime log shows a scary internal error for normal flow.

**Fix:** map FencedError to a quiet answer, or log it at warn without the stack.

**Verified** by reading.

### What held

- `sqlOf`'s queue. Statements and transactions from other events wait for the open transaction.
  `getAlarm`, `setAlarm` and `sync` wait through `#transactionWait`
  (`durable-objects/storage.ts:987`). No grove code calls the outer `Sql` inside a transaction
  callback, which would deadlock on the queue; I checked every `transaction(` call site.
- The route:
  - only git's three requests get through
  - the token is checked, and a read token's push refused, before a byte of the body is read
  - the body is held to limit + 1 and drained to twice the limit for a push
  - `connection: close` when cut
  - the internal header is stripped from the answer
  - the namespace is restricted to configured ones
  - repo objects are reachable only internally
- Fencing: every repo-object write on a fork or copy carries `policy.fence`, and `forkPolicy`
  re-checks it on arrival.
- Handles carry their incarnation. Deletes recover beside calls, without blocking them.
- Conformance: the types match the pinned declarations. `support.json` marks the binding partial,
  as AGENTS.md asks. The docs page follows the binding page format: Quickstart in 4 steps, How it
  works in 3 bullets, and `<AiContext>` starting with Compatibility and Limits and ending with
  Conformance. Commit titles are conventional.

### Score: 8.5/10

A thin, careful host. Its own code is small, typed and tested where `orange dev` can't produce the
failure on demand. Its transaction queue is the one subtle part, and it is right. What keeps it from
10 is mostly inherited: grove's pin leak and gc starvation ship in it as they are, and its docs
promise the gc the store doesn't deliver under load. Its own debt is small: a fenced-out runner
looks like an internal failure in the log.

## Counts

grove: 1 blocker, 4 should-fix, 3 nits. OpenOrange: 0 blockers of its own (1 should-fix inherited
from grove), 2 nits.
