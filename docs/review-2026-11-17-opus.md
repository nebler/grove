# Review, 2026-11-17 (Opus)

An independent review of grove at `29dd732` (main) and of OpenOrange's `feat/artifacts-binding`
(`git diff f8d1398..HEAD`, read as a PR against OpenOrange's AGENTS.md). I wrote these findings
before reading any earlier review. The repro scripts named below are in the session scratchpad,
not in the repo. `pnpm check` in grove passes (66 tests). No VPS was used.

Severity counts: **3 blockers, 7 should-fix, 9 nits.**

---

## grove

### B1. blocker: a push whose deltas come in reverse order takes quadratic time and stalls the process

`packages/store/src/format/pack-read.ts:155-169`

**Problem.** A delta whose base comes later in the pack goes on `pending`. Each pass over
`pending` resolves only the entries whose base is already resolved, and awaits `baseOf` once per
entry. A chain whose bases all come after their deltas (D_n … D_1, then the whole base) needs n
passes, so the cost is O(n²). The loop runs almost entirely as synchronous code and
already-resolved microtasks, so it starves the event loop. That stalls every actor in the Node
process, not just this repo.

**Failure scenario.** Anyone with a write token pushes a hand-built pack of ref-deltas in reverse
order. Measured on this Mac (repro `zz-quad.test.ts`, calling `ingestPack` directly):

| deltas | pack size | time |
|---|---|---|
| 2,000 | 76 KB | 2.3 s |
| 4,000 | 152 KB | 10.1 s |
| 8,000 | 304 KB | 46.6 s |

At the 50,000-object limit, a pack of about 2 MB extrapolates to tens of minutes. None of the
limits in guarantee 2 bound CPU.

**Fix.** Resolve the way `git index-pack` does: index waiting deltas by base (`Map<oid | offset,
Entry[]>`), and when an object is resolved, resolve its waiting children right away (with an
explicit stack, not recursion). That is O(n). Then add a test with a reversed chain under a time
budget.

**Verified:** the timing above.

### B2. blocker: the connectivity check reads commits differently from git, so a ref can point at a graph git sees as broken

`packages/store/src/format/objects.ts:59-77` (`parseCommit`), used by `packages/store/src/connected.ts:24-41`

**Problem.** `parseCommit` takes the last `tree` line it finds anywhere in the header. It accepts
headers in any order, and it treats any `parent` line as a parent. Git reads only the first line,
which must be `tree`, then consecutive `parent` lines. The quarantine walk and `selectObjects` use
grove's reading, while every git client uses git's. A tag without a `type` line produces
`Want.type = null` (`connected.ts:34`), so its target's type is never checked.

**Failure scenario.** A writer pushes a commit `tree <missing>\ntree <existing>\nauthor …`. Repro
`zz-repro.test.ts` R1: `receive` accepts it and `refs/heads/evil` (or `main`) moves to it.
Repro `zz-repro2.test.ts` R1b: the pack grove then sends fails `git index-pack --strict` with
`missingAuthor`, and a non-strict client looks for the missing tree. That breaks guarantee 1 ("a
ref only ever points at a whole graph"), and every fork of the repo inherits the broken graph.

**Fix.** Validate quarantined commits, tags and trees the way `git fsck` does before releasing
them:
- a commit: `tree` first and exactly once, then only `parent` lines, then `author` and
  `committer`;
- a tag: `object`, `type`, `tag`, in that order;
- a tree: entries sorted, modes git knows, no zero-padded modes.

Use the same strict parser for the walk and for sending. Add the double-tree commit to
`scripts/hostile.ts` and as a unit test.

**Verified:** repro R1 and R1b.

### S1. should-fix: the file API writes the author into the commit header unescaped

`packages/store/src/commit.ts:29-31`, `:57`

**Problem.** `signature()` puts `who.name` and `who.email` into the commit as they are. Nothing in
the store or in `grove-artifacts` checks a `Person`.

**Failure scenario.** `commit({ author: { name: "x\ngpgsig y", email: "e>" } })` stores a commit
whose header gains a `gpgsig` line and whose author line is malformed (repro R3b: it lands, and
`readCommit` reports author `x`). A name that injects a `parent` line is caught only because the
connectivity walk then finds the parent missing (repro R3). A name that injects a parent which
does exist would add a parent nobody asked for.

**Fix.** Refuse `<`, `>` and `\n` in the name and email (`InputError`), as git does. Check the
types of `CommitInput` at the action boundary too: a number in `changes` reaches
`Buffer.byteLength` and becomes INTERNAL_ERROR.

**Verified:** repro R3 and R3b.

### S2. should-fix: gc can delete a commit's objects if that commit counted itself before gc's snapshot but its transaction lands after gc read the refs

`packages/store/src/repository.ts:103-105`, `:199-202`; `packages/store/src/gc.ts:89-96`

**Problem.** `#writes` counts writes that have begun, not writes still in flight. The sequence
that loses data:
1. `commit` (or `updateRefs`) runs `#writes++`, then calls `transaction()`.
2. gc takes its snapshot after step 1, so it already counts that write.
3. gc reads `refs`, and only later reads `objects`, outside any transaction.

If the write's transaction commits between gc's two reads, gc finds the new objects but not the
ref that names them. `unchanged()` still holds, so gc deletes them.

Whether this can happen depends on an ordering the `Sql` seam never states: whether a plain
`execute` queues behind a transaction that was requested earlier. The test `memorySql` does not
queue it.

**Failure scenario.** Repro `zz-repro2.test.ts` R2b, on `memorySql` with the commit's transaction
held until gc's objects read: gc reports `deleted: 3`, `main` still points at the new commit, and
`readCommit` of that commit is null.

RivetKit's `db.transaction` appears to be coordinated, so the Rivet host is probably safe today.
A new host, or a RivetKit change, would silently lose data.

**Fix.** Count writes in flight: increment before the write and decrement in a `finally`. gc
defers when the count is above zero at its snapshot and at every flush. Alternatively, mark and
list inside one read transaction. Then turn R2b into a unit test, and say in `Sql`'s doc comment
what ordering the store relies on.

**Verified** on the test seam (R2b). **Unverified** on RivetKit.

### S3. should-fix: anyone who can reach the front door can make it create a namespace actor

`packages/rivet/src/server.ts:63`

**Problem.** `proxy` calls `client.namespace.getOrCreate([ns])` for whatever `<ns>` the URL names,
before any token check. The OpenOrange route, by contrast, answers 404 for a namespace it doesn't
have.

**Failure scenario.** A loop of anonymous `GET /<random>/x.git/info/refs` creates one namespace
actor and one SQLite database per request, without limit, until the engine or the disk runs out.

**Fix.** Use `get` (an unknown namespace answers 404), or a list of allowed namespaces.

**Verified** by reading.

### S4. should-fix: fetch and the file API serve any object in the database, including quarantined and dropped ones

`packages/store/src/upload-pack.ts:120-123`, `select.ts:83`; `repository.ts:119-133` and
`files.ts:18` (`resolve` passes any 40-hex string through)

**Problem.** Wants are never checked against what the refs reach. `readBlob`, `readTree`,
`readCommit`, `read` and `log` take any oid that exists in the database. Two kinds of objects
nobody should be able to read are in the database:
- objects from a refused push, which sit in quarantine until a gc runs;
- in a `defaultBranchOnly` fork, every object of the branches it dropped, because the fork copies
  the source's whole database and a fork never runs gc unless one of its pushes fails.

Protocol v2 does allow any want, but git never keeps a refused push's objects, which grove does.

**Failure scenario.** Repro R4: a push is refused (a branch pointed at a blob), and
`readBlob(<oid>)` still returns `s3cret`. A holder of a read token to a `defaultBranchOnly` fork
who learns an oid from another branch (from a log, a CI message or a paste) can fetch that
branch's content. Sending a quarantined commit whose tree is missing also throws partway through
the response stream.

**Fix.**
- Refuse wants of quarantined objects, or of anything the refs don't reach (git's
  `allowReachableSHA1InWant`). The marking `gc` already does can answer that.
- Make the by-oid reads skip quarantined objects.
- Run gc on a fork after `applyForkPolicy` drops refs.

**Verified:** repro R4 for the store. The fork case is by reading.

### S5. should-fix: a push that throws, rather than crashing, clears its mark and schedules no gc

`packages/store/src/repository.ts:163-171`, `packages/store/src/receive.ts:101-105`;
`packages/rivet/src/repo.ts:111-115`

**Problem.** If `beforeRefUpdate` or the ref transaction throws (a database error, a timeout),
`finally` deletes `pushStarted`, and `gitHttp` rethrows, so the host never sees `clean: false`.

**Failure scenario.** The stored objects stay in quarantine. No gc is scheduled, so they stay
until some later push fails, and guarantee 5's table says this case can't happen.

The unit test that covers it ("a push stopped between its objects and its refs…",
`repository.test.ts:274`) puts `pushStarted` back by hand. It would pass even if `receive` never
wrote the mark.

**Fix.**
- Keep the mark when `receive` throws, or have `gitHttp` return `clean: false` on a throw.
- In the test, check that the mark is in `meta` while the hook holds the push, instead of
  inserting it.

**Verified** by reading.

### N1. nit: comments and the design doc say things the code no longer does

- `packages/store/src/seams.ts:3` says `Log` is "RivetKit's actor logger". It is grove's own
  logfmt (`rivet/src/log.ts`), as `store-design.md` itself says.
- `docs/store-design.md`'s API sketch (`gc({grace})`, `begin(…, "copy")`, `finish(name)`,
  `Namespace(sql, {remote})`, `importPage(): Cursor`) is overridden only by a later section. A
  reader meets the wrong API first. Replace the sketch, or mark it as history.
