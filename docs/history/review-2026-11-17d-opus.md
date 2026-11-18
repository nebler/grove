# Review 2026-11-17d (Opus): grove at e29b99e, OpenOrange feat/artifacts-binding f8d1398..72e2cdd

What was run: `pnpm check` in grove (96/96 pass, strict tsc and Oxlint clean); OpenOrange's binding
unit tests (`pnpm exec tsx --test packages/runtime-node/src/bindings/artifacts/*.test.ts`, 5/5 pass;
its installed `grove-store`/`grove-artifacts` copies are byte-identical to grove's `src/`); git 2.50.1
for the file-mode claims; and four scripts against grove's source and its in-memory `Sql`
(`copyresume.mts`, `clearrace2.mts`, `gm.mts`, `gm2.mts` in
`/private/tmp/claude-501/-Users-noah-code-ai-fern/085db8a1-1e45-4b3c-8ad2-7844437f45c9/scratchpad/v/`, run with
`pnpm exec tsx <path>` from grove's root).
No e2e, VPS or `orange dev` run.

What was read: all of `packages/store/src` (format included), `packages/artifacts/src`, `packages/rivet/src`,
guarantees.md, store-design.md, README.md, and OpenOrange's whole diff (binding, objects, route,
runner, build, config, docs, conformance data) against its AGENTS.md and the pinned declarations.

Counts: **0 blockers, 3 should-fix, 7 nits.** Score **8/10**.

---

## Should-fix

### S1. A copy resumed after a crash between its release batches leaves reachable objects quarantined: unreadable by id once the fork is ready, and the step table's recovery sentence is false

- **Where:** `packages/store/src/copy.ts:154-166` (`land`), with `connected.ts:107-111` (the walk stops at objects out of quarantine); guarantees.md §5 row "a copy's last step, some of its release batches", and §8 "What the kept branch reaches reads by id at once".
- **Problem:** `land` releases each ref's `checked` list in breadth-first order, 2,000 a transaction. After a crash between two batches, the objects released first (the commit, the root tree, the first blobs) are out of quarantine and the rest are still in it. The retry's walk stops at the first object out of quarantine (the tip), so it releases nothing more. The refs then land with the rest still quarantined. The table says "the retry walks again (stopping at what was released) and releases the rest". It doesn't: it releases nothing below what was released. Only the gc after the copy releases them (its `held` step).
- **Failure scenario (run):** a source commit of 2,500 files (2,502 objects) is copied, and the target's second release transaction is killed. On the retry, `copyFrom`/`importPage` finish and the ref lands. Then `readBlob()` returns `null` for **502 of the 2,500** blobs of HEAD's tree, and 502 rows are still in quarantine. `needsGc()` is true, and after `gc()` all of them read again. Until that gc runs (1 s on Rivet if nothing defers it; `gcSoonMs` in OpenOrange), the ready fork is wrong in two ways. Its by-id reads miss content its branch reaches, which breaks §8. And a push whose thin pack deltas against one of those blobs is refused ("unresolvable deltas"), because thin bases must be published. Commits are released first, so `have` acknowledgements are unaffected. This came with 32e5d5a's batched release: review 17c judged the walk's stop sound "given that only `moveRefs` releases objects", which is no longer so.
  The invariant "out of quarantine ⇒ whole" still holds: the objects exist and nothing deletes them. So this is a visibility gap, not data loss.
- **Fix:** while a copy is under way, don't let `land`'s walk stop at objects released in this copy. Either walk through them (`checkConnected` with a "don't trust" set taken from a `copy:released` mark), or release in an order where an object never leaves quarantine before what it names (post-order: children first). Then fix the table row, and add the crash test. The row says "not stopped between them", and the store already has the hook pattern (`committed`) to build it.
- **Verified:** yes. The script `copyresume.mts` kills the 6th quarantine-DELETE statement, which is the first of the second transaction: 502 blobs are unreadable after the copy and none after gc.

### S2. A push's CPU is not bounded by its pack: every distinct blob that new trees name `.gitmodules` is parsed again, existing blobs included, inside the ref transaction, at ~1.5-2 s per crafted 30 MiB

- **Where:** `packages/store/src/connected.ts:126-134` (each special blob is read with `getObject` and checked, "new or not"); `format/gitmodules.ts` (`readConfig`, which builds strings one char at a time); guarantees.md §2 "what it inflates to in all (its objects and deltas) by 1 GiB, which bounds a push's CPU".
- **Problem:** the 1 GiB inflate bound covers the pack. The connectivity walk also reads and parses every blob a *new* tree names `.gitmodules`/`.gitattributes`, including blobs stored by earlier pushes. Those bytes count against no budget, and no verdict is cached between walks. The parser is linear, but slow on crafted input. Measured on this Mac, per 30 MiB blob: a subsection of dots 2.0 s, a url of `./`×N 2.3 s, a key with dots 1.3 s, 30 MiB of `a` 1.3 s. Ordinary text takes 1-120 ms.
- **Failure scenario (partly run):** a write-token holder stores K distinct crafted 30 MiB blobs as plain files. They compress to almost nothing, and about 33 fit in one push's 1 GiB. Then one push of K tiny trees, each naming one of them `.gitmodules`, costs K × ~2 s. All of it runs inside the one transaction that moves the refs, which holds the repo's database, and it blocks the Node event loop about 2 s at a time. That event loop is shared by every actor in grove's process, and by the whole OpenOrange runtime. With K = 330 (ten earlier pushes), that is roughly ten minutes of CPU for one 50,000-object push. It can be repeated by changing one tiny entry, since nothing remembers that the blobs passed. Run: the parser timings (`gm.mts`, `gm2.mts`). Not run: the end-to-end push.
- **Fix:** do any one of these, and the first is cheapest. Remember a verdict per `(oid, kind)` (a small table written in the move's transaction), so a blob is parsed at most once in its life. Or charge special-file bytes to a per-push budget (for example 64 MiB) and refuse past it. Or refuse a `.gitmodules` over a size git never meets in practice; the doc already refuses where git only notes. Then correct the §2 sentence.
- **Verified:** partly. The parser costs were measured, and the re-read of existing blobs was read in the code and the doc.

### S3. A file-API `commit` (or `updateRefs`) racing `clear()` lands a branch in the emptied, read-only repository

- **Where:** `packages/store/src/repository.ts:95-101` and `:76-82` (`#writable()` reads settings, then a separate transaction writes); `commit.ts:62` (`writeCommit` doesn't re-read `readOnly`); guarantees.md §7 "A repository emptied in place (`clear`…) is read-only from then on".
- **Problem:** only `receive` re-checks read-only inside the transaction that moves refs (`receive.ts:96`). `commit` and `updateRefs` check before it. A `clear()` landing between the check and the transaction leaves a cleared repo, marked read-only, holding a new branch and its objects.
- **Failure scenario (run):** `clear()` runs right after the commit's settings read. The commit returns `landed 9b2c47f…`. Afterwards `settings()` is `{ readOnly: true }`, `refs()` is `{ main: 9b2c47f… }`, and there are 3 objects. Today no host exposes both `clear` (OpenOrange's delete) and the file API (Rivet's actions), so nobody can hit this yet. But `Repository` is the primitive grove offers, and the guarantee is stated for it.
- **Fix:** do what `receive` does. Read `readOnly` inside `writeCommit`'s and `updateRefs`' transaction (one `readSettings(tx)`), throw `ReadOnlyError`, and add the paused-hook test.
- **Verified:** yes (`clearrace2.mts`).

---

## Nits

### N1. The fork-into-copy and seal transactions are bounded by objects, but not by refs
`seal`'s first transaction drops every non-default ref (`lifecycle.ts:58-63`), `land` lands every captured ref (`copy.ts:168-172`), and a push moves all of its commands in one transaction. A push's 64 MiB body can carry about 600k ref commands. guarantees.md §6 says "no transaction of everything" and "whatever the repository holds", but a repo with that many refs makes those transactions as large as its ref table. Cloudflare's 1 MiB of ref updates per push is listed as missing; the fix is that one check in `receivePack` (sum of command bytes). *Verified by reading; not run.*

### N2. `checkFence` lets a non-integer fence through
`lifecycle.ts:12-21`: `NaN` fails every comparison, so it passes without being recorded. OpenOrange's `/import` builds its fence with `Number(url.searchParams.get("fence"))` (`objects.ts`, `ArtifactsRepoObject.fetch`), and `copyFrom`'s body isn't checked either. Only the binding reaches these, so there is no exploit. As defence in depth: `if (!Number.isSafeInteger(fence) || fence < 1) throw`. *Verified by reading.*

### N3. The file API's commit resets an overwritten file's mode to 100644
`trees.ts:63`: writing to an existing path always writes `100644`, so an executable (`100755`) or a symlink (`120000`) at that path silently becomes a regular file. guarantees.md §8 promises that paths a commit doesn't touch stay byte for byte, which holds; this one is touched. Keep the entry's mode when it was a file (`100644`/`100755`), or take an optional mode. *Verified by reading.*

### N4. `log`, `read` and `diff` with an annotated tag's name answer NOT_FOUND
`files.ts:28-36`: `resolve` returns the tag's oid unpeeled, and `commitAt`/`entryAt` then find no commit. `peel` is right there (`history.ts`). *Verified by reading.*

### N5. A commit's total size has no limit of its own
`commitInput`/`checkCommit` bound each file at 32 MiB, but not their number or the message, and the whole commit is one transaction. Five 32 MiB files pass every check and then meet Rivet's 128 MiB transaction cap as an INTERNAL_ERROR, not INVALID_INPUT. A total cap (the push limit of 64 MiB would do) answers it properly. *Unverified on Rivet; read in the code.*

### N6. The front door's 502 echoes internal errors
`rivet/src/server.ts:44-49`: anything that isn't "not found" goes back as `502 <e.message>`. That includes `invalid repo name: <echo>` for `x.git.git` (the lazy `ROUTE` match hands `x.git` to `checkName`), "is still being forked", and RivetKit's own messages. Map ArtifactsError codes to 400/404/409, and send a fixed 502 body otherwise. *Verified by reading.*

### N7. OpenOrange: `env.ARTIFACTS.recovered()` is public API that Cloudflare doesn't declare
`binding.ts`, `Artifacts.recovered()` is "for tests", but a Worker can call it. The handle's comment says "nothing Cloudflare doesn't declare". A module-level helper or a symbol-keyed method keeps the binding's own surface exact. *Verified by reading.*

---

## Checked and found sound (no finding)

- **gc vs. writers.** The generation is read before marking and inside every step transaction, and `busy` is read in each step. I walked every interleaving across awaits: a push before or after each step, a fetch pin, `seal`'s ref drop, and a copy. In each, either a step aborts or the writer meets quarantined or deleted objects and refuses, as documented. Quarantining before deleting keeps "out of quarantine ⇒ whole". `pinnedRoots` deleting expired pins outside a transaction is conservative.
- **Fences and leases.** Fences are namespace-monotonic, so a forked child inherits a smaller `fence`/`sealed` from its source and still passes. A namespace restart can leave an old `copyFrom` or `seal` running in the child while the retry starts: the retry's first fenced write stops the old one. `abandon` after a same-intent resume returns false and destroys nothing; after a replacement it dooms only the old id.
- **OpenOrange's `sqlOf` queue.** An outside `execute` awaiting `queue` is ordered before a transaction queued later (promise reactions run in order), and no grove path calls the outer `Sql` from inside a transaction, so nothing deadlocks.
- **Pack reading.** Header size checked before inflate, `maxOutputLength` on every inflate, the 1 GiB total, the held-bases bound, linear delta resolution, no self-delta, junk after the last entry refused. `applyDelta` bounds-checks every copy and insert.
- **fsck.** git 2.50.1 here only *warns* on `100664` and `100645`, under `fsck --strict` and `receive.fsckObjects` alike (both pushes landed), so grove refusing `100645` and keeping `100664` is never less strict, as claimed.
- **Auth order.** On both hosts the token is checked before the body is read and a read token's push is refused before it. The route accepts git's three requests only. Rivet's `/export` is reachable only through the gateway, since the front door's `ROUTE` forwards only the captured git path.
- **API fidelity.** OpenOrange's `types.ts` matches the pinned `Artifacts`/`ArtifactsRepo` declarations field for field, and so do grove-artifacts' defaults: ttl 60..31,536,000 (default 86,400), list limit 1..200 (default 50), `defaultBranchOnly` true, and `revokeToken('')` INVALID_INPUT.
- **OpenOrange PR hygiene.** Conventional-commit titles, unit tests beside the code, e2e under `tests/artifacts/`, and the module page in the required order (`BindingStatus`, Quickstart `Steps`, How it works, `AiContext`). It documents the `/__artifacts/` interception and `ORANGE_ARTIFACTS_ORIGIN`. The CI job for `tests/artifacts` can't install the `file:` dependency, which is the out-of-scope publishing decision.

## Readability (as a senior Rivet reviewer)

A newcomer can follow push (`gitHttp` → `receivePack` → `Repository.receive` → `storePack`/`ingestPack` → `moveRefs` → `checkConnected`) and fetch (`uploadPack` → `have` → `send` → `pin`/`selectObjects`/`planPack`/`entriesOf`) from the file headers alone. Each file opens with what it is for and which invariant it keeps. Fork and gc are harder. The fence, lease, `sealGc` mark, generation and quarantine each make sense where they are defined, but how they work together is only in guarantees.md §4-§8. A one-page sequence diagram of a fork (begin → host fork → seal: drop/gc/settle → finish), with the crash points, would save the next reader an hour. There is no over-engineering I'd remove: every mechanism backs a sentence in guarantees.md. The cost is density. The prose style ("what only a pin keeps waits, with the mark, for the gc after the read") is exact, but slow to read. `grove-store` exporting `./testing` (its test SQLite) from the package is fine for a prototype; it shouldn't survive publishing.

## Score: 8/10

What keeps it from 10: two guarantee sentences are false as written, and grove's selling point is that every sentence is true and tested. One is the copy's crash-recovery row: S1's resume doesn't release the rest, and the test that would have caught it is listed as missing. The other is §2's "1 GiB bounds a push's CPU": S2's special-file checks read stored blobs outside that budget, at a cost an attacker controls. S3 is a third such sentence (§7) on a path no host uses yet. Beyond those, the bounds on refs and on a commit's total size are thinner than the bounds on objects. The engineering underneath is strong. The gc/generation protocol, fencing and quarantine survived every interleaving I could build, the pack reader is careful, and both hosts check auth before reading bodies. All three should-fix items are small, local changes with an obvious test each.
