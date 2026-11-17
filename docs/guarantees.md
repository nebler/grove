# What grove promises

2026-11-17. What `grove-store` (the primitive) and `grove-artifacts` (Cloudflare Artifacts' rules)
guarantee to whoever hosts them, and the tests that prove each. Tests named `e2e:` are checks in
[`scripts/e2e.sh`](../scripts/e2e.sh) (real git and curl against the running self-hosted instance);
`unit:` are in `packages/*/test/` (`pnpm check`); `orange:` are in OpenOrange's
`tests/artifacts/artifacts.test.ts` (real git against `orange dev`) or, where named so, its
`bindings/artifacts/binding.test.ts`.

What the store relies on from its host is written in `Sql`'s doc comment (`packages/store/src/sql.ts`):
a transaction applies all or nothing, transactions run one at a time, and a statement outside a
transaction never runs inside one. RivetKit's `db.transaction` and OpenOrange's `storage.transaction`
both keep it; the tests' in-memory SQLite keeps it the same way.

## 1. A ref only ever points at a whole, well-formed graph of the right types

Every object a ref reaches exists, is of the type whatever names it says (a commit's tree is a
tree and its parents commits, a tree's entries trees or blobs, a submodule's commit another
repository's, a tag's object the type the tag says), and every commit, tree and tag in it passes
the checks `git fsck --strict` makes: a commit's tree line first and once, then its parent lines,
then one author and a committer of git's form; a tag's object, type and name lines; a tree's entries
sorted, no name twice, git's modes, no `.`, `..`, `.git` (in its HFS+ and NTFS spellings) or `/`, and
no `.gitmodules` or `.gitattributes` that is a symlink or not a file. A branch names a commit.
Where git only notes a problem (an odd file mode other than `100664`), grove refuses it: never less
strict than git. Not checked: what a `.gitmodules` or `.gitattributes` file says.

How: every new object enters a quarantine table (an insert trigger). Before any ref moves, in the
same transaction, the store walks what the new target reaches through quarantined objects, checking
each commit, tree and tag (`format/fsck.ts`) and the type of each link, and releases them only if
nothing is missing, mistyped or malformed; an object out of quarantine is known whole, so the walk
stops there. Pushes, `updateRefs`, the file API's `commit`, a copy's last page and `keepOnly` all move
refs through one function. Before gc deletes anything, every object it will delete goes back into
quarantine in its first delete transaction, so a gc stopped half-way never leaves an object that
counts as whole without the objects it names. gc never deletes what a ref needs: see 8.

- unit: "agrees with git on 50 commits, tags and trees, well formed and not" (each judged by `git fsck --strict` too)
- e2e: "a commit with two tree lines (git reads the first, a missing one): refused as malformed, no branch"
- e2e: "a branch at a commit whose tree is missing: refused, no branch"
- e2e: "a whole commit whose parent is that refused one: refused too (the parent stayed in quarantine)"
- e2e: "a branch at a blob: refused"
- e2e: "after the hostile pushes the repo still clones and fscks"
- Not tested: gc stopped between its delete batches (no hook stops it there; the order is argued in `gc.ts`).

## 2. Hostile input is bounded before it is trusted, and refused unread when the caller isn't allowed

- A push's body is held up to its limit (64 MiB), a fetch's up to 8 MiB; each again after gunzip.
  Past its limit a push's body is read and dropped up to twice the limit (so git shows our error),
  then left unread. In OpenOrange the git route streams the body to the repo object unread, so the
  same bounds hold there.
- Every inflate of a pack entry is bounded by the size its header claims, and that size by the
  per-file limit (32 MiB) before anything is allocated; a delta's result size is checked the same way.
  What a pack holds at once as delta bases is bounded by 256 MiB; what it inflates to in all (its
  objects and deltas) by 1 GiB, which bounds a push's CPU.
- Deltas are resolved in linear time whatever their order in the pack: each waits on its base and is
  resolved right after it.
- The limits (64 MiB, 50,000 objects, 32 MiB a file) are checked before the first object is stored.
- The token is checked before a body is read; a read token's push is refused (403) before it. In
  OpenOrange the git route accepts only git's three requests and checks the token and its write
  scope before it reads a byte of the body.
- The front door makes nothing for a request: an unknown namespace or repo answers 404.

- e2e: "a blob whose header says 1 byte and whose stream makes 3 GiB: refused unread"
- e2e: "10 delta bases of 30 MiB (300 MiB to hold at once) from a 300 KiB pack: refused at 256 MiB"
- e2e: "100 of them (3 GB of objects from a 3 MiB pack): refused before resolving, at 1 GiB inflated in all"
- e2e: "8,000 ref-deltas sent last first: resolved in linear time (as fast as in order, within 1.5x)"
- e2e: "a fetch body that gunzips to 3 GiB, sent with a read token: 413"
- e2e: "the server stayed up, and its peak memory grew by under 700 MiB"
- e2e: "a file over 32 MiB…", "a push over 64 MiB…", "a push of 50,002 objects: refused with git's unpack error, no branch"
- e2e: "read token: clone works, push refused with 403"; "no token: refused with 401"
- e2e: "an anonymous request for a namespace nobody made: 404, and no namespace is made"
- orange: "refuses a read token's push, and a path that isn't git's, before reading the body"; "a fetch body over 8 MiB: 413"
- unit: "300 mutated packs: each is read or refused with an Error, under the limits"; "refuses a header over the per-file limit before inflating anything"

## 3. Every ref move is compare-and-set, on a name git accepts

A move names where the ref must be (`expect`, null for "doesn't exist"); it lands only if the ref
is still there, checked inside the transaction that moves it. Pushes, `updateRefs`, `commit`
(`expect` optional) and a copy's refs all go through it; in one call each move lands or is refused
on its own. A name must pass git's `check-ref-format` (every component, not only the last), and a
new ref can't sit where another ref's directory is, or under another ref (`a` and `a/b`); deletions
in a call go first, so one call can replace `a` with `a/b`.

- e2e: "the loser was refused by the server's compare-and-set", "exactly one push wins", "the branch is the winner's commit"
- e2e: "commit with a stale expect: conflict"; "updateRefs with a stale expect moves nothing"
- e2e: "ref names git refuses (a.lock/b, x..y), and a branch under an existing one (main/child): refused"
- unit: "refuses a commit onto a branch that moved, and leaves the branch alone"; "creates, moves and deletes branches by compare-and-set, all or each"

## 4. Lifecycle operations are serialized per repo incarnation, have an operation ID, and a retry only resumes the same operation

- A repo's incarnation is a random id, never reused. Hosts address the repo's database by it (Rivet:
  actor key `[namespace, id]`; OpenOrange: object `<namespace>/<id>`), and tokens belong to it. A
  repo handle (OpenOrange's `get`) acts only on the incarnation it was read as.
- Making a repo (create, fork, a fork's copy) is an operation recorded before the host does anything:
  its own id, everything the caller asked for (source incarnation, read-only, default-branch-only,
  description, default branch) and a lease its runner renews. Every step is conditional on the
  operation and the lease. A retry takes the operation over only when it asks for the same thing
  (compared field by field) and the lease has lapsed (or the host restarted, ending every runner),
  and goes on with what was recorded.
- A delete never overtakes a make whose runner holds its lease (FORK_IN_PROGRESS). It turns the row
  into a tombstone by id first, so the name is free at once and a late destroy can only reach the
  incarnation it was for. A runner that finds its make taken over by a delete destroys what it made.
- A host's "already exists" from its fork is accepted only because nothing but this operation uses
  the new incarnation's key.

- unit: "a delete paused in the host can't destroy a repo made later under the same name"
- unit: "a delete can't overtake a make under way; the make finishes whole"
- unit: "a runner that lost its make to a delete changes nothing, and destroys what it made"
- unit: "a retry resumes only the same request, with what was recorded"
- unit: "a make whose runner died is FORK_IN_PROGRESS until its lease lapses, then its retry resumes it"
- unit and e2e: "two forks onto one name at once: one wins, the other FORK_IN_PROGRESS (10303)"
- e2e: "a fork into a deleted repo's name has the source's history; the old token stays refused"
- orange: "a fork into a deleted repo's name gets the source's history, not an empty repo"; "a handle read before a delete acts on nothing made later under its name"

## 5. A crash or failure at the steps below leaves a state that recovery finishes or clears

Each row is a step that writes; a crash or a thrown error right after it leaves what the second
column says.

| Stopped after | Left on disk | Recovery | Test |
|---|---|---|---|
| a push's first object batch (killed) | objects in quarantine; the `pushStarted` mark | `needsGc` on the next start turns the mark into the `gcNeeded` mark, and the host schedules gc (Rivet: actor schedule; OpenOrange: durable alarm); a crash before it schedules leaves `gcNeeded`, and the next start asks again | unit: "a push killed between its objects and its refs…"; e2e: the "crash: the server is SIGKILLed in the middle of a push" section |
| a push's objects, then an error before or in its ref move | objects in quarantine | the push's end records `gcNeeded` and clears its mark in one transaction (if that fails, the mark stays: the row above) | unit: "a push that throws between its objects and its refs…" |
| a push refused, or landed with objects no ref reaches | objects in quarantine; `gcNeeded` | the host schedules gc after the push | e2e: "a push that lands but brings an object no ref reaches schedules a gc"; orange: "collects what a refused push stored, on an alarm that survives a restart" |
| a branch deleted, or moved off its history | `gcNeeded`, in the move's transaction | the host schedules gc | unit: "keepOnly: …gc deletes it…" |
| a create or fork's record | the row with its operation | the caller's retry of the same request resumes it; a delete clears it | unit: "finishes a create a crash interrupted when it is retried"; "a make whose runner died…" |
| a fork that became a copy, some pages in | the row in `copying`, the copy's cursor | the retry resumes the copy where its last page landed | unit: "copies a repository page by page into an empty one, and resumes after a stop" |
| a delete's tombstone | the tombstone | the next start finishes it (Rivet: namespace wake; OpenOrange: the binding's first call) | unit: "deletes a repo and its tokens; false for none; a restart finishes an interrupted delete" |
| a gc delete batch | some dead objects deleted, the rest in quarantine; `gcNeeded` | the next gc deletes the rest and clears the mark | not tested (see 1) |

Not covered: a crash inside the host's own fork or destroy (Rivet's, OpenOrange's runner's) is the
host's to make atomic; the e2e "after a control plane restart the fork's branch is unchanged" checks
Rivet's.

## 6. A copy never publishes refs to objects it didn't copy

The first page captures the source's refs and pins them in the same transaction (a pin is what gc
keeps, see 8); until the pin expires (10 minutes after its last page), the source's gc keeps what
the captured refs reach, so the pages that follow can't miss an object those refs need. A page is
at most 4 MiB, its framing included, or one row and its framing when that row alone is larger: one
transaction on the copy. The refs land last, in one transaction, each only on a whole graph (1); a
gap (a pin that expired between pages) lands nothing, and the copy starts over from a new refs page.
A copy resumes only from the source it began with.