- `updateRefs` is documented as "all in one transaction" (`repository.ts:72`). True, but each move
  succeeds or fails on its own ("all or each"); say that, since a caller could read "atomic".

### N2. nit: garbage from successful pushes is never collected

`packages/rivet/src/repo.ts:115`, `packages/runtime-node/src/bindings/artifacts/objects.ts:164`

gc runs only after a failed or interrupted push. A force-push, a deleted branch or `updateRefs`
leaves unreachable objects forever, and repos have no storage quota. Schedule a gc when a ref
moves backwards or is deleted, or on a long periodic timer.

### N3. nit: gc's re-quarantine step runs outside the `unchanged()` check

`packages/store/src/gc.ts:106-108`

It is harmless (quarantine only means "walk this again"), but a gc that a write then aborts has
still put live objects back in quarantine, which makes the next walk slower. Re-quarantine each
batch inside its delete transaction instead.

### N4. nit: a body over the push limit is drained without any bound

`packages/store/src/git-http.ts:115-126`

A write-token holder can stream gigabytes, and each byte is read and dropped. Memory stays bounded,
but CPU and the connection are held. Drain up to a cap (say 2× the limit), then reset the
connection.

### N5. nit: the same constant is declared in four files, and blank lines are doubled

`READ_BATCH = 400` is in `storage.ts`, `connected.ts`, `gc.ts` and `send.ts`. Double blank lines
are at `repository.ts:81-82, 107-108, 141-142, 190-191`, `git-http.ts:32` and `server.ts:9, 83`.

