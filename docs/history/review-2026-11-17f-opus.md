# Review 2026-11-17f (Opus)

grove at `629b04a` (main) and OpenOrange `feat/artifacts-binding` (`f8d1398..7a12883`), read as a
PR. Read-only: the scripts I ran are in `/private/tmp/grove-review/` (`thin.mts`, `pkt.mts`,
`pktgz.mts`). They run with grove's own `tsx` against `test/repos.ts` (the in-memory SQLite and
`LIMITS`' numbers). `pnpm check` in grove: 128/128 pass.

**Counts: 2 blockers, 1 should-fix, 9 nits. Score: 7/10.**

---

## Blockers

### B1. A push or fetch body of empty pkt-lines takes gigabytes before any limit is checked; 64 KB gzipped kills the process

- **Where:** `packages/store/src/format/pktline.ts:31-55` (`readPktLines`),
  `packages/store/src/git-http.ts:162-177` (`parseMoves`, `receivePack`), `upload-pack.ts:147-151`,
  `:177-180`, and `receive.ts:62-66` (`refused` makes one result per move).
- **Problem:** `readPktLines` reads every pkt-line up to the first flush and allocates a `Buffer`
  view for each one. `parseMoves` then makes a `RefMove` for each line. Only after that does
  `receivePack` compare `end > maxRefBytes`. A `0004` line (an empty pkt-line) is 4 bytes, so
  64 MiB of them is 16.7 M views and 16.7 M moves. Then `refused()` builds 16.7 M results and
  `report()` builds an `ng` line for each one. Gzip makes it cheap to send: grove gunzips to the
  limit, and 64 MiB of `0004` compresses to 65 KB. A fetch goes the same way: `uploadPackV2` maps
  every line to a trimmed string, so 8 MiB of empty lines (8 KB gzipped) is 2 M strings.
- **Failure scenario:**
  - **Push (write token):** `POST …/git-receive-pack` with `content-encoding: gzip` and a 65 KB
    body. The process dies with V8's "heap out of memory" after about 12 s, and every repo actor
    on the node dies with it. OpenOrange's route passes the same body on (it bounds compressed
    bytes, and grove gunzips after), so there it kills the runtime process.
  - **Fetch (read token):** each request grows RSS by about 400 MB, so a few at once do the same.
  - **§2:** "A push's ref updates: 1 MiB of commands, refused before anything is stored" holds
    for storing but not for memory. The e2e test sends 150,000 real haves, about 50 bytes a line,
    which is why it never saw this.
- **Fix:**
  - Stop reading pkt-lines once their bytes pass the bound: `readPktLines(buf, start, maxBytes)`
    stops with `end` past `maxRefBytes`. Also cap the number of lines (for example
    `maxRefBytes / 4`).
  - Refuse an over-limit push with one `unpack` line and no per-ref `ng` lines, or with at most
    the first N refs.
  - Bound fetch args the same way: v2 args at, say, 64 Ki lines, wants at a fixed count.
  - Add a unit test that sends 64 MiB of `0004`, gzipped, and checks RSS growth.
- **Verified:** yes, by running it with grove's own `tsx`:

  | Body | Result |
  |---|---|
  | 64 MiB push (65 KB gzipped) | OOM: `FATAL ERROR: Ineffective mark-compacts near heap limit` at a 4 GB heap |
  | 16 MiB push | +2.8 GB RSS, 5.6 s; the answer starts `unpack ref updates over 1024 KiB` |
  | 16 MiB push, 16 KB gzipped | +2.8 GB RSS, 5.6 s |
  | 8 MiB v2 fetch (8 KB gzipped) | +388 to 423 MB RSS |

### B2. Thin-pack bases are inflated outside every budget: a 3.6 KB push inflated 3 GiB, and a push can make it ~1.6 TB

- **Where:** `packages/store/src/format/pack-read.ts:202-207` (the loop over
  `waitingOid.keys()` that calls `lookup`), and `receive.ts:52` (`getPublished` as `lookup`).