- unit: "keeps what the captured refs reach when the source's gc runs mid-copy, and resumes only from its own source"
- unit: "starts over when its session expires between pages, and still lands only whole graphs"
- unit: "holds a page to PAGE_BYTES, or one row larger than that, framing included"
- e2e: "a fork chain 18 deep: 1-16 Rivet forks, 17 a copy, 18 a fork of the copy"; "all 18 clone the source's HEAD and pass git fsck --strict"

## 7. Read-only means read-only, in both places

A repo created or forked read-only has it in its namespace row (tokens get no write access) and in
the repository's own settings (every write refuses: push, `commit`, `updateRefs`).

- e2e: "a repo created read-only refuses the file API's commit and a push (403)"; "readOnly fork: clone works, push refused with 403"
- orange: "a repo created read-only refuses pushes"
- unit: "refuses every write when read-only"

## 8. Readers get what refs reach, all of it, and nothing else

- A fetch may want only what a ref names, what an annotated tag there points at, or a commit in their
  history; anything else answers git's `ERR upload-pack: not our ref`. The by-id reads (`readCommit`,
  `readTree`, `readBlob`, a commit id as the `ref` of `read`, `log` or `diff`) see only objects out
  of quarantine. So a refused push's objects are never served, and a fork that keeps only its default
  branch (`keepOnly`) serves nothing of the branches it dropped: they go back into quarantine before
  their refs go, and its gc (scheduled within a second) deletes them. A branch deleted in the same
  repo stays readable by id, to holders of that repo's tokens, until gc.
