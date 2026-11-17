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
| `Sql` | `execute(sql, ...params): Promise<Row[]>`, `transaction(fn)` | `c.db` (reads `hex(z)`: RivetKit 3.1.1 returns BLOBs as JS arrays) | `ctx.storage.sql` + `storage.transaction` | in-memory SQLite |
| `Forker` | `fork(from, to, input): Promise<"forked" \| "exists" \| "too-deep">` | `client.repo.fork` (`duplicate_key` → `exists`, `fork_too_deep` → `too-deep`) | the runner's actor fork | a fake that copies |
| `Hooks` | `afterObjectBatch(n)`, `beforeRefUpdate()` | none | none | crash tests stop here (replaces the pause file) |
| `Log` | `info(msg, fields)`, `warn(msg, fields)` | actor logger | runtime log | silent |

## `grove-store`: the API

One `Repository` per SQL database (one actor, one Durable Object).

```ts
class Repository {
  constructor(sql: Sql, opts?: { log?: Log; hooks?: Hooks; limits?: Limits });
  init(opts: { defaultBranch: string }): Promise<void>;                    // idempotent

  // refs: every move is compare-and-set; the result says what moved (hosts send it as events)
  refs(): Promise<Map<string, string>>;
  resolve(ref: string): Promise<string | null>;                            // branch, tag, HEAD, or an id
  updateRefs(moves: { name: string; expect: string | null; to: string | null }[]): Promise<RefResult[]>;

  // files at a ref
  read(ref: string, path: string): Promise<Uint8Array | null>;
  stat(ref: string, path: string): Promise<{ mode: string; oid: string; size: number } | null>;
  list(ref: string, path?: string): Promise<TreeEntry[]>;
  commit(c: { branch: string; expect: string | null; changes: Record<string, Uint8Array | string | null>;
              message: string; author: Person }): Promise<{ commit: string; moved: RefChange }>;

  // history
  log(ref: string, opts?: { limit?: number; offset?: number }): Promise<CommitInfo[]>;
  diff(from: string, to: string): Promise<{ path: string; status: "added" | "deleted" | "modified" }[]>;
  readCommit(oid: string): Promise<CommitInfo | null>;
  readTree(oid: string): Promise<TreeEntry[] | null>;
  readBlob(oid: string): Promise<Uint8Array | null>;

  // packs (what git's protocol is made of; usable without HTTP)
  receive(pack: Uint8Array, moves: RefMove[]): Promise<{ results: RefResult[]; moved: RefChange[] }>;
  send(want: string[], have: string[], opts: { thin: boolean; ofs: boolean }): Promise<PackStream>;

  // upkeep
  gc(opts?: { grace?: number }): Promise<{ deleted: number }>;
  exportPage(after: Cursor): Promise<Page>; importPage(page: Page): Promise<Cursor | null>;  // copy
  metrics(): Promise<{ objects: number; bytes: number; storedBytes: number }>;
}

// git's smart HTTP, for any host: the caller has checked the token and says what it allows
function gitHttp(repo: Repository, request: Request, access: { read: boolean; write: boolean }): Promise<Response>;
```

Rules the store keeps, whoever hosts it:
- **Objects first, refs last.** `receive` writes objects in batches under Rivet's 128 MiB transaction cap, then
  moves refs in one compare-and-set transaction. A crash in between leaves only objects nothing reaches; `gc`
  removes them.
- **Every ref move is compare-and-set**, through one function (`updateRefs`); `commit` and `receive` use it.
- **Everything that changed a ref returns the change.** The host broadcasts it, so watchers see pushes too,
  not only API commits (today only `commit` sends `branchMoved`).
- **No fork inside the store.** A repo is one database; forking databases is the host's job (`Forker`).

## `grove-artifacts`: Cloudflare's rules

```ts
class Namespace {                                   // one per Artifacts namespace, on its own Sql
  constructor(sql: Sql, opts: { remote(name: string): string });
  begin(name: string, kind: "create" | "fork" | "copy", opts: RepoOpts): Promise<Intent>;  // records intent
  finish(name: string): Promise<{ repo: RepoRow; token: TokenResult }>;
  get(name: string): Promise<RepoRow>;              // NOT_FOUND / FORK_IN_PROGRESS
  list(opts: { limit?: number; cursor?: string }): Promise<ListResult>;
  beginDelete(name: string): Promise<boolean>; finishDelete(name: string): Promise<void>;
  createToken / listTokens / revokeToken / checkToken(repo: string, token: string): Promise<Access | null>;
  pending(): Promise<Intent[]>;                     // a restart finishes or clears these
}
const LIMITS: Limits;                               // 64 MiB and 50,000 objects per push, 32 MiB per file
class ArtifactsError { code; numericCode }          // Cloudflare's codes, one table
function checkName(name: string): void;             // Cloudflare's rule
function forkPolicy(opts): (repo: Repository) => Promise<void>;  // readOnly, defaultBranchOnly
```