- **Problem:** For each ref-delta whose base is outside the pack, `ingestPack` reads that base
  whole with `getPublished`. That inflates up to 32 MiB from storage, then checks only that the
  delta's source size matches. `indexPack` charges `INFLATE_BYTES` with the delta's own size and
  its result's size, never the base's. Nothing sizes or charges the base, and nothing caps how many
  there are, beyond the 50,000 objects of a push.
- **What it breaks in guarantees.md:**
  - §2: "Every read of stored objects is sized first and charged before it is done." This read is
    neither.
  - The table row "A pack's entries … 1 GiB inflated in all". That row is the push's CPU bound
    (pack-index.ts: "bounds a push's CPU").
- **Failure scenario (write token):**
  1. Push N blobs of about 32 MiB of zeros, each a little different. Each compresses to 32 KB, and
     32 of them fit a push's 1 GiB. Land them on a branch.
  2. Push one thin pack: N ref-deltas, each naming one of those blobs and inserting 2 bytes.
     Grove inflates N × 32 MiB.

  I ran it at N = 96: a 3,670-byte pack was accepted (`unpack ok`) after 3 GiB of inflation, three
  times the documented 1 GiB, in 440 ms. The time is linear in N (2, 8, 32 and 96 bases: 16, 47,
  161 and 440 ms). With 50,000 bases it is about 1.6 TB inflated in one request. The setup is
  about 1,600 cheap pushes, and nothing (no per-repo quota) stops a token holder from making them.
  Real, incompressible blobs inflate about 10× slower, so they make it worse.
- **Fix:**
  - Size each missing base first (`objectSize`, or `sizesOf` over the waiting keys) and charge it
    to the same `INFLATE_BYTES` budget before reading it.
  - Or bound what thin-pack bases may inflate per push, for example to `HELD_BYTES`.
  - Add the row to §2's table, with a test that fails without the charge (the `thin.mts` shape
    with N = 40 should be refused).
- **Verified:** yes, with `/private/tmp/grove-review/thin.mts`.

## Should-fix

### S1. §2's opening sentence about the table is false while B1 and B2 stand

- **Where:** `docs/guarantees.md:110-114`. The paragraph says: "What untrusted input makes grove
  compute, and the bound on it for one request, enforced before the work it bounds."
- **Problem:** The table has no row for parsing pkt-lines (B1) and none for thin-pack bases (B2).
  Neither is bounded before the work. Two more inputs are also missing (nits N4 and N5), but those
  are only unlisted, not unbounded.
- **Failure scenario:** A reader takes the table as the whole cost model, and it is not.
- **Fix:** Add rows for "a request's pkt-lines" and "thin-pack bases" once they are bounded.
- **Verified:** by reading the table against the code paths in B1 and B2.

## Nits

### N1. A push that landed can come back as an error

- **Where:** `repository.ts:176-183`.
- **Problem:** `settlePushes` runs in `finally`. If it throws, for example on a transient SQL
  error, it replaces a `ReceiveResult` whose refs already moved.
- **Failure scenario:** git sees a 500. Rivet never broadcasts `branchMoved` and never records
  `lastPushAt`. git's retry then fails compare-and-set ("stale info").
- **Fix:** Catch and log `settlePushes` failures inside `finally`; the comment already says the
  next `needsGc` settles the mark.
- **Verified:** by reading.

### N2. gc's marking reads whole tables in one query each

- **Where:** `gc.ts:94-105`. `mark()` runs `SELECT oid, size FROM objects`, the same for `deltas`,
  and `SELECT oid FROM quarantine`.
- **Problem:** Each is one query that returns every row. Memory grows with the repo and has no
  bound, which goes against the "no level is read whole" spirit the walks keep.
- **Failure scenario:** It is host-scheduled, not untrusted per request. But a repo grown by many
  pushes (no quota) makes each gc hold all of it at once.
