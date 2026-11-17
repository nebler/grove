# Review 2026-11-17c (Opus): grove at acdeb4e, OpenOrange feat/artifacts-binding (f8d1398..8dbce0f)

Report only: no code was changed. I wrote these findings before reading any earlier review in
`docs/review-*.md`.

**What I did:**
- Read all of grove's store, artifacts and rivet sources, guarantees.md, README and the test helpers.
- Read OpenOrange's diff against its AGENTS.md and the pinned `cloudflare-runtime.d.ts`.
- Ran `pnpm check` in grove: 78/78 pass.
- Ran probe tests in `/private/tmp/grove-probe/` (p1–p3) against grove's sources, and git 2.50.1's `fsck --strict` as the judge for one boundary.
- I could not run OpenOrange's unit tests: `grove-artifacts` isn't installed there (the known `file:` dependency).

**Counts:** 0 blockers, 5 should-fix (4 grove, 1 OpenOrange), 13 nits (8 grove, 5 OpenOrange).

---

## grove

### Should-fix

**G1. A make that can't be retried leaves the name stuck: FORK_IN_PROGRESS forever.**
- Where: `packages/artifacts/src/flows.ts:92-101` (`make`'s catch), `namespace.ts:144-152` (`get`), `flows.ts:122`.
- Problem: on any failure, `make` releases the lease and keeps the row. That is right when a retry can resume the make. A fork whose source was deleted after the failure can never be retried, though: `forkRepo` calls `ns.get(source, sourceId)` before `begin`, and that answers NOT_FOUND.
- Failure scenario (verified by probe P3):
  1. A fork fails at its seal step, and the source is deleted.
  2. `get("f")` → FORK_IN_PROGRESS, indefinitely.
  3. `create("f")` → ALREADY_EXISTS.
  4. `list` → total 0, so the name doesn't show.
  5. A retry → NOT_FOUND.
  - The name is usable again only if someone thinks to call `delete("f")`, on a repo that `get` says is still being forked. A failed create has the same issue: `get` answers NOT_FOUND, yet `create` with other options answers ALREADY_EXISTS.
- §5's row "a delete clears it" is true, but nothing tells the caller to delete.
- Fix, either:
  - when `begin` finds a making row with a lapsed lease and a different intent, or a fork whose source is gone, let it reclaim the row (tombstone the old id, then begin anew); or
  - have `get` answer NOT_FOUND, not FORK_IN_PROGRESS, for a make with no live lease.
- Verified: probe P3 (fake host, `failNext = "seal"`, then a delete of the source).

**G2. `checkCommit` is quadratic in the number of changed paths.**
- Where: `packages/store/src/commit.ts:44-50`.
- Problem: for each written path, `written.find(q => q.startsWith(p + "/"))` scans every other path.
- Failure scenario (measured, probe P6):
  - 5,000 paths: 243 ms.
  - 20,000 paths: 3.4 s.
  - 40,000 paths: 8.5 s.
  - The event loop is blocked the whole time, so the actor serves nothing else.
- On Rivet, RivetKit's default `maxIncomingMessageSize` (65,536 bytes) probably caps a commit at about 5k paths (about 250 ms). I didn't verify that the cap applies to actions sent over HTTP.
- The store is a public package, and §2 says "The file API's work is bounded by what it touches". That holds for trees, not for the count of changes.
- Fix: sort the written paths and compare each one only with its successor (`sorted[i+1].startsWith(sorted[i] + "/")`). That is O(n log n). Optionally also cap the number of changes per commit.
- Verified: timed with tsx.

**G3. §8's "serves nothing of the branches it dropped" isn't true until gc runs: a writer who knows an oid can re-publish a dropped branch.**
- Where: `packages/store/src/connected.ts` (a walk through quarantined objects releases them), `lifecycle.ts:72-80`, `format/pack-read.ts` via `receive.ts:57` (`lookup = getObject`, which reads quarantined objects too).
- Problem: after `seal({defaultBranchOnly: true})`, the dropped branch's objects sit in quarantine until gc (about 1 s on Rivet, longer if gc is deferred). They are whole and well formed, so a ref move to their tip passes `checkConnected` and releases them.
- Failure scenario (verified, probe P1): seal drops `secret`, `readCommit(secret)` is null, then `updateRefs([{refs/heads/back, null → secret}])` returns ok and `readCommit(secret)` returns the commit. A thin push whose delta base is a quarantined object works the same way. It needs the oid, so the exposure is narrow. But someone given only a defaultBranchOnly fork, and an oid from logs or a commit message, can get the dropped history.
- Fix, either:
  - have `seal` delete the dropped objects in its own transaction, since nothing else can reach a fork that isn't ready yet; or
  - mark seal-quarantined objects as `dropped`, so that `checkConnected` and the thin-pack `lookup` treat them as missing; or
  - reword §8 to "…until gc, except to a writer who names the object".
- Verified: probe P1.

**G4. A defaultBranchOnly seal, and a copy's last page, each touch every object in one transaction.**
- Where: `packages/store/src/lifecycle.ts:75-76` (`INSERT OR IGNORE INTO quarantine SELECT oid FROM objects`, then `release(live)`), `copy.ts:160` (`finish` → `moveRefs` → `release` of every copied oid).
- Problem: both rewrite pages in proportion to the whole repository, not to what changed, against the "well under Rivet's 128 MiB of changed pages" budget the other paths keep.
- Failure scenario: by my estimate, about 90 bytes per object across the quarantine table and its index. At roughly 1M+ objects (seal touches each row twice), the single transaction risks Rivet's limit. A retry would hit the same wall. Every test and the e2e use small repositories.
- Fix:
  - seal: insert only `all − live` (the dead set, which the walk already gives you), not every oid.
  - copy: walk and release in fenced batches before `finish`, keeping only the ref moves for the last transaction. The generation check covers moves meanwhile.
- Verified by reading. The page budget itself is an estimate, unverified.

### Nits

**G5. A copy brings the source's unreachable objects, and nothing marks them for gc.**
- Where: `copy.ts` exports every row; `finish` sets no `gcNeeded`.
- Verified (P4): a source with 3 dead objects gives a copy holding them with `needsGc() === false`, even after seal. They stay until some later write sets the mark.
- Fix: `needGc(tx)` in `finish` when quarantine isn't empty after the ref moves.

**G6. A malformed gzip body throws, so the host answers 500 or 502, not 400.**
- Where: `git-http.ts:157-163`.
- Verified (P2): both upload-pack and receive-pack throw "incorrect header check".
- Fix: map any gunzip error to a 400.

**G7. A commit change to a file named `__proto__` is dropped silently.**
- Where: `packages/artifacts/src/input.ts:182-187`. `changes` is a `{}` literal, so `changes["__proto__"] = "x"` sets the prototype, not a key.
- Verified (P5): the keys come out as `["a"]`.
- Fix: `Object.create(null)` or a `Map`.

**G8. Copy pages are stored under the oid the page claims, without re-hashing.**
- Where: `copy-pages.ts:55-75`, `copy.ts:145`.
- Problem: the source is internal, but every other way in (pack, file API) hashes, and §1's "out of quarantine is known whole" rests on oids being hashes.
- Fix: hash commits, trees and tags on import, which `finish` inflates anyway, and blobs if the cost is acceptable.
- Verified by reading.

**G9. "gc never fails a push" holds only for the push's own objects.**
- Problem: git's stateless push advertises refs, then POSTs later. A branch deleted in between, and a gc that runs before the POST (10 min after the delete), removes a commit the client left out of its pack because it was advertised. The push is then refused with "missing commit". git avoids this with `gc.pruneExpire`.
- Fix: rare, so reword, or keep dead objects for a grace period, as git does.
- Unverified: reasoned from `gc.ts`, `receive.ts` and `select.ts`.

**G10. One failed lease renewal fails a make whose lease is still held.**
- Where: `flows.ts:72-89`.
- Problem: a transient failure in `renew` is pushed to `lost`, and `make` throws after the work succeeds, even if later renewals landed.
- Fix: keep only the latest outcome, or check the lease in `finish`, which already does.
- Verified by reading.

**G11. `ls-refs peel` peels only one level.**
- Where: `upload-pack.ts:96-98` → `Repository.peel`, a single `tagTarget`.
- Problem: git sends the fully peeled object. For a tag of a tag, grove sends the inner tag.
- Verified by reading; the git behaviour is from memory.

**G12. Expired and revoked tokens are never deleted.**
- Where: `tokens.ts`. The table grows with every `createToken`.
- Fix: prune when issuing a token.

**G13. `Repository.configure` is public and writes settings with no fence.**
- Where: `repository.ts:61`. Only tests use it. A host calling it on a fork being made would bypass the fencing that §4 describes.
- Fix: make it test-only, or remove it.

### Checked and found sound
- **Pack reading:**
  - bounded by the header size before inflating;
  - the 1 GiB total inflate and the 256 MiB of held bases hold;
  - delta resolution is linear time;
  - trailing junk is refused, as is a pkt-line length that isn't four hex digits.
- **`checkConnected`:**
  - type checks apply to trusted objects too;
  - submodules are skipped;
  - special files are read once;
  - the stop at objects out of quarantine is sound, given that only `moveRefs` releases objects and gc re-quarantines before it deletes.
- **gc:**
  - the generation is checked inside each delete transaction;
  - `busy` uses the in-process push count and `copy:source`;
  - re-quarantining the dead in the first batch;
  - releasing `held` is safe: live objects in quarantine are reached by a ref or a pin.
- **fetch:**
  - the wants are pinned in the same transaction as their reachability check;
  - include-tag tags are pinned through `extendPin`;
  - delta loops and depth are cut;
  - the haves are capped and looked up by id alone.
- **fsck port:**
  - the commit, tag and ident rules match fsck.c;
  - the 4,096-byte name boundary matches git 2.50.1 (4096 accepted, 4097 `largePathname`), verified;
  - duplicates are found across the sort-key interleave.
- **Fences:**
  - `checkFence` with `sealed`, and `retireFences` on clear;
  - a Rivet fork carries the source's `fence`/`sealed`, and the namespace-wide monotonic counter makes the new runner's fence larger;
  - `seal`'s generation check.
- **Front door:**
  - only git's three paths are routed, and `/export` isn't reachable;
  - the token is checked before the body is read, and a read token is refused before receive-pack;
  - an unknown namespace answers 404 and makes nothing.

---

## OpenOrange (`git diff f8d1398..HEAD`)

The surface matches the pinned d.ts: the method names and options, the result shapes, `ArtifactsError` with its `name`, `code` and `numericCode`, and `import()` rejecting with INTERNAL_ERROR as documented. Every test named "orange:" in guarantees.md exists, and each one asserts what its title says.

Also checked and fine:
- the route's auth order: git's three requests only, the token and write scope checked before the body is read, and a wrong token and an unknown repo both answering 401;
- handles pinned to their incarnation;
- fences surviving `wipe`;
- the `sqlOf` transaction queue (grove never uses the outer `Sql` inside a transaction);
- an alarm rescheduling itself from inside `alarm()`.

### Should-fix

**O1. The git route's memory bound is claimed but not tested.**
- Where: `packages/runtime-node/src/bindings/artifacts/route.ts:81-88`, and §2 "In OpenOrange the git route streams the body to the repo object unread, so the same bounds hold there".
- Problem: the only body-size test sends a 9 MiB fetch body that is already in memory and checks for a 413 (`tests/artifacts/artifacts.test.ts:223`). A route that buffered the body whole would pass it too. The slow-body test covers only the 403 and 404 answers, which come before anything is forwarded.
- Failure scenario: if the Durable Object fetch transport buffers bodies, a write token's 3 GiB push, or a gzip bomb, sits whole in the runtime before grove's caps apply. No test would fail.
- Fix: an Orange e2e that streams a push over 64 MiB, and a gzip fetch that inflates past 3 GiB, through `/__artifacts/`. Assert the status and the peak RSS, as grove's e2e does.
- Verification: the route was read, and `durable-objects/fetch.ts` passes `request.body` with `duplex: "half"`. Whether the transport really streams is unverified.

### Nits

**O2. A push the route admitted can land in an incarnation a delete just wiped.**
- Where: `route.ts:68-88`, `objects.ts:251`.
- Problem: `gitAccess` and the push aren't atomic. `wipe` (`clearAll` + `retireFences`) leaves no mark that `receive` would refuse.
- Failure scenario: the push answers ok, and its objects sit in an object nothing addresses or collects.
- Fix: have `clear` set a `destroyed` meta mark that `gitHttp` and `receive` refuse, or document the behaviour.
- Verified by reading.

**O3. §4's "or the host restarted, ending every runner" isn't true for OpenOrange.**
- Where: `objects.ts:151`.
- Problem: the namespace object's start never calls `releaseLeases()`, so after a restart a dead runner's make answers FORK_IN_PROGRESS for up to 60 s. Not releasing is the safe choice there, since the object can restart while its runner lives.
- Fix: scope that sentence to Rivet.
- Verified with grep.

**O4. The internal header `x-artifacts-pushed` reaches git clients.**
- Where: `route.ts:89-93`.
- Fix: delete the header before returning the response.
- Verified by reading.

**O5. A namespace call that throws gives the runner's generic 500, not the commented 503.**
- Where: `route.ts:45-55, 68-70`.
- Problem: only an answer that carries `{code}` maps to 503. A rejected fetch, or a body that isn't JSON, escapes.
- Fix: wrap `namespaceCall` in try/catch.
- Verified by reading.

**O6. INTERNAL_ERROR messages carry up to 300 characters of raw internal text to the Worker.**
- Where: `objects.ts:113-117`, `binding.ts:51-57`.
- Problem: SQLite, storage and route text can reach a Worker that shows `error.message`.
- Fix: log the cause, and send a fixed message for INTERNAL_ERROR.
- Verified by reading; `binding.test.ts:27` asserts the raw text.

---

## Score: 8.5 / 10

**Why 8.5:**
- grove gets the hard parts right, and the code argues for each one in comments a reviewer can check:
  - quarantine plus a single function for ref moves;
  - gc made safe by a generation read inside each delete transaction;
  - fenced lifecycle writes with incarnation ids, leases and tombstones;
  - hostile packs bounded before allocation;
  - a strict fsck checked against real git.
- A newcomer can follow push (`gitHttp` → `receivePack` → `Repository.receive` → `storePack`/`ingestPack` → `moveRefs` → `checkConnected`), fetch (`uploadPack` → `have` → `send` → `selectObjects`/`planPack`), fork (`forkRepo` → `make` → host fork → `seal`) and gc (`collectGarbage`) in an afternoon.

**What keeps it from 10:**
- Lifecycle edges where the state is safe but the caller is stuck or misled (G1, O3).
- Two places where a guarantee sentence is stronger than the code (G3's dropped branches, G2's "bounded by what it touches").
- Whole-repository single transactions in seal and in a copy's finish, with no test at a size that would show the limit (G4).
- OpenOrange's streaming bound asserted without a test that could fail (O1).

The prose is careful but very dense. Several files lead with paragraph-long comments that restate guarantees.md, and a senior Rivet reviewer would want a little less of that. There is no real over-engineering: each class exists for a reason a test forces.

---

After writing: I grepped the earlier reviews for these findings. None of them appears there. The 2026-11-17 review's quadratic finding was about delta order, which is fixed, not `checkCommit`.
