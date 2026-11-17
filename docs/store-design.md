# The store primitive, and Artifacts on top of it

2026-11-16. Design for the package split in `cleanup-plan.md`. It says what the primitive is, its API, and how
every Cloudflare Artifacts operation is built from it.

## Four packages, one direction of dependency

```
            @<scope>/grove-store          the primitive: a versioned, forkable file store on SQL
                  ▲          ▲            (git's formats, refs with compare-and-set, files, history,
                  │          │             packs, git's HTTP protocol, gc, copy). Knows nothing of Rivet.
                  │   @<scope>/grove-artifacts   Cloudflare Artifacts' rules on SQL: namespaces, repo
                  │          ▲      ▲            lifecycle, tokens, names, limits, error codes. Pure too.
                  │          │      │
        @<scope>/grove-rivet │   openorange/     the two hosts. Each gives the store and the
        repo actor, namespace│   Durable Objects artifacts rules their SQL, their fork, their
        actor, front door ───┘   env.ARTIFACTS,  logging; nothing else lives here.
                                 git route
```

- `grove-store` is the thing to show: an agent or a service can use it as a filesystem with history and never
  see git. Git is its storage format, and git's HTTP protocol one of its doors.
- `grove-artifacts` is Cloudflare's product semantics, written once and used by both hosts. Today they
  exist twice (`src/namespace.ts` and OpenOrange's `bindings/artifacts/objects.ts`).
- Hosts are thin. Swapping Rivet for something else, or Rivet shipping its own storage, touches one package.

## The seams

| Seam | Shape | Rivet | OpenOrange | Tests |
|---|---|---|---|---|
| `Sql` | `execute(sql, ...params): Promise<Row[]>`, `transaction(fn)`: all or nothing, one at a time, isolated (its doc comment) | `c.db` (reads `hex(z)`: RivetKit 3.1.1 returns BLOBs as JS arrays) | `ctx.storage.sql` + `storage.transaction` | in-memory SQLite |
| `RepoHost` | `init`, `fork(from, to, policy): Promise<"forked" \| "exists" \| "too-deep">` (then the fenced `seal`, "exists" too), `copy`, `destroy` | `client.repo.fork` (`duplicate_key` → `exists`, `fork_too_deep` → `too-deep`), then the child's `seal` action | the runner's actor fork, then `configureFork` | a fake that copies |
| `Hooks` | `afterObjectBatch(n)`, `beforeRefUpdate()` | none | none | crash tests stop here (replaces the pause file) |
| `Log` | `info(msg, fields)`, `warn(msg, fields)` | grove's own logfmt on stdout (`rivet/src/log.ts`) | runtime log | silent |

## `grove-store`: the API

One `Repository` per SQL database (one actor, one Durable Object), kept for the database's life. As
the code has it (2026-11-17, after review b; `packages/store/src/repository.ts` is the source):

```ts
class Repository {
  constructor(sql: Sql, opts?: { log?: Log; hooks?: Hooks; limits?: Limits });
  migrate(): Promise<void>;                                                // every start
  init(opts: { defaultBranch: string; readOnly?: boolean }): Promise<void>; // idempotent
  settings(): Promise<Settings>;

  // refs: every move compare-and-set, each landing or refused on its own, only on whole graphs
  refs(): Promise<Map<string, string>>;
  resolve(ref: string): Promise<string | null>;                            // branch, ref, HEAD, or a published id
  updateRefs(moves: RefMove[]): Promise<{ results: RefResult[]; moved: RefChange[] }>;

  // files at a ref, and history
  read(ref, path): Promise<Uint8Array | null>; stat(ref, path): Promise<PathStat | null>; list(ref, path?): Promise<TreeEntry[]>;
  commit(c: CommitInput): Promise<{ commit: string; moved: RefChange }>;
  log(ref, opts?): Promise<CommitInfo[]>; diff(from, to): Promise<Change[]>;  // diff: at most 250,000 tree entries
  readCommit(oid): Promise<CommitInfo | null>; readTree(oid): Promise<TreeEntry[] | null>;
  readBlob(oid): Promise<Uint8Array | null>; peel(oid): Promise<string | null>;  // by id: only what a ref reached; peel: through tags of tags

  // packs (what git's protocol is made of; usable without HTTP)
  have(oids: string[]): Promise<string[]>;      // the first 256 distinct, by id: the commits a ref reaches
  send(want: string[], common: string[], opts: SendOptions): Promise<PackStream>;  // wants must be reachable
  receive(pack: Buffer, moves: RefMove[]): Promise<ReceiveResult>;

  // upkeep
  needsGc(): Promise<boolean>;                    // a host asks on start and after writes, and schedules gc
  gc(): Promise<GcResult | { deferred: string }>;

  // making a repository: each write carries its runner's fence (lifecycle.ts), the last retires it
  copyFrom(source: string, fence: number): Promise<Cursor | null>; exportPage(cursor: Cursor): Promise<Buffer>;
  importPage(page: Buffer, fence: number): Promise<Cursor | null>;
  seal(opts: { readOnly: boolean; defaultBranchOnly: boolean }, fence: number): Promise<void>;
  copiedFrom(), clear(), metrics();
}

// git's smart HTTP, for any host: the caller has checked the token and says what it allows
function gitHttp(repo: Repository, request: Request, access: Access): Promise<{ response: Response; push?: ReceiveResult }>;
```

Rules the store keeps, whoever hosts it (each with its test in [guarantees.md](guarantees.md)):
- **Objects first, refs last.** `receive` writes objects in batches under Rivet's 128 MiB transaction cap, then
  moves refs in one compare-and-set transaction. What no ref reached stays in quarantine, unread, and the
  repository records that it needs gc.
- **Every ref move goes through one function** (`moveRefs`): compare-and-set, git's ref names, no ref under
  another, and the target walked and checked as `git fsck --strict` would.
- **Everything that changed a ref returns the change.** The host broadcasts it.
- **No fork inside the store.** A repo is one database; forking databases is the host's job (`RepoHost.fork`).

## `grove-artifacts`: Cloudflare's rules

```ts
class Namespace {                                   // one per Artifacts namespace, on its own Sql
  constructor(sql: Sql);
  begin(name, kind: "create" | "fork", intent: Intent): Promise<Operation>;   // records the operation; a new fence
  renew(o), becomeCopy(o), finish(o): Promise<{ repo; token }>, abandon(o): Promise<boolean>;
  get(name, id?): Promise<RepoRow>;                 // FORK_IN_PROGRESS while a fork's lease holds, else NOT_FOUND unless ready; `id` holds it to one incarnation
  list(opts): Promise<ListResult>;                  // rows alone: lastPushAt is a column
  pushed(id, at);                                   // a repo's host records a push that moved a ref
  beginDelete(name): Promise<string | null>; finishDelete(id); doomed(): Promise<string[]>;
  createToken / listTokens / revokeToken(name, …, id?); checkToken(id, token); gitAccess(name, token);
}
// the flows, run against a Namespace (or a stub of one) and a RepoHost:
createRepo, forkRepo, deleteRepo, finishDeletes, applyForkPolicy;
const LIMITS: Limits;                               // 64 MiB and 50,000 objects per push, 32 MiB per file
class ArtifactsError { code; numericCode }; toArtifactsError(e);   // Cloudflare's codes, one table
checkName, createOpts, forkOpts, listOpts, commitInput, refMoves;  // every caller's input, checked; commitInput takes changes as an object or [path, content] pairs
```

## Every Artifacts operation, built from the two

| Operation | Namespace (`grove-artifacts`) | Repository (`grove-store`) | Host |
|---|---|---|---|
| `create(name, opts)` | `checkName`, `begin(create)` … `finish` → token | `init({defaultBranch})` | make the repo actor / object |
| `get(name)` → handle | `get` (the row, `last_push_at` included) | — | — |
| `list`, `delete`, tokens | `list`, `beginDelete`/`finishDelete`, token methods | delete: host destroys the database | destroy the actor / wipe the object |
| `repo.fork(name, opts)` | `begin(fork)` … `finish` | `seal(policy, fence)` in the child; on `too-deep`: `exportPage`/`importPage(page, fence)` first | `RepoHost.fork(from, to, policy)` |
| `git clone` / `fetch` | `checkToken` → read | `gitHttp` → `send(want, have)` | route `/<ns>/<repo>.git` to the repo |
| `git push` | `checkToken` → write; `LIMITS`; `pushed(id, at)` | `gitHttp` → `receive` → `RefChange[]` | broadcast the changes; schedule `gc` if a push failed |
| `repo.log`, `readCommit`, `readTree`, `readBlob`, `readFile` (Cloudflare's newer binding) | — | `log`, `readCommit`, `readTree`, `readBlob`, `read` | — |
| `import({source})` (later) | `begin(import)` … `finish` | `receive` of a pack fetched from the source (a git client in the store) | — |
| agent file API (ours, not Cloudflare's) | — | `read`, `stat`, `list`, `commit`, `diff`, `log` | actions on the repo actor; `branchMoved` events |

## Where the prototype's code went (history, 2026-11-16)

| Today | Goes to |
|---|---|
| `src/git.ts` (pkt-line, objects, pack read/write, deltas) | `store/src/format/` (`pktline.ts`, `objects.ts`, `pack.ts`, `delta.ts`) |
| `src/serve.ts` storage (`getObject`, `putObject`, `getMany`, `getRefs`) | `store/src/repository.ts` |
| `src/serve.ts` fetch planning (`selectObjects`, `walkTrees`, `planPack`, `getDeltas`) | `store/src/send.ts` |
| `src/serve.ts` `receivePack` | `store/src/receive.ts` (objects, limits) + `updateRefs` |
| `src/serve.ts` `advertise`, `uploadPackV1/V2`, `readBody`, `report` | `store/src/git-http.ts` |
| `src/serve.ts` `exportPage`/`parseExportPage`, `repo.ts` `copyFrom` | `store/src/copy.ts` |
| `src/gc.ts` | `store/src/gc.ts` |
| `src/repo.ts` `flatten`, `buildTree`, `findPath`, `resolveRef`, file actions | `store/src/files.ts`, `history.ts` |
| `src/namespace.ts` (rows, tokens, codes, names, intents) | `artifacts/src/namespace.ts`, `errors.ts`, `names.ts`, `limits.ts` |
| `src/repo.ts`, `src/namespace.ts` actor definitions; `src/server.ts` | `rivet/src/` (actors call the store and artifacts; no logic of their own) |
| OpenOrange `bindings/artifacts/engine/` (the copy) | deleted; imports `grove-store` |
| OpenOrange `bindings/artifacts/objects.ts` (its own namespace rules) | thin Durable Objects over `grove-artifacts` and `grove-store` |

## Where the build differs (2026-11-16)

What the code does where it parted from the sketch above, and why:

- **No `packages/openorange`.** The binding's code depends on OpenOrange's own runtime (its
  `Request`/`Response` classes, `SqlStorage`, internal-object fetchers, the runner's fork); in grove
  it would be a copy or a dependency on OpenOrange. It stays in OpenOrange's branch as thin Durable
  Objects over `grove-store` and `grove-artifacts` (`file:` dependencies until published, which its runtime build bundles).
- **`gitHttp` returns `{ response, push? }`**, not a bare `Response`: the host needs a push's ref
  changes (to broadcast). Whether gc is needed it asks the repository (`needsGc`), which keeps that on
  disk, so a push that throws or a process that dies loses nothing.
- **The `Namespace` keeps state; the flows are functions.** `createRepo`, `forkRepo`, `deleteRepo`
  and `finishDeletes` run a `Namespace` (or, in OpenOrange, a stub calling the namespace object)
  against a `RepoHost` (`init`, `fork`, `copy`, `destroy`). A fork that Rivet refuses
  as too deep becomes a copy: `begin(fork)` then `becomeCopy`, so there is no separate `copy` kind.
- **Repos by incarnation, makes as operations** (review 2026-11-16, findings 1, 6, 8, 10). A repo's
  id is its incarnation: hosts address its database by it, never by name, and tokens belong to it.
  `begin` records an operation (its id, the full intent, a lease) and returns it; `renew`,
  `becomeCopy`, `finish` and `abandon` take it and act only while its runner holds the lease. Once
  the lease lapses the make holds no name: the same request resumes it, any other replaces it (the
  old incarnation tombstoned, `Operation.replaced`, and destroyed by the new runner), and `get` and
  `list` don't show it. A delete tombstones by id (`beginDelete` returns the id, `finishDelete(id)`,
  `doomed()`) and never overtakes a held make.
  The in-memory "making" set is gone: OpenOrange's flows run in the Worker, apart from the namespace
  object, so ownership had to outlive both. See [guarantees.md](guarantees.md).
- **Refs only on whole graphs.** New objects wait in a quarantine table until a ref move walks
  them (`connected.ts`) and checks each as `git fsck --strict` would (`format/fsck.ts`); gc puts
  what it will delete back first. By-id reads and fetches see only what refs reached.
- **gc and writers agree through the database.** Every ref move and every read pin (a fetch's wants
  and the tags it follows, a copy's captured refs) advances a generation in its transaction; gc checks
  it inside each delete transaction (`gc.ts`), and there also asks the host whether a push or a copy
  is under way (the one count kept in memory: pushes end with the process).
- **Making a repo is fenced** (review 2026-11-17b). `begin` hands each runner a fence, a number
  larger than any before it in the namespace; every write the host makes on the new repo (copy
  pages, `seal`'s steps) carries it and lands only if no larger one has, in its own transaction.
  `seal` is the fork's policy, applied by the runner after the host's fork (not in Rivet's `onFork`,
  which runs at the fork's first start with a few seconds): it drops the other refs and the source's
  pins, then, if it dropped any (a `sealGc` mark says so, for a retry), runs a gc, fenced, so what
  only the dropped refs reached is gone before the fork is ready; last its settings. A fork that
  drops nothing walks nothing.
- **No transaction of everything** (review 2026-11-17c). gc, `seal` and a copy's last step move
  objects into or out of quarantine 2,000 a transaction (`MOVE_ROWS`) and delete 500 a transaction,
  whatever the repository holds; `seal` drops refs and a copy lands them 2,000 a transaction too;
  `test/transactions.test.ts` counts the rows each transaction changes. Each such step reads what
  is left from the database when retried (review 2026-11-17d), never "from where it stopped";
  `test/batches.test.ts` fails each one at each of its transactions and runs it again.
- **Bounded per request** (review 2026-11-17d): every input's bound and its test is the table in
  guarantees.md §2. The two a pack's bounds don't cover are what a ref move's walk reads beyond the
  pack: objects earlier refused pushes left in quarantine (1 GiB of commits, trees and tags per
  call) and special files stored before (64 MiB per call, and each blob's verdict kept in the
  `special` table, so it is parsed once in its life).
- **A limit is checked before the work it caps** (review 2026-11-17e, where a NaN delta size and
  reads charged after they were done broke two bounds). A number from a caller is a safe integer in
  its range before it is used (`readVarint` takes at most 8 bytes). Objects are sized first
  (`reads.ts`'s `sizesOf`: type, size and stored length, and a body only if it is at most 20 KiB,
  so 400 of them are 8 MiB) and the rest read in runs of 8 MiB stored (`readObjects`,
  `eachObject`): every walk and fetch reads that way, and a budget is charged from the sizes before
  anything is inflated. Small bodies come with their sizes so a walk takes no more queries than before. Nothing reads "a whole level, then parses it".
- **Each object pushed as a delta is stored twice**: whole (what reads and the walks use) and as the
  delta it came as (what fetches send, so a clone gets deltas without grove computing any). For
  express the deltas take 3.3 MiB beside 53.3 MiB of whole objects, about 6% more (`metrics().deltaBytes`,
  `e2e.sh` with `BIG=1`): git's deltas are small, so this is far from twice.
- **Copy**: `copyFrom(source, fence)` gives the first (or resumed) cursor, `exportPage(cursor)`
  (`copy-export.ts`) and `importPage(page, fence)` (`copy.ts`) move one page, the refs first and
  landing last. The refs come in pages too, each pinning its refs on the source (`pins.ts`, a row per
  root) in the transaction that reads them, and each needing the refs unmoved since the session's
  first (`refsVersion`), so the capture is one moment; the copy keeps them as rows (`captured`).
  Pages are bounded by bytes, framing included, not rows, and each object row is hashed. The last step walks the captured refs in one walk that
  goes on through objects already released (a retry after a crash between two release batches must
  find the rest), releases what it found whole in batches, then lands the refs in batches. `gc` on the copy defers while it is under way,
  since its objects have no ref until then; the source's dead objects it copied wait for its gc.
- **`Log` on Rivet is grove's own logfmt on stdout**, not RivetKit's actor logger: RivetKit 3.1.1
  gives its JS logger and its native layer one level, so grove's info lines would come with ~90 of
  RivetKit's per git request.
- **`readOnly` lives in both places**: the namespace row (Cloudflare's info, and `checkToken` gives
  no write access) and the repository's settings (every write refuses), from create (`init`) or fork.
- **Names**: grove's rule (Cloudflare's: a letter or digit, then letters, digits, `.`, `_`, `-`, at most
  63) plus no `.git` suffix; OpenOrange's binding had allowed 100. Tokens are `art_v1_…`, a day by
  default (Cloudflare documents no default).