## Every Artifacts operation, built from the two

| Operation | Namespace (`grove-artifacts`) | Repository (`grove-store`) | Host |
|---|---|---|---|
| `create(name, opts)` | `checkName`, `begin(create)` … `finish` → token | `init({defaultBranch})` | make the repo actor / object |
| `get(name)` → handle | `get` | `refs`, `metrics` for `info()` | — |
| `list`, `delete`, tokens | `list`, `beginDelete`/`finishDelete`, token methods | delete: host destroys the database | destroy the actor / wipe the object |
| `repo.fork(name, opts)` | `begin(fork)` … `finish` | `forkPolicy(opts)` in the child; on `too-deep`: `exportPage`/`importPage` | `Forker.fork(from, to)` |
| `git clone` / `fetch` | `checkToken` → read | `gitHttp` → `send(want, have)` | route `/<ns>/<repo>.git` to the repo |
| `git push` | `checkToken` → write; `LIMITS` | `gitHttp` → `receive` → `RefChange[]` | broadcast the changes; schedule `gc` if a push failed |
| `repo.log`, `readCommit`, `readTree`, `readBlob`, `readFile` (Cloudflare's newer binding) | — | `log`, `readCommit`, `readTree`, `readBlob`, `read` | — |
| `import({source})` (later) | `begin(import)` … `finish` | `receive` of a pack fetched from the source (a git client in the store) | — |
| agent file API (ours, not Cloudflare's) | — | `read`, `stat`, `list`, `commit`, `diff`, `log` | actions on the repo actor; `branchMoved` events |

## Where today's code goes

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

## What doesn't exist yet

`stat`, `diff`, `readCommit`, `readTree`, `readBlob`, branch create/delete through `updateRefs`, ref changes
from pushes, `Forker` as values, `Hooks`, `Log`, and the shared `Namespace`. Each lands with unit tests in the
step that creates its package.

## Where the build differs (2026-11-16)

What the code does where it parted from the sketch above, and why:

- **No `packages/openorange`.** The binding's code depends on OpenOrange's own runtime (its
  `Request`/`Response` classes, `SqlStorage`, internal-object fetchers, the runner's fork); in grove
  it would be a copy or a dependency on OpenOrange. It stays in OpenOrange's branch as thin Durable
  Objects over `grove-store` and `grove-artifacts` (`file:` dependencies until published, which its runtime build bundles).
- **`gitHttp` returns `{ response, push? }`**, not a bare `Response`: the host needs a push's ref
  changes (to broadcast) and whether it left garbage (to schedule gc).
- **The `Namespace` keeps state; the flows are functions.** `createRepo`, `forkRepo`, `deleteRepo`
  and `finishDeletes` run a `Namespace` (or, in OpenOrange, a stub calling the namespace object)
  against a `RepoHost` (`init`, `fork` — the `Forker` — `copy`, `destroy`). A fork that Rivet refuses
  as too deep becomes a copy: `begin(fork)` then `becomeCopy`, so there is no separate `copy` kind.
- **Repos by incarnation, makes as operations** (review 2026-11-16, findings 1, 6, 8, 10). A repo's
  id is its incarnation: hosts address its database by it, never by name, and tokens belong to it.
  `begin` records an operation (its id, the full intent, a lease) and returns it; `renew`,
  `becomeCopy`, `finish` and `abandon` take it and act only while its runner holds the lease. A
  retry resumes only the same request after the lease lapses; a delete tombstones by id
  (`beginDelete` returns the id, `finishDelete(id)`, `doomed()`) and never overtakes a held make.
  The in-memory "making" set is gone: OpenOrange's flows run in the Worker, apart from the namespace
  object, so ownership had to outlive both. See [guarantees.md](guarantees.md).
- **Refs only on whole graphs.** New objects wait in a quarantine table until a ref move walks
  them (`connected.ts`); gc puts what it will delete back first.
- **Copy**: `copyFrom(source)` gives the first (or resumed) cursor, `exportPage(cursor)` and
  `importPage(page)` move one page, the refs first and landing last. The refs page opens an export
  session on the source whose captured roots its gc keeps until the session expires; pages are
  bounded by bytes, not rows. `gc` on the copy defers while it is under way, since its objects have
  no ref until then.
- **`Log` on Rivet is grove's own logfmt on stdout**, not RivetKit's actor logger: RivetKit 3.1.1
  gives its JS logger and its native layer one level, so grove's info lines would come with ~90 of
  RivetKit's per git request.
- **`readOnly` lives in both places**: the namespace row (Cloudflare's info, and `checkToken` gives
  no write access) and the repository's settings (every write refuses), from create (`init`) or fork.
- **Names**: grove's rule (Cloudflare's: a letter or digit, then letters, digits, `.`, `_`, `-`, at most
  63) plus no `.git` suffix; OpenOrange's binding had allowed 100. Tokens are `art_v1_…`, a day by
  default (Cloudflare documents no default).
