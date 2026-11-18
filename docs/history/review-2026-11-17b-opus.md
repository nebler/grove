# Review, 2026-11-17 (b), Opus

Scope: grove at `b4332ba` (main), and OpenOrange `feat/artifacts-binding`, `git diff f8d1398..HEAD`.
Read-only. `pnpm check` in grove: 72/72 pass, typecheck and lint clean. Probes were throwaway test
files in `packages/store/test/` (deleted afterwards; the tree is clean) and real git 2.50.1 in
`/private/tmp`. OpenOrange's `node_modules` is not installed, so its findings are from reading the code.
Its blocker was confirmed by reading `binding.ts` and `objects.ts`.

Counts: **2 blockers** (1 grove, 1 OpenOrange), **9 should-fix** (4 grove, 5 OpenOrange),
**8 nits**.

---

## grove

### B1 (blocker): one fetch request can load the whole repository into memory
`packages/store/src/select.ts:8` (`commonObjects`) calls `storage.getMany`
(`storage.ts:86`), which runs `SELECT oid, type, size, hex(z)` and keeps every row in a `Map`.

- **Problem.** Each `have` line makes the server read and keep the compressed body of the object
  it names, blobs included, as a hex string and then a Buffer. Haves are not deduplicated, capped
  or filtered by type. The 8 MiB negotiation limit allows about 160,000 have lines. Nothing limits
  a repository's total size; only each push is limited.
- **Failure.** A read-token holder lists the repository's blob ids (for example from `ls-tree`
  after a clone) and sends a single `command=fetch` with one `have` per blob. The server holds
  about 4× the repository's compressed size. A few such requests in parallel make the actor (or
  OpenOrange's process) run out of memory. Guarantee 2 ("hostile input is bounded") does not hold
  for fetch negotiation.
- **Also.** The same query does not exclude quarantined objects. A reader can therefore confirm
  that an object from a refused push, or from a branch `keepOnly` dropped, exists before gc runs,
  because the server ACKs it. That contradicts §8's "readers get … nothing else".
- **Fix.** Use `SELECT oid FROM objects WHERE oid IN (…) AND oid NOT IN (SELECT oid FROM quarantine)`.
  Deduplicate the haves. Optionally keep only commits, since `commitsHad` uses nothing else.
  Add an e2e check of peak memory during a fetch with many haves.
- **Verified.** A probe repository had 100 blobs of 1 MiB each, and the probe called
  `repo.have(all 100 blob ids)`. Peak heap plus external memory grew by **399 MiB**. The query was
  read in the code.

### S1 (should-fix): after a `defaultBranchOnly` fork, the kept branch can't be read by id until gc runs
`packages/store/src/refs.ts:107` (`keepOnly`), read through `storage.getPublished` (`storage.ts:53`).

- **Problem.** `keepOnly` puts *every* object back into quarantine, the kept branch's included.
  By-id reads (`readCommit`, `readTree`, `readBlob`, and a commit id as the `ref` of
  `read`/`log`/`diff`) only see objects out of quarantine, so they return null for the kept
  branch's own history. This lasts until a gc completes.
- **Failure.** The gc runs only if it is scheduled and not deferred. It is deferred when a push
  is under way (retried after 60 s), when it raced with a write, or when the host's schedule never
  fired. In that window, an agent forks with `defaultBranchOnly`, gets HEAD's id, and calls
  `readCommit(id)`: null. `log(id)` raises NOT_FOUND.
- **Other costs.**
  - The first push to the fork re-walks and re-fscks its entire history through quarantine.
  - §8 says readers get what refs reach, "all of it". That is false in this window.
  - No test reads the kept branch by id right after the fork.
- **Fix.** In `keepOnly`'s transaction, after the refs are dropped, take out of quarantine what
  `keep` reaches. Walk from its tip; `release` already exists. Better still, quarantine only what
  the dropped refs reach beyond `keep`. Add a test: fork with `defaultBranchOnly`, then
  `readCommit(head)` before gc.
- **Verified.** A probe created `main` and `other`, then called `keepOnly("refs/heads/main")`.
  Before gc, `readCommit(main)` returned null and `resolve(main's id)` returned null, while
  `read("main","a")` worked. After `gc()`, `readCommit` returned the commit.

