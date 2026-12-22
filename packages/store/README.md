# grove-store

grove-store is a file store with history that lives in one SQLite database.
You write files and commit them to branches, read files back at any commit (within the read limits below), list the log, see what changed between two commits, and fork the whole store by taking a consistent copy of its database.
It keeps everything in git's own formats and hashes, so a git client can also clone from it and push to it, through [`grove-git`](../git/src/index.ts).

## Example

[`examples/workspace/workspace.ts`](../../examples/workspace/workspace.ts) runs against a SQLite file with Node's `node:sqlite`, with no server and no git client. It needs a Node with `node:sqlite` and no flag, as the repository's tests do: 22.13 or later (it was run on 22.22, 23.10, 24.22 and 26.13; Node 20 has no `node:sqlite`).

```sh
scripts/build-addon.sh
npx tsx examples/workspace/workspace.ts
```

It makes a workspace, commits files, reads one back, changes it, prints the log and a diff, races two writers that both name the same `expect` (one lands, the other gets a `ConflictError` and retries on the new tip), then forks the workspace with SQLite's `VACUUM INTO` and shows the two copies diverge.
In short:

```ts
const ws = new Repository(sqliteFile("workspace.db").sql);

await ws.init({ defaultBranch: "main" });

const first = await ws.commit({ expect: null, message: "Start the notes", changes: { "notes/todo.md": "- read the paper\n" } });
const second = await ws.commit({ expect: first.commit, message: "Plan the week", changes: { "plan.md": "Monday: read\n" } });

await ws.read("main", "notes/todo.md");
await ws.log("main");
await ws.diff(first.commit, second.commit);
```

`sqliteFile` is the adapter in [`examples/workspace/sqlite.ts`](../../examples/workspace/sqlite.ts); it keeps the 128 statements it prepared last, since preparing a statement on every call was a fifth of a small commit's time (docs/perf.md). A test runs the example and checks its whole output (`test/workspace-example.test.ts`).

## API

`grove-store` exports the file store, its types and errors, and the `Sql` interface. Hosts use `checkPath(path)` to enforce the store's path length limit before looking up a ref. The separate `grove-git` package exports `gitHttp`, `uploadPackV2Advertisement`, `readBody` and the types `Access` and `GitHttpResult`. Its `gitHttp(repo, request, access)` answers a smart HTTP request with `{ response, push? }`. The response is a Web `Response` and a push includes its `ReceiveResult`. Only `grove-git` imports `grove-store/transport`. Lint enforces that boundary.

Everything is a method of `Repository` unless it says otherwise. A `ref` is a branch name (`main`), a full ref (`refs/heads/main`), a tag, `HEAD`, or a commit id.