### N6. nit: `begin` compares intents by `JSON.stringify`

`packages/artifacts/src/repos.ts:68`

The result depends on key order. It works today because both sides build the object in the same
order. Compare the fields instead.

### N7. nit (unverified): the front door passes the client's query string to the gateway

`packages/rivet/src/server.ts:61-65`

The query goes through as it came, and grove's `rvt-namespace` and `rvt-token` are appended after
it. Whether Rivet's gateway uses the first or the last of a repeated parameter decides whether a
client can choose the namespace. Forward only `service=`.

---

## OpenOrange (`feat/artifacts-binding`, as a PR)

### B3. blocker: the runtime depends on a checkout outside the repository

`packages/runtime-node/package.json:36-37`, `pnpm-lock.yaml:192-197`

**Problem.** The PR adds `"grove-store": "file:../../../grove/packages/store"` and the same for
`grove-artifacts`.

**Failure scenario.** CI (`.github/workflows/ci.yaml` runs `pnpm install` for every job) and every
other contributor fail at install, since `../grove` does not exist outside this machine.
`build-package.ts` then bundles TypeScript source from whatever happens to be in that sibling
folder, so the build can't be reproduced.

**Fix.** Publish the two packages (or vendor them under `packages/`, keeping their tests) and pin
an exact version. Until then this can't merge.