### S2 (should-fix): a gc that starts before a push deletes that push's objects, and the push is refused
`packages/store/src/repository.ts:206` (the `#pushing` check), `gc.ts:131`.

- **Problem.** `gc()` checks `#pushing` once, before it marks. Storing a push's objects does not
  advance the generation. So objects a push stores between the start of gc's mark and its
  `SELECT oid, size FROM objects` count as dead. gc's delete transactions see no generation change
  and delete them. When the push's ref move runs, the commit is missing. The same applies to a
  copy's `importPage` on the target.
- **Failure.** Take a large repository whose mark takes seconds, with a gc scheduled after a
  refused push. A user pushes during the mark and gets `ng refs/heads/main missing commit …`
  with `unpack ok`. Nothing is corrupted, but a valid push is lost, and the comment "gc waits for
  them" is only true for pushes that were already under way when gc began.
- **Fix.** Advance the generation when a push begins: in the transaction that writes
  `pushStarted`, or a bump per `receive`. A gc that is marking then defers. Alternatively, check
  a host-supplied "busy" predicate inside each delete transaction.
- **Verified.** In a probe, gc paused just before listing the objects. A push stored its objects
  and waited, through `beforeRefUpdate`, for gc to finish. Result: gc
  `{reachable:0, deleted:3}`, and the push `ok:false, "missing commit c20a…"`.

### S3 (should-fix): `.gitmodules` contents are not checked, so grove accepts and serves the submodule payloads git refuses
`packages/store/src/format/fsck.ts:1-6`, and guarantee 1.

- **Problem.** The file header says "An object git would refuse is refused". Guarantee 1 says
  "never less strict than git". Both carve out `.gitmodules` and `.gitattributes` contents.
  Git's `fsck_gitmodules` is not cosmetic. It refuses, at ERROR level:
  - submodule names with `..` path segments (`gitmodulesName`, CVE-2018-11235),
  - URLs and paths starting with `-` (`gitmodulesUrl` and `gitmodulesPath`, CVE-2018-17456),
  - `update = !command`.
  Hosts such as GitHub run these checks for exactly this reason: to protect clients with
  vulnerable git.
- **Failure.** Someone pushes a `.gitmodules` with `[submodule "../../hooks"]` or
  `url = --upload-pack=…`. grove stores it and serves it to every clone. Real git with
  `receive.fsckObjects` refuses both.
- **Fix.** Port `fsck_gitmodules` (name, URL, path and update checks) and, for `.gitattributes`,
  the 2,048-byte line limit. Apply them to the blobs that `.gitmodules` and `.gitattributes`
  entries in quarantined trees name. At the least, state the gap plainly in guarantee 1 rather
  than claiming "never less strict".
- **Verified.** git 2.50.1 with `receive.fsckObjects=true` refuses both pushes
  (`gitmodulesName: disallowed submodule name: ../../hooks`,
  `gitmodulesUrl: disallowed submodule url: --upload-pack=…`). grove's fsck has no code that
  reads blob contents.

### S4 (should-fix): `list` and `get` wake every listed repo's actor
`packages/rivet/src/namespace.ts:105-109`. OpenOrange has the same issue (O-S4).

- **Problem.** `list({limit})` calls `info()` on every repo on the page, in parallel, to read
  `lastPushAt`. Each call wakes an actor: migrate, `checkPageCache`, a needsGc check. `info()`
  itself also runs `metrics()`, which is a `sum(length(z))` over the whole objects table.
- **Failure.** Listing 100 repos wakes 100 actors and scans 100 objects tables.
- **Fix.** Record `lastPushAt` in the namespace row when a push moves a ref. The repo actor already
  calls the namespace for every git request. Alternatively, give the repo a cheap `lastPushAt`
  action.
- **Verified.** By reading.

### Nits
- **N1. NTFS's fallback short names for `.gitmodules` are only partly recognised.**
  `fsck.ts:126`. The regex is `^(gitmod|gi7eba)~[1-9]$`, but git's `is_ntfs_dot_generic` also
  accepts the shorter fallback forms (`gi7eb~12`, `gi7e~123`) and `gitmod~1`…`~4`. Verified: a
  symlink named `gi7eb~12` makes git refuse with `gitmodulesSymlink`, while grove's
  `fsckObject` returns null. Since grove allows `~[1-9]`, mirror git's rule exactly.