| Group | Call | What it does |
|---|---|---|
| files | `commit({ branch?, expect, changes, message, author?, committer?, time? })` | Writes `changes` (path to text, bytes, `{ mode, content }`, or `null` to delete) as one new commit on `branch` (the default branch if left out). It lands only if the branch's tip is still the commit id `expect` names (`null`: only if the branch does not exist yet); otherwise it throws `ConflictError`. A commit that leaves `expect` out is refused with `InputError`. `expect: "any"` says in so many words that it lands on whatever the tip is when its transaction runs, so it can build on, and overwrite, a commit its caller never saw. Returns the commit id and the ref change. |
| files | `commit(input, { alongside })` | The same commit, with the host's own statements in its transaction: `alongside(sql, { commit, moved })` runs after the ref moved and before the transaction ends, with a handle that has that transaction's `execute` alone (`LentSql`), refuses a statement once the function has settled, and is waited for: the transaction ends only once every statement it started has. If it throws, or any statement it started fails, even one whose error it caught, nothing of the commit lands (write a statement that may fail as `INSERT OR IGNORE` or `ON CONFLICT`); if the commit is refused, it never runs. It must use the `sql` it is given and call nothing of the repository's: such a call is refused at once. |
| files | `read(ref, path)` | The file's bytes, or `null` if there is no file there. |
| files | `readMany(ref, paths)` | Each path's bytes or `null`, in the order asked, all at the one commit `ref` names when the read starts (after a gc it waited for), and the paths `paths` holds then: it copies them before it awaits anything; a tree on several paths is read once. |
| files | `exportFiles(ref, dir?)` | Resolves to `{ commit, files }`: the id of the commit `ref` names when the call is made (`NotFoundError` if none), and an async generator of `{ path, mode, bytes }` for every file under a directory of that commit (a gitlink has no bytes and is left out), to write a commit out to a disk. Each path is relative to the root, with `/` between names and none at its start, whatever slashes `dir` has. A name that is not UTF-8, which git allows, has no path, so the export throws `InputError` when it reaches one, as `filePaths` does. It shares the repository lock with other readers until it ends, closes or times out. [Export timeouts](#export-timeouts) |
| files | `stat(ref, path)` | `{ mode, oid, size }` of a file or directory, or `null`. |
| files | `list(ref, path)` | The entries of a directory (`""` is the root); `[]` if it is not one. |
| files | `filePaths(ref, dir?)` | Every file path under a directory, spelt as `exportFiles` spells it. |
| files | `readBlob(oid)`, `readTree(oid)`, `typeOf(oid)` | Objects by id. |
| refs | `refs()` | Every ref and the id it points at. |
| refs | `resolve(ref)` | The id a ref names, through any annotated tags, or `null`: a commit for a branch, any object for a tag. Given an id, it returns it only if it is a commit. |
| refs | `branches()` | Every branch by its short name (`main`, not `refs/heads/main`), with its full ref and the commit it points at (`{ ref, oid }`). Pass the full ref to the calls that take a `ref`: a short name can mean something else there (`refs/nested` for `refs/heads/refs/nested`, `HEAD`, or 40 hex digits read as a commit id). It reads `refs/heads/` alone, so tags do not count toward its budget. |
| refs | `createBranch(name, at)`, `moveBranch(name, { expect, to })`, `deleteBranch(name, expect)` | Create a branch at a commit id where there is none, move one whose tip is still `expect` to the commit `to` (forward, or back to an older commit), or delete one whose tip is still `expect`; each returns its ref change. A branch that is not where the call expects it, as the call's own transaction found it, throws `ConflictError`; anything else `updateRefs` would refuse throws `InputError` with its reason. A name is short (`main`) or a full `refs/heads/` ref, as `commit`'s `branch` is. |
| refs | `rewind(name, { expect, to, keepAs })` | Creates the branch `keepAs` at `expect` and moves `name` from `expect` to `to`, both in one transaction or neither: if either is refused it throws as `moveBranch` does (`ConflictError` where a branch is not where the call expects it, `InputError` otherwise) and nothing lands. `keepAs` must be another branch than `name`. Returns `{ kept, moved }`, the two ref changes. |
| refs | `updateRefs(moves)` | Creates, moves and deletes refs. Each move names where the ref must be now (`expect`) and lands or is refused on its own. |
| refs | `validRefName`, `fullRef` | Functions: is a name a valid ref; `main` to `refs/heads/main`. |
| history | `log(ref, { limit?, offset?, after? })` | Commits along first parents, newest first: 20 by default, at most 1,000. `after`, a commit id from an earlier page, starts the page at that commit's first parent, so a commit that lands between pages shifts none of them; `ref` is then not read, and an `after` that is no stored commit throws `NotFoundError`. `offset` skips from wherever the page starts. |
| history | `diff(from, to)` | Which paths were added, deleted or modified between two commits. It names paths; it does not compare lines. A changed path that is not UTF-8 is refused, as `filePaths` refuses it. |
| history | `readCommit(oid)`, `hasFirstParent(ref, oid, limit)` | A commit by id; whether a commit is on a ref's first-parent line within `limit` steps. |
| packs | `receive`, `send`, `have`, `peel`, `peelMany` | The pieces grove-git's `gitHttp` uses: store a pushed pack and move refs (`ReceiveResult`); build a pack for a fetch (`SendOptions`, `PackStream`). |
| packs | `bundle()`, `unbundle(stream)` | Write the whole repository as a git bundle; read one into a repository that has none of its refs. |
| upkeep | `init({ defaultBranch, readOnly? })`, `migrate()` | Create the tables and settings (safe to call again); bring an older database's tables up to date. |
| upkeep | `settings()`, `seal({ readOnly, defaultBranchOnly })` | Read the settings; make the repository read-only, drop every ref but the default branch, or both. |
| upkeep | `needsGc()`, `gc(waitMs?)` | Whether a ref that moved or was deleted, or a write that failed, may have left objects to collect; collect them. |
| upkeep | `metrics()`, `clear(first?)` | Count objects and bytes; empty the repository for good, after `first`, if given, has run with nobody else in the repository. |
| upkeep | `Admission`, `minBudget`, `worstCase` | A class and two functions: a memory budget shared by the repositories of one process. |

Errors are classes you can test with `instanceof`: `ConflictError` (a ref moved), `InputError` (a bad argument), `LimitError` and `BusyError` (over a limit, or the budget is full), `NotFoundError` (no commit at a ref `diff` or `exportFiles` was given, or at a `log` cursor), `ReadOnlyError`.

### Export timeouts

A direct caller has 30 seconds to request the first file. After each file the timer allows 30 seconds per 2 MiB, rounded up to at least one interval. A 32 MiB file allows eight minutes before the next request. Garbage collection waits for the export to release its share of the lock. Call `await files.return(undefined)` if you stop early. Closing during a read releases the lock when the read finishes or after 30 seconds, whichever comes first.

The workspace HTTP route enforces a separate 30-second limit between pulls. A reader can keep streaming a large file while it makes progress. An idle connection releases its reservation after 30 seconds.

## What it guarantees

[docs/design.md](../../docs/design.md#the-five-invariants) states five invariants, each with its tests:

1. A ref only ever points at a complete, well-formed graph: everything a commit or a push brings is checked as `git fsck --strict` checks it before a ref moves to it.
2. Every ref move is compare-and-set.
3. A crash leaves a repository that is correct as it is, or that the next start cleans up.
4. gc never deletes an object a ref reaches, or that a request under way needs.
5. Work done for untrusted input is bounded, by the budgets under Limits.

## What it needs from its host

- **A `Sql` that speaks SQLite** ([`src/sql.ts`](src/sql.ts)). The store's statements use SQLite's dialect: `WITHOUT ROWID` tables, `INSERT OR IGNORE` and `INSERT OR REPLACE`, `ON CONFLICT ... DO UPDATE`, `json_each`, `sqlite_master`, `hex()`, `substr()` and `length()` on BLOBs, the two-argument scalar `max()`, `WITH RECURSIVE` with a bound `LIMIT ?` inside it, `SELECT column1 FROM (VALUES ...)`, and up to 800 parameters in one statement. The store creates its own tables.
- **What the `Sql` must do.** `execute(sql, ...params)` returns rows as objects keyed by column, with integers as JavaScript numbers, not `bigint`. Parameters include `Uint8Array`. `transaction(fn)` runs `fn` with a handle whose statements apply all together or not at all. Transactions run one at a time. A statement outside one waits for the open one to finish, runs on its own, and is seen in the order the caller awaits it.
- **One `Repository` per database at a time.** Its lock, which keeps gc away from reads and writes, lives in memory.
- **The Rust addon** (`grove-format-napi`), built with `scripts/build-addon.sh`. A start without it fails at once.
- **A fork is the host's.** The store has no fork call: a fork is a consistent copy of the database and a new `Repository` on the copy. With SQLite, `VACUUM INTO` gives one in any journal mode (the example uses it); a copy of the file alone is safe only if nothing writes from before the copy starts until it ends, and then only in rollback-journal mode, or in WAL mode after a `PRAGMA wal_checkpoint(TRUNCATE)` that returned `busy` = 0. Committed pages not yet checkpointed are in the `-wal` file, and the checkpoint reports `busy` = 1 without failing while another connection holds a read snapshot: a copy made then is corrupt. On Rivet a repository is one actor (a workspace is grove-rivet's `workspace` actor, a repository served to git its `repo` actor), and a fork is the actor's copy-on-write fork, so nothing is copied at the time of the fork ([grove-rivet](../rivet/src/registry.ts)).

## Limits

- **Set by the host.** The `limits` of `RepositoryOptions` (`maxPushBytes`, `maxObjects`, `maxFileBytes`, `maxRefBytes`) default to `defaultLimits`: 64 MiB a push, 50,000 objects, 32 MiB a file and 1 MiB of ref commands, the values grove's Artifacts layer passes. A host that wants none passes `unlimited`, every one Infinity; a file written through `commit` is held to 32 MiB even then (`MAX_FILE_BYTES`), since `read` refuses what comes to over 64 MiB. A fifth, `maxPushInflatedBytes`, is what a push may read and inflate, 1 GiB where it is left out. A commit is held to `maxPushBytes` and `maxObjects` as a push is: it counts the objects it makes (its new files, each directory's tree, the root's tree and the commit) and refuses past `maxObjects` before it writes anything.
- **Each call's default budget** ([`src/meter.ts`](src/meter.ts); every figure and its reason in [`src/limits.ts`](src/limits.ts) and [docs/design.md](../../docs/design.md#limits)). `refs`, `peel`, `have`, `send` and `receive` take a caller's meter in its place, and `peelMany` requires one.
  - `read`, `readMany`, `readBlob`, `readTree` and `readCommit`: 64 MiB returned or walked, and 262,144 items. An object stored as a delta costs its own size, and what it is rebuilt from has a budget of its own: 1 GiB of versions in all, so a 1.5 MiB file can be read through about 680 pushes that each changed it a little, and a 30 MiB one through about 34. `read` charges the commit and every tree on the path as well as the file, so the most a file can be is 64 MiB less what that commit and those trees take; a larger file can be committed but not read back. `readMany` charges its whole call so (each path an item and an item for each of its parts, and its bytes, before anything is read; each tree once; each file), so it reads at most 64 MiB of files together.
  - `exportFiles`: its walk of the trees 1 GiB and 262,144 items (tree entries), and each file a read of its own of 64 MiB, so an export has no total of its own and holds one file at a time.
  - `commit`, `updateRefs`, `branches`, `createBranch`, `moveBranch`, `rewind`, `deleteBranch`, `refs`, `resolve`, `stat`, `list`, `filePaths`, `log`, `hasFirstParent`, `diff`, `typeOf` and `peel`: 1 GiB and 262,144 items (tree entries, commits, ids). `log` returns at most 1,000 commits whose text comes to at most 64 MiB of characters, and `diff` paths of at most 64 MiB together.
  - Every ref move (`commit`, `updateRefs`, `receive`, `unbundle`) checks what it points at with at most 64 MiB of walk state.
  - A push (`receive`, `unbundle`): 1 GiB and 262,144 items, and at most 16 MiB of delta bases kept at once; one let go is read back from the pack.
  - A fetch (`send`, `have`, `bundle`): 4 GiB, 1,048,576 items, 256 MiB of commits and tags searched, 64 MiB of walk state and 256 MiB for choosing what to send. A negotiation through grove-git's `gitHttp` is at most 8 MiB, and `have` looks at its first 256 distinct ids.
  - `gc` and `seal` hold at most 256 MiB of walk state and 256 MiB of pending changes. `init`, `migrate`, `settings`, `needsGc`, `metrics` and `clear` are not metered.
- **Paths and names.** A path and a ref name are at most 4,096 bytes. A path that `commit` writes has no empty, `.` or `..` part, no NUL, and no part git would take for `.git`. A read splits its path at `/`, ignores empty parts, and looks each part up by name, so `a//b` reads `a/b`.
- A commit's committer is its author unless `committer` is given, and the default author is `grove <grove@localhost>`. A name or an email cannot hold `<`, `>`, a newline or NUL. Its time, for both, is when the commit is made, after any wait for memory or another write and once its trees are edited, in whole seconds, UTC, unless `time: { seconds, offset? }` is given: whole seconds from 0 to 2^53 − 1 since 1970 and whole minutes east of UTC from −5999 to 5999 (`+9959`), so the same input on the same tip makes the same commit id.
- gc frees pages inside the database; the file does not shrink until the host runs SQLite's `VACUUM`.
- Every limit and its reason: [docs/design.md](../../docs/design.md#limits). Measurements of the store used as a workspace: [docs/perf.md](../../docs/perf.md).

## What it does not do

- No merge. A branch moves only to a commit made on top of where it is, or to a commit a caller names.
- No import from a remote URL. Data comes in by a push, a bundle or `commit`.
- No shallow clone or fetch.
- No submodules from `commit`: a change's `mode` is `100644` (a file), `100755` (an executable) or `120000` (a symbolic link, whose content is its target). A change without one keeps an executable executable and writes anything else, a link among them, as `100644`. The store does not look at where a link points; a link named as git takes `.gitmodules` or `.gitattributes` is refused, as a push of one is.
- No line-by-line diff, and no deltas of its own: a fetch sends again the deltas a push brought, and sends everything else whole.