- gc never deletes what a ref or a reader needs. A fetch pins its wants, checked and pinned in one
  transaction, until its pack is sent; the pin lasts 10 minutes and is renewed as the pack streams,
  so only a client that stalls for over 7 minutes, or a stream dropped unread, lets it lapse. A copy
  pins its captured refs. gc reads the generation (advanced in the transaction of every ref move and every new pin)
  before marking, and again inside every delete transaction; one that finds it changed deletes
  nothing. Since transactions run one at a time, no ref move or pin can land between gc's check and
  its delete. That rests only on `Sql`'s contract, not on the order a host runs other statements in.
- Names in a tree are bytes: a file-API commit rewrites the paths it doesn't touch byte for byte,
  UTF-8 or not.
- The file API's commit refuses an author or email holding `<`, `>`, a newline or NUL, and a message
  holding NUL, before anything is written; a host's commit and updateRefs calls are type-checked
  (`commitInput`, `refMoves`) before they reach the store.

- unit: "a fetch planned before its branch is deleted and gc runs still sends its whole pack"
- unit: "refuses wants and by-id reads of what no ref reaches: a refused push's objects"
- unit: "keepOnly: a fork's dropped branch can't be read by id or fetched; gc deletes it and frees the kept one"
- unit: "gc gives up when a ref moves while it marks, and deletes nothing the move needs"
- e2e: "the refused commit can't be fetched by id, or read through the file API"
- e2e: "defaultBranchOnly: the dropped branch's commit can't be read by id or fetched from the fork"
- e2e: "the name's byte (ff) and content are as pushed, and the commit passes git fsck --strict"
- e2e: "an author with a newline, and a content that is a number: INVALID_INPUT, nothing moves"

## 9. Errors reach the caller with Cloudflare's codes

Store errors map by meaning (`toArtifactsError`): a limit or bad input is INVALID_INPUT, a missing
ref or commit NOT_FOUND, anything else INTERNAL_ERROR. Rivet's actions send the code and its number
(`metadata.code`). OpenOrange's binding rejects with an `ArtifactsError` whatever fails, its objects
and their transport included, and an object whose start failed starts again on its next call.

- e2e: "numeric codes: ALREADY_EXISTS 10201, NOT_FOUND 10200, INVALID_TTL 10103, INVALID_INPUT 10100"
- orange (binding.test.ts): "an unexpected failure reaches the Worker as ArtifactsError INTERNAL_ERROR"; "an object whose start failed answers INTERNAL_ERROR, and starts again on the next call"