- **Fix:** Page these the way `pageSizes` pages a copy.
- **Verified:** by reading.

### N3. README's unit-test count is stale

- **Where:** README.
- **Problem:** It says "112" unit tests; `pnpm check` runs 128.
- **Verified:** by running `pnpm check`.

### N4. `log`'s `offset` makes one request walk the whole first-parent chain

- **Where:** `history.ts:38-55`.
- **Problem:** `offset` may be up to 2^53, and the walk reads one object per commit with no
  budget.
- **Failure scenario:** A first-parent chain of 1 M commits costs 1 M queries per call. Only hosts
  reach `log`, so this is not a public input.
- **Fix:** List it in §2 or cap the offset.
- **Verified:** by reading.

### N5. File reads split the whole path before any check

- **Where:** `files.ts:62-76` (`findPath`).
- **Problem:** `path.split("/")` runs on the whole path before anything checks it, then each part
  reads and fully parses a tree. `commit` counts slashes first; `read`, `stat` and `list` don't.
- **Fix:** Count slashes first, the same way `checkCommit` does.
- **Verified:** by reading.

### N6. A dead schema column

- **Where:** `storage.ts:23` and `pins.ts:20`.
- **Problem:** `exports.roots` is "no longer written" (pins insert `''`), and the README says no
  migration of older repos is done, so nothing uses the column.
- **Fix:** Drop it from the schema.
- **Verified:** by reading.

### N7. Duplicate entries over-count held delta bases

- **Where:** `pack-read.ts:42-50` (`HeldBases.hold`).
- **Problem:** When an entry's oid appears twice in a pack, both copies are added to
  `total.bytes` but only one is released.
- **Failure scenario:** A false "delta bases need over 256 MiB" on a pack git would never send.
  Harmless.
- **Verified:** by reading; not run.

### N8. A commit's result depends on the order of its keys

- **Where:** `trees.ts:105-112` (changes applied in key order) and `commit.ts:79-85`.
- **Problem:** The file-or-directory check looks only at written paths, so a delete and a write
  under the same path depend on order: `{ "a/b": "x", "a": null }` deletes `a/b`, and the reverse
  order keeps it. JavaScript puts integer-like keys first, so the caller doesn't fully control the
  order.
- **Fix:** Refuse a deleted path that is a prefix of a written one, or document it.
- **Verified:** by reading.

### N9. OpenOrange: the grove bundle is resolved from the working directory

- **Where:** `src/build/build-package.ts:29`, which runs
  `resolve("packages/runtime-node/package.json")`.
- **Problem:** The path is relative to cwd, so a build started anywhere but the repo root can't
  find grove.
- **Fix:** Resolve it from `import.meta.url`, as the file already does elsewhere through
  `fileURLToPath`.
- **Verified:** by reading.

---

## Guarantees checked and found to hold

I tried to break these and couldn't, by reading and, where marked, by running.

**Refs and the connectivity walk:**
- Compare-and-set in `moveRefs`, read in the moving transaction, deletions first.
- `validRefName` follows git's rules; a new ref's place is checked by key lookups (at most 2,047
  directory names plus 2 bounds).
- The walk charges nonblobs from their sizes before reading (inline bodies are capped at 8 MiB a
  query). It goes breadth first, with no recursion and no spread of read lists.

**Pack reading:**
- Every pack header number is safe: an entry's size within 53 bits, `readVarint` within 8 bytes,
  and an ofs offset that resolves to below 12 is refused.
- Inflation is bounded by `maxOutputLength`.
- Delta resolution runs once per entry from an explicit stack.