- **N2. Junk after the last pack entry is accepted.** `pack-index.ts:121-145`. `indexPack`
  never checks that the last entry ends at `pack.length - 20`, and the zlib stream of the last
  entry is inflated from a slice that includes the trailer. Git refuses with "pack has junk at
  the end". Low impact. Verified by reading.
- **N3. Malformed pkt-line lengths are accepted.** `pktline.ts:31`. `parseInt(…, 16)` accepts
  prefixes: `00zz` parses as 0, a flush, and a leading sign or space is accepted. Check
  `/^[0-9a-f]{4}$/` first. Verified by reading (standard `parseInt` behaviour).
- **N4. A repo actor can be orphaned.** `flows.ts` (`forkRepo`). Nothing renews the lease
  during `host.fork`. Suppose a delete overtakes a make whose lease lapsed during a long
  `host.fork`, destroys the incarnation and clears `doomed`, and then the fork lands. If the
  process dies before the runner's `abandon`, the actor `[ns, id]` has no row and no tombstone,
  and stays forever. Renew the lease around `host.fork`, or insert into `doomed` at
  `beginDelete` and clear it only after the runner's `abandon`. Unverified (reasoned from the
  code).
- **N5. The guarantee 5 table has no row for `keepOnly`.** Its step between "quarantine
  everything" and "drop the refs" is not listed. It is safe because Rivet's `onFork` is atomic
  and the copy path repeats it, but the table claims to list every step that writes.

### Code quality
- **Newcomer readability.** A newcomer can follow the store. The main paths read in order:
  `receive.ts` (store the pack, then move the refs), `connected.ts` (walk quarantine, fsck,
  release), `refs.ts` (compare-and-set) and `gc.ts`. Header comments explain *why*. The
  quarantine-plus-generation design is the right size for the guarantees it carries. I don't
  consider the pins, the generation or the operation leases over-engineered.
- **Density.** Some code is denser than it needs to be:
  - `checkMove`'s union return.
  - The ref-clash SQL, `? > name || '/' AND ? < name || '0'`, which deserves a one-line comment
    explaining why `'0'` works.
  - `entryProblem`'s chained ternaries.
- **The one real cost choice.** Every object pushed as a delta is stored twice: whole, plus the
  delta row. That doubles storage for typical histories in exchange for cheap fetches. It is a
  defensible trade, but it should be in `store-design.md` with a number.
- **Duplicated walkers.** `Repository` is a thin facade, which is fine. Three graph walkers
  (`connected.ts`, `gc.ts:reachable` and `select.ts`) each re-implement "what does this object
  name". One `named(type, data)` would remove a class of drift.

---

## OpenOrange `feat/artifacts-binding`

The public types match the pinned declarations (`cloudflare-runtime.d.ts` 10648–10856) field for
field, with `IsExact` enforced. The git route's auth order is right: route, then namespace, then
token lookup by hash on the current incarnation, then 403 for a read token before the body. The
body streams through, unread.

### O-B1 (blocker): a repo handle's `fork()` and `info()` reach a repo made later under the same name
`packages/runtime-node/src/bindings/artifacts/binding.ts:81`.

- **Problem.** `get: (name) => call(object, "get", { name })` drops `NamespaceState.get`'s
  second parameter, `id`. TypeScript accepts a function with fewer parameters, so nothing flags
  it. `forkRepo(…, sourceId)` (grove `flows.ts`) and the handle's `info()` (`binding.ts:192`)
  both pass the incarnation, and both lose it. The object side honours it: `objects.ts:123`,
  `ns.get(b.name, b.incarnation)`.
- **Failure.** `h = await env.A.get("a"); await env.A.delete("a"); await env.A.create("a");
  await h.fork("b")` forks the *new* "a" instead of failing with NOT_FOUND. `h.info()` returns
  the new repo's row. This breaks guarantee 4 ("a repo handle acts only on the incarnation it was
  read as"). The orange test for it only covers token calls, which pass `incarnation` directly.
- **Fix.** `get: (name, id) => call(object, "get", { name, incarnation: id })`. Add stale-handle
  tests for `fork` and `info`.
- **Verified.** By reading both ends.