**Verified** by reading the diff and the lockfile.

### S6. should-fix: unexpected failures reach the Worker as plain errors, not `ArtifactsError`

`packages/runtime-node/src/bindings/artifacts/objects.ts:81-84` and `binding.ts:47-58`

**Problem.** `rpc` turns only `ArtifactsError` into `{code, message}` and rethrows everything
else, and `call` passes on whatever the stub's `fetch` rejects with. The declarations say methods
throw `ArtifactsError` `INTERNAL_ERROR`, and `docs/modules/artifacts.mdx` says "the binding's
methods reject with an `ArtifactsError`". Rivet's host maps errors through `toArtifactsError`;
this host doesn't.

**Failure scenario.** `fork()` where the copy hits a gap ("the copy is missing objects; it starts
over"), a Rivet fork error from `forkRepoObject`, or a store `ConflictError` from `configureFork`.
The Worker's `e.code === "INTERNAL_ERROR"` check sees `undefined`.

**Fix.** In `rpc`, map with `toArtifactsError` before answering. In the binding's public methods,
wrap whatever the runtime raises the same way.

**Verified** by reading.

### S7. should-fix: the git route holds a fetch's body up to the push limit, not the 8 MiB the guarantee states

`packages/runtime-node/src/bindings/artifacts/route.ts:17`, `:97`

**Problem.** `boundedBody` holds up to 65 MiB for `git-upload-pack` as well as for a push. The
repo object then reads the same bytes into a second buffer (`gitHttp`'s `readBody`).

**Failure scenario.** Concurrent fetches with a read token hold 65 MiB each, twice over for
pushes. guarantees.md §2 says "a fetch's up to 8 MiB".

**Fix.** Bound `git-upload-pack` at 8 MiB in the route, refusing with 413 past that. Stream the
body to the object instead of buffering it twice.

**Verified** by reading.

### N8. nit: a failed start leaves an object broken until the process restarts

`objects.ts:96, 150, 156`

`#ready ??= …` keeps a rejected promise, so one failed `migrate()` or `#start()` breaks that object
until the process restarts. Clear `#ready` when it rejects, as `#recover` already does.

### N9. nit: a repo handle acts on the repo's name, not the incarnation it was read as

`binding.ts:173-180`

`createToken`, `fork` and the other handle methods use `name`. If the repo is deleted and made
again, a stale handle issues tokens for, or forks, the new repo. Cloudflare's handle is probably
by id as well. Pass `row.id` and check it in the namespace.

---

## Are the guarantees true and tested?

| # | True? | Tested? |
|---|---|---|
| 1 Whole graphs | **No.** B2: lenient commit parsing, and a tag without a type is unchecked. Latent gc race (S2). | The hostile e2e checks cover missing objects and wrong types, not malformed headers. gc stopped between batches: not tested, and the doc says so. |
| 2 Bounded input | Memory: yes. **CPU: no** (B1). OpenOrange holds 65 MiB for a fetch, not 8 (S7). | Well tested for memory. Nothing tests CPU. |
| 3 Compare-and-set | Yes. | Yes. |
| 4 Operations and leases | Yes, as far as I could break it. Leases aren't renewed during `init` or `fork` (fine at today's speeds). On OpenOrange, after a restart, a retry waits up to 60 s, since nothing calls `releaseLeases` there. | Yes, with a paused fake host. The fake's `fork` is a copy, so what a real fork inherits (quarantine, `pushStarted`, `copiedFrom`, the alarm) is only covered end to end. |
| 5 Crash recovery | Mostly. A push that throws rather than dying leaves garbage with no gc (S5). | The e2e SIGKILL check is real. The unit test inserts the mark by hand. |
| 6 Copy | Yes. | Yes. |
| 7 Read-only | Yes. | Yes. |

## Score: 6.5 / 10

grove is unusually careful for a prototype:
- real git is the oracle for formats and packs;
- crash points are named, and the races are forced with paused hosts;
- incarnations, leases and tombstones are thought through;
- every guarantee names its test;
- the store/artifacts/host split is clean and small.

To make it a 10:
- the pack reader would be linear and as strict as fsck about the objects it releases from
  quarantine (B1, B2);
- the concurrency argument would rest on in-flight counts, with the seam's ordering written into
  `Sql`'s contract, rather than on a "writes begun" counter and an unstated property of the SQL
  layer (S2);
- reads would be limited to what refs reach (S4);
- the front door would create nothing for an anonymous caller (S3);
- every guarantee would have a test that fails when the guarantee breaks (S5's test passes either
  way);
- OpenOrange would depend on a published, pinned package and map every error to `ArtifactsError`
  (B3, S6);
- the design doc would describe the code as it is.

---

## The 2026-11-16 review: what is still open

I read it only after writing everything above.

| # | Item | Now |
|---|---|---|
| 1 | A delete destroys a replacement repo | Closed: incarnation ids, tombstones by id, leases. |
| 2 | A copy publishes dangling refs when the source runs gc | Closed: export sessions pin the roots, and refs land only on whole graphs. |
| 3 | Inflation is unbounded | Closed: `maxOutputLength`, size checks, and the 256 MiB cap on held bases. |
| 4 | Disconnected graphs are acknowledged | **Partly open**: missing objects and wrong types are caught, but malformed headers get through (B2). |
| 5 | OpenOrange can't resolve grove | **Open**: the runtime build bundles grove now, but the `file:` dependency on a sibling checkout is still there (B3). |
| 6 | A retry runs a different fork | Closed: the full intent is recorded, and `sameIntent` checks it. |
| 7 | Read credentials allow unbounded buffering | Closed for the unbounded case. **Residual**: OpenOrange holds 65 MiB for a fetch (S7). |
| 8 | A fork into a deleted name comes out empty | Closed: objects are named by incarnation. |
| 9 | OpenOrange never runs gc | Closed: a durable alarm. Garbage from successful pushes is still never collected (N2). |
| 10 | OpenOrange doesn't reconcile lifecycle work | Closed: `#recover` finishes deletes, and leases lapse. |
| 11 | A read-only create isn't read-only in the repo | Closed: `init` takes `readOnly`. |
| 12 | Fork keeps every branch by default | Closed: `defaultBranchOnly` defaults to true. Unreachable objects stay readable by oid (S4). |
| 13 | A commit makes duplicate file and directory names | Closed: `applyChanges`. |
| 14 | A copy page can exceed the transaction cap | Closed: pages are bounded by bytes. |
| 15 | Legacy fetch uses side-band unasked | Closed: `framingOf`. |
| 16 | OpenOrange's `list` loses `lastPushAt` | Closed. |
| 17 | The binding skips the conformance workflow | Closed: `support.json` partial, the module page and the type checks. Still no behavioural comparison with Cloudflare; the page says so. |