**gc:**
- The generation is re-read inside each step and `busy` is asked inside each step.
- Dead objects go back into quarantine before any delete.
- Pins keep what they pin, and the `gcNeeded` mark is cleared by compare-and-delete.
- Two concurrent gcs (a fork's `seal` gc and a scheduled one) only repeat idempotent steps: same
  generation, same marks.

**Lifecycle:**
- Fences rise per namespace, and a fork's source is always in the same namespace, so the `fence`
  and `sealed` metadata a fork inherits are always older than its runner's.
- `clear` retires fences.
- `begin`, `finish` and `abandon` act only on their operation and lease, and a delete never
  overtakes a held lease.

**Copy:**
- Refs pages are pinned and versioned, and a stalled session restarts at a new refs page.
- Object rows are hash-checked, and their sizes are checked before they are inflated.
- `land` releases and moves refs `MOVE_ROWS` a transaction, fenced.

**OpenOrange:**
- The route checks the token and its write scope before it reads the body, and sends no
  `x-artifacts-access` of the client's.
- `sqlOf` queues statements behind the open transaction. Registration order makes a waiting
  statement run before the next transaction starts, which is correct but fragile.
- Handles act only on the incarnation they were read as.
- The binding's surface matches the pinned `Artifacts` / `ArtifactsRepo` declarations.
- `import()` is refused, as documented.

## Code quality: a Rivet engineer's read

**Easy to follow:**
- A push goes `gitHttp` → `receivePack` → `Repository.receive` → `storePack`/`ingestPack` →
  `moveRefs` → `checkConnected`.
- A fetch goes `uploadPack` → `have`/`send` → `selectObjects` → `planPack` → `entriesOf`.
- gc is one file whose `steps` array reads as the algorithm.
- `seal` is twenty lines.
- A newcomer can follow each of them in a sitting. There are no frameworks, no dependency
  injection and no class hierarchy, and the `Sql` seam is the right size.

**What I'd change:**
- **Twelve bound constants across nine files:** `READ_BATCH`, `RUN_BYTES`, `INLINE_BYTES`,
  `MOVE_ROWS`, `DELETE_ROWS`/`DELETE_BYTES`, `BATCH_BYTES`, `PAGE_BYTES`, `HELD_BYTES`,
  `INFLATE_BYTES`, `REACH_BYTES`, `SPECIAL_BYTES`, `NEGOTIATION_BYTES`. guarantees.md is their only
  index, and the two blockers live in the gaps between them. A single `bounds.ts` would make a
  missing bound visible in review.
- **Helpers that overlap:** `chunks`, `inBatches` and `runs` are three batching helpers.
- **Dense one-liners:** `checkConnected`'s nested ternary for `why`, and `receivePack`'s
  three-way ternary.
- **Comments:** they are plentiful and mostly say *why* ("A loop, not push(...)"), which is good.
  In places they restate the code in prose, or narrate review history that belongs in git.
- **Naming:** good. `seal`, `land`, `quarantine`, `release` and `pin` are memorable.

**Over-engineering:** little.
- `Hooks` exists only for tests, but it is small.
- `HeldBases<K>` and `Waiting<K>` are justified, since there are two key types.
- The real excess is in the docs: guarantees.md is 374 dense lines a reviewer must hold against
  the code, and README repeats much of it.

## What keeps it from 10

The design is careful. Quarantine-until-whole, the gc generation, fenced makes and paged copies all
hold up under deliberate attack, and the test suite is unusually adversarial. But this is the
sixth pass whose main claim is "every untrusted input is bounded before the work", and two inputs
still aren't.
- **B1:** the framing layer under every git request turns a 65 KB request into a process OOM.
- **B2:** thin-pack bases, the one stored read that isn't sized first, give about a 450,000×
  inflation amplification.

Both sit outside the per-component bounds, where nothing gathers the bounds in one place: the
pkt-line reader sits below the push and fetch bounds, and the thin-base lookup sits between the
pack bound and the read bound. Until a request's whole cost is bounded by construction (parsers
that take a byte budget, reads that must be sized first, enforced by type rather than by
convention), each pass will keep finding the next unlisted input. Fix B1 and B2 with tests that
fail without them, and this is a 9.