### Should-fix
- **O-S1. One failing leftover delete blocks the whole namespace.** `binding.ts:134-140`. Every
  call awaits `#recover()`. `finishDeletes` stops at the first failing `wipe`, and recovery is
  retried on every call, so while one leftover's wipe keeps failing, every
  `create`/`get`/`list`/`delete` rejects with INTERNAL_ERROR. Conversely, a live `delete()`
  whose wipe fails after recovery has already succeeded is never retried until the process
  restarts. Fix: run recovery per id, best-effort, outside the call path. Verified by reading.
- **O-S2. The wrangler `namespace` isn't validated.** `src/config/load-wrangler.ts:935`. It is
  `optionalString(…) ?? "default"`. A namespace containing `/`, a space, `?` or `#` produces
  remotes the route's `[^/]+` pattern (on a percent-encoded pathname) never matches, so pushes
  404. An empty or non-string value silently becomes the shared `"default"`. Fix: apply the name
  rule and fail the config. Verified by reading.
- **O-S3. The e2e fixture's `fields` are never asserted.** `tests/fixtures/artifacts/worker.js`
  and `tests/artifacts/artifacts.test.ts`. The tests read the Orange-only `info()` instead of
  the declared `ArtifactsRepo` fields, so the handle's own shape is untested against real Worker
  code. Verified: `fields` is unused.
- **O-S4. `list()` wakes every listed repo's object.** Same as grove S4: one `info` fetch per
  row.
- **O-S5. Test gaps.** None of these is tested:
  - recovery after a crash (leftover deletes, a lapsed lease),
  - the too-deep copy path,
  - Bearer auth and expired tokens,
  - revoking by plaintext,
  - concurrent creates of one name,
  - an unknown namespace under `/__artifacts/`,
  - whether two binding calls can interleave inside the namespace object's
    `storage.transaction` (Orange's storage throws in that case; `durable-objects/storage.ts:976`).
    Unverified.

### Nits
- **O-N1.** `route.ts:65`. When `gitAccess` gets a `{code,message}` reply, `.value` is undefined
  and `found.access` throws a TypeError, which becomes a generic 500 instead of 401 or 503.
- **O-N2.** `binding.ts` (`repoHost.copy`). The `/export` and `/import` responses' `ok` is never
  checked, so an error body would be fed to `importPage`.
- **O-N3.** `binding.ts:191`. The handle exposes `info()`, which Cloudflare doesn't declare:
  Worker code that uses it is Orange-only. Hide it, or list it as a deviation.

---

## Guarantees, sentence by sentence (the ones that don't hold)

- **§1** "never less strict than git": false for `.gitmodules` contents (S3) and NTFS fallback
  short names (N1). Git *accepts* 100664 and 100645 (only a `badFilemode` warning, even with
  `receive.fsckObjects`), so grove refusing 100645 is stricter, as claimed.
- **§2** "Hostile input is bounded": false for fetch haves (B1).
- **§4** "A repo handle (OpenOrange's `get`) acts only on the incarnation it was read as": false
  in OpenOrange for `fork`/`info` (O-B1).
- **§8** "Readers get what refs reach, all of it, and nothing else": false for the kept branch
  after `keepOnly` until gc (S1). Also false in the "nothing else" direction, because `have` ACKs
  quarantined ids (B1).
- **§8** "gc never deletes what … a reader needs": true for refs and pins. A push under way is
  not protected (S2). The guarantee doesn't promise it, but `Repository`'s comment implies it.

Everything else I checked held:
- the step table (except N5),
- the inflate and delta bounds,
- linear delta resolution,
- compare-and-set inside the transaction,
- the ref-name rules against `check-ref-format`,
- the generation checks inside every gc delete,
- the copy pin, and refs landing last,
- the incarnation, lease and tombstone logic in `Namespace`,
- the token checked before the body,
- read-only enforced in both places.

## Score: 7/10

Both codebases are careful. The quarantine/generation design is sound, the tests pit grove
against real git, and the docs try hard to be true. Four things keep it from 10:
- **B1:** an unbounded-memory path that any read token reaches with one small request, in a
  system whose headline promise is bounded hostile input.
- **O-B1:** a one-line wiring slip that silently voids the stale-handle guarantee, because the
  stub's type let a missing parameter through and the test only covered tokens.
- **S1 and S2:** two lifecycle seams that each violate a documented reading guarantee or lose a
  valid push in a timing window.
- **S3:** a git-fsck gap with real CVE history that the docs describe as "never less strict".

Fixing B1, O-B1 and S1–S3, and adding a test for each, would put this at 9.
