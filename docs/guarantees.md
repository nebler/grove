# What grove promises

2026-11-17 (fourth pass). What `grove-store` (the primitive) and `grove-artifacts` (Cloudflare Artifacts' rules)
guarantee to whoever hosts them, and the tests that prove each. Tests named `e2e:` are checks in
[`scripts/e2e.sh`](../scripts/e2e.sh) (real git and curl against the running self-hosted instance);
`unit:` are in `packages/*/test/` (`pnpm check`); `orange:` are in OpenOrange's
`tests/artifacts/artifacts.test.ts` (real git against `orange dev`) or, where named so, its
`bindings/artifacts/binding.test.ts` and `route.test.ts`.

What the store relies on from its host is written in `Sql`'s doc comment (`packages/store/src/sql.ts`):
a transaction applies all or nothing, transactions run one at a time, and a statement outside a
transaction never runs inside one. RivetKit's `db.transaction` and OpenOrange's `storage.transaction`
both keep it; the tests' in-memory SQLite keeps it the same way.

## 1. A ref only ever points at a whole, well-formed graph of the right types

Every object a ref reaches exists, is of the type whatever names it says (a commit's tree is a
tree and its parents commits, a tree's entries trees or blobs, a submodule's commit another
repository's, a tag's object the type the tag says), and every commit, tree and tag in it passes
the checks `git fsck --strict` makes, as `receive.fsckObjects` runs them: a commit's tree line first
and once, then its parent lines, then one author and a committer of git's form; a tag's object,
type and name lines; a tree's entries sorted, no name twice, git's modes, names of at most 4,096
bytes, no `.`, `..` or `/`, nothing git reads as `.git` (git's own HFS+ and NTFS rules, ported byte
for byte: case, ignored code points, trailing dots and spaces, `:` streams, the short names `git~1`,
`gi7eba~1`, `gi7e~123`), and no `.gitmodules` that is a symlink or not a file. What a
`.gitmodules` says is checked as git checks it (its config read as git reads it): no submodule
name with a `..` component, no URL or path that is an option (`-…`), no URL with a newline or
escaping its root with `../`, no URL git can't normalize, no `update = !command`; and a
`.gitattributes` line under 2,048 bytes. A branch names a commit. Where git only notes a problem,
grove refuses it: an odd file mode other than `100664`, a `.gitattributes` that is a symlink or
not a file, and a `.gitmodules` that starts with a BOM (git reads it through a `char`, which is
signed on x86 and Apple's arm64, where it then reads nothing more of it) or holds a NUL. So grove is
never less strict than git 2.50's `fsck --strict`, which the tests below use as the judge. Not
checked: the depth git's receive-pack stops walking trees at (`core.maxTreeDepth`, 2,048), which
is its connectivity walk's limit, not fsck's.

How: every new object enters a quarantine table (an insert trigger). Before any ref moves, in the
same transaction, the store walks what the new target reaches through quarantined objects, checking
each commit, tree and tag (`format/fsck.ts`) and the type of each link, then reads each blob a new
tree names `.gitmodules` or `.gitattributes`, new or not, and checks it as each of those names it
has (`format/gitmodules.ts`: one blob can be both), and releases them only if nothing is missing,
mistyped or malformed; an object out of quarantine is known whole, so the walk stops there.
Pushes, `updateRefs`, the file API's `commit`, a copy's last step and a fork's `seal` all move refs
through one function; a copy's last step first walks each captured ref the same way and releases
what it found whole a batch at a time (6). Before gc deletes anything, every object it will delete
goes back into quarantine, so a gc stopped half-way never leaves an object that counts as whole
without the objects it names. gc never deletes what a ref needs: see 8.

- unit: "agrees with git on 50 commits, tags and trees, well formed and not" (each judged by `git fsck --strict` too)
- unit: "agrees with git on every spelling of .git, .gitmodules and .gitattributes, and on what the last two say" (89 trees, `git fsck --strict` the judge)
- e2e: "a submodule named ../../hooks: git refuses the push (gitmodulesName), grove too; no branch" (git with `receive.fsckObjects` beside it)
- e2e: "a file-API commit of a .gitmodules whose url is an option: INVALID_INPUT, nothing moves"
- unit: "the same blob as .gitmodules and .gitattributes, …: git refuses it, and so do a push and a commit" (in one tree, and either name at the root with the other below; `git fsck --strict` the judge)
- unit: "a blob stored before as a plain file, then named .gitmodules: git refuses it, and so do a push and a commit"
- e2e: "the same blob as .gitmodules and as sub/.gitattributes: git refuses the push (gitmodulesName), grove too; no branch"
- e2e: "a blob committed as a plain file, then as .gitmodules: the second commit is refused, the branch stays"
- e2e: "a commit with two tree lines (git reads the first, a missing one): refused as malformed, no branch"
- e2e: "a branch at a commit whose tree is missing: refused, no branch"
- e2e: "a whole commit whose parent is that refused one: refused too (the parent stayed in quarantine)"
- e2e: "a branch at a blob: refused"
- e2e: "after the hostile pushes the repo still clones and fscks"
- Not tested: gc stopped between its steps (no hook stops it there; the order is argued in `gc.ts`).

## 2. Hostile input is bounded before it is trusted, and refused unread when the caller isn't allowed

- A push's body is held up to its limit (64 MiB), a fetch's up to 8 MiB; each again after gunzip.
  Past its limit a push's body is read and dropped up to twice the limit (so git shows our error),
  then left unread. A body that isn't gzip though it says so is a 400. In OpenOrange, RivetKit's
  actor fetch reads a request body whole before the repo object gets it, so the git route holds at
  most one byte past the same limit, drops a push's body past it up to twice the limit, leaves the
  rest unread, and forwards what it held.
- Every inflate of a pack entry is bounded by the size its header claims, and that size by the
  per-file limit (32 MiB) before anything is allocated; a delta's result size is checked the same way.
  What a pack holds at once as delta bases is bounded by 256 MiB; what it inflates to in all (its
  objects and deltas) by 1 GiB, which bounds a push's CPU.
- Deltas are resolved in linear time whatever their order in the pack: each waits on its base and is
  resolved right after it.
- The limits (64 MiB, 50,000 objects, 32 MiB a file) are checked before the first object is stored.
  A pack with bytes between its last entry and its trailer is refused, as git's index-pack does,
  and a pkt-line's length must be four hex digits.
- A fetch's negotiation reads at most its first 256 distinct `have` lines (the rest are ignored, as
  if never sent: the client only gets a larger pack), looks each up by id alone, never reading an
  object, and acknowledges only commits a ref reaches. Its pack is read 8 MiB of stored objects at a
  time, whatever their count. So a read token's fetch holds little whatever the repository holds.
- The file API's work is bounded by what it touches, not by how many paths a tree expands to (a
  valid tree can name one subtree under two names at every level: 31 trees, 2^30 paths). A commit
  opens only the trees on its changed paths and keeps every other subtree by id; a diff skips
  subtrees both sides share and stops with INVALID_INPUT after visiting 250,000 tree entries. A
  commit's check that no path is both a file and a directory sorts its paths once and compares
  neighbours, never every pair.
- The token is checked before a body is read; a read token's push is refused (403) before it. In
  OpenOrange the git route accepts only git's three requests and checks the token and its write
  scope before it reads a byte of the body.
- The front door makes nothing for a request: an unknown namespace or repo answers 404.

- e2e: "a blob whose header says 1 byte and whose stream makes 3 GiB: refused unread"
- e2e: "10 delta bases of 30 MiB (300 MiB to hold at once) from a 300 KiB pack: refused at 256 MiB"
- e2e: "100 of them (3 GB of objects from a 3 MiB pack): refused before resolving, at 1 GiB inflated in all"
- e2e: "8,000 ref-deltas sent last first: resolved in linear time (as fast as in order, within 1.5x)"
- e2e: "a fetch body that gunzips to 3 GiB, sent with a read token: 413"
- e2e: "a body that isn't gzip: 400, for a fetch and a push"; unit: "answers a body that isn't gzip with 400, for a fetch and a push"
- unit: "finds a path written as a file and a directory among 200,000 others without comparing every pair" (under 3 s; pairwise it took minutes)
- orange: "a git body of 4 GiB sent as fast as it goes is answered within grove's bounds, never held whole" (a push answered, and a fetch 413, each after under 1 GiB was sent)
- e2e: "the server stayed up, and its peak memory grew by under 700 MiB"
- e2e: "a read token's fetch whose haves name 100 MiB of blobs: nothing acknowledged, and grove's peak grew by under 64 MiB"
- e2e: "a have past the first 256 is ignored (a real commit of main, sent last: NAK)"
- e2e: "the same commit as the only have: acknowledged, and the 100 MiB pack it gets grows grove's peak by under 64 MiB"
- e2e: "a file-API commit beside it rewrites only the root, and its diff is the one file"; "a diff that would list 2^30 paths: INVALID_INPUT at 250,000 entries, at once (all three under 10 s)"
- e2e: "a pack with bytes after its last entry: refused, as git's index-pack does, no branch"; "a pkt-line length of 00zz: git's ERR, not read as a flush"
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
  repo handle (OpenOrange's `get`) acts only on the incarnation it was read as. Issuing a token
  deletes the repo's tokens that expired or were revoked over 30 days ago, so the table doesn't grow
  with every token issued.
- Making a repo (create, fork, a fork's copy) is an operation recorded before the host does anything:
  its own id, everything the caller asked for (source incarnation, read-only, default-branch-only,
  description, default branch) and a lease its runner renews (every 20 s while the host forks or
  copies; a renewal that fails doesn't fail the make, whose `finish` checks the lease). Every step in
  the namespace is conditional on the operation and the lease. While the lease holds, any other
  request for the name is refused (ALREADY_EXISTS, or FORK_IN_PROGRESS for a fork). Once it has
  lapsed (the make failed, or its runner died; on Rivet also when the namespace actor restarts,
  ending every runner), the make holds no name: `get` answers NOT_FOUND and `list` leaves it out; a
  retry that asks for the same thing (compared field by field) takes the operation over and goes on
  with what was recorded; any other create or fork of the name replaces it, turning the old
  incarnation into a tombstone its runner destroys; a delete clears it.
- Each runner gets a fence: a number larger than any the namespace gave before. Every write the
  host makes on a fork or copy (each copy page, the fork's policy) carries it and lands only if no
  larger fence has landed on that repo, checked in the write's own transaction; the last one
  (`seal`) retires its fence too. So a runner overtaken by a retry writes nothing once the retry has
  written, before or after it finished. A create's only write fills in settings a new database
  lacks, so a late one changes nothing.
- A delete never overtakes a make whose runner holds its lease (FORK_IN_PROGRESS). It turns the row
  into a tombstone by id first, so the name is free at once and a late destroy can only reach the
  incarnation it was for. A runner that finds its make taken over by a delete destroys what it made.
- A host's "already exists" from its fork is accepted only because nothing but this operation uses
  the new incarnation's key; the fork's policy is applied (fenced) after it either way.
- Not covered: a fork the host completes after its runner died and a delete destroyed the
  incarnation (the host's own fork, see 5).

- unit: "a delete paused in the host can't destroy a repo made later under the same name"
- unit: "a delete can't overtake a make under way; the make finishes whole"
- unit: "a runner that lost its make to a delete changes nothing, and destroys what it made"
- unit: "a retry resumes only the same request, with what was recorded"
- unit: "a failed make holds no name: get and list don't show it, another request replaces it, and a fork whose source is gone leaves the name free"
- unit: "a make whose runner holds its lease refuses other requests for the name"
- unit: "a renewal that fails once doesn't fail a make whose lease is still held"
- unit: "a make whose runner died is FORK_IN_PROGRESS until its lease lapses, then its retry resumes it"
- unit: "a runner overtaken while its fork waits to apply its policy writes nothing after the retry finished" (a branch made after the retry stays)
- unit: "a stale copy runner's pages and policy land nothing once a later runner has written"
- unit: "a fork the host takes longer than a lease over keeps its lease: a delete meanwhile is FORK_IN_PROGRESS"
- unit and e2e: "two forks onto one name at once: one wins, the other FORK_IN_PROGRESS (10303)"
- e2e: "a fork into a deleted repo's name has the source's history; the old token stays refused"
- orange: "a fork into a deleted repo's name gets the source's history, not an empty repo"; "a handle read before a delete acts on nothing made later under its name" (its `fork()` and `createToken()` both NOT_FOUND, and the fork made nothing)
- orange: "creates and gets of one name at once: one create wins, the rest ALREADY_EXISTS, nothing fails"
- unit: "deletes a repo's tokens that ended over 30 days ago when it issues one"

## 5. A crash or failure at the steps below leaves a state that recovery finishes or clears

Each row is a step that writes; a crash or a thrown error right after it leaves what the second
column says.

| Stopped after | Left on disk | Recovery | Test |
|---|---|---|---|
| a push's first object batch (killed) | objects in quarantine; the `pushStarted` mark | `needsGc` on the next start turns the mark into the `gcNeeded` mark, and the host schedules gc (Rivet: actor schedule; OpenOrange: durable alarm); a crash before it schedules leaves `gcNeeded`, and the next start asks again | unit: "a push killed between its objects and its refs…"; e2e: the "crash: the server is SIGKILLed in the middle of a push" section |
| a push's objects, then an error before or in its ref move | objects in quarantine | the push's end records `gcNeeded` and clears its mark in one transaction (if that fails, the mark stays: the row above) | unit: "a push that throws between its objects and its refs…" |
| a push refused, or landed with objects no ref reaches | objects in quarantine; `gcNeeded` | the host schedules gc after the push | e2e: "a push that lands but brings an object no ref reaches schedules a gc"; orange: "collects what a refused push stored, on an alarm that survives a restart" |
| a branch deleted, or moved off its history | `gcNeeded`, in the move's transaction | the host schedules gc | unit: "seal with defaultBranchOnly: …gc deletes only the dropped" |
| a create or fork's record | the row with its operation | once its lease lapses: the caller's retry of the same request resumes it; any other create or fork of the name replaces it (the old incarnation tombstoned and destroyed); a delete clears it | unit: "finishes a create a crash interrupted when it is retried"; "a make whose runner died…"; "a failed make holds no name…" |
| a fork that became a copy, some pages in | the row in `copying`, the copy's cursor | the retry resumes the copy where its last page landed | unit: "copies a repository page by page into an empty one, and resumes after a stop" |
| a copy's last step, some of its release batches | objects found whole out of quarantine, the rest in it; no ref yet | the retry walks again (stopping at what was released) and releases the rest, then lands the refs | unit: "a copy's last page, a seal that drops a branch…" (the batches); not stopped between them |
| a fork's `seal`, its first step (fenced: the refs it drops, the source's pins gone, a `sealGc` mark if it dropped any, `gcNeeded` if anything is left in quarantine) | the fork without those refs, the mark | the retry seals again with its own fence: nothing more to drop, and the mark makes it run the gc | unit: "a seal stopped after it dropped the other refs: its retry still deletes what they reached"; "a runner overtaken while its fork waits to apply its policy…" |
| a fork's `seal`, some of its gc steps | as a gc step (below), each fenced; the mark | the retry's seal runs its gc again | unit: "a copy's last page, a seal that drops a branch…" (the batches) |
| a fork's `seal`, its last step (fenced: its settings, the mark cleared, its fence retired) | the fork, ready to finish | a retry seals again with its own, larger fence; a late repeat by the runner that sealed is refused (FencedError) | unit: "a runner overtaken while its fork waits to apply its policy…" |
| a delete's tombstone | the tombstone | the next start finishes it (Rivet: namespace wake; OpenOrange: the binding's next call, beside it), each tombstone on its own: one whose destroy fails again doesn't stop the others | unit: "deletes a repo and its tokens; false for none; a restart finishes an interrupted delete"; orange (binding.test.ts): "a delete whose destroy keeps failing blocks no call…" |
| a gc step (dead objects back into quarantine, what a ref reaches out of it, or a delete batch; each at most 2,000 objects) | some steps done: the dead in quarantine before any is deleted; `gcNeeded` | the next gc marks again and does the rest, then clears the mark | not stopped between steps (see 1); unit: "a copy's last page, a seal that drops a branch…" (the batches) |

Not covered: a crash inside the host's own fork or destroy (Rivet's, OpenOrange's runner's) is the
host's to make atomic; the e2e "after a control plane restart the fork's branch is unchanged" checks
Rivet's.

## 6. A copy never publishes refs to objects it didn't copy, and no step of it is a transaction of everything

The first page captures the source's refs and pins them in the same transaction (a pin is what gc
keeps, see 8); until the pin expires (10 minutes after its last page), the source's gc keeps what
the captured refs reach, so the pages that follow can't miss an object those refs need. A page is
at most 4 MiB, its framing included, or one row and its framing when that row alone is larger: one
transaction on the copy. An object row lands only under its own hash (a delta row is sent as it
is, and git's index-pack checks what it makes). Last, each captured ref's graph is
walked and checked (1) and what it found whole is released at most 2,000 objects a transaction
(each changes at most a 4 KiB page of the quarantine table and one of its index, so 16 MiB, far
under Rivet's 128 MiB), then the refs land in one transaction; a gap (a pin that expired between pages)
lands no ref, and the copy starts over from a new refs page. What the copy holds that no captured
ref reaches (the source's dead objects) stays in quarantine, unreadable, with `gcNeeded` set. A copy
resumes only from the source it began with, and each write lands only with its runner's fence (4).
gc and `seal` keep the same bound: no transaction moves or deletes more than 2,000 objects.

- unit: "keeps what the captured refs reach when the source's gc runs mid-copy, and resumes only from its own source"
- unit: "starts over when its session expires between pages, and still lands only whole graphs"
- unit: "holds a page to PAGE_BYTES, or one row larger than that, framing included"
- unit: "a copy page whose row isn't the object it claims lands nothing"
- unit: "a copy holds the source's dead objects unreadable and marked for gc, which deletes them"
- unit: "a copy's last page, a seal that drops a branch of 12000 files, and the gc of one: at most MOVE_ROWS rows a transaction" (each step changes over 6,000 rows in all, no transaction over 2,010)
- e2e: "a fork chain 18 deep: 1-16 Rivet forks, 17 a copy, 18 a fork of the copy"; "all 18 clone the source's HEAD and pass git fsck --strict"

## 7. Read-only means read-only, in both places

A repo created or forked read-only has it in its namespace row (tokens get no write access) and in
the repository's own settings (every write refuses: push, `commit`, `updateRefs`). A repository
emptied in place (`clear`, OpenOrange's delete) is read-only from then on, and a push checks that
again in the transaction that moves its refs, so one under way when it was emptied lands no ref.

- e2e: "a repo created read-only refuses the file API's commit and a push (403)"; "readOnly fork: clone works, push refused with 403"
- orange: "a repo created read-only refuses pushes"
- unit: "refuses every write when read-only"
- unit: "empties the database for a host that can't destroy it, and a push under way then lands no ref"

## 8. Readers get what refs reach, all of it, and nothing else

- A fetch may want only what a ref names, what an annotated tag there points at, or a commit in their
  history; anything else answers git's `ERR upload-pack: not our ref`. Its `have` lines are
  acknowledged only for commits a ref reaches (2). The by-id reads (`readCommit`, `readTree`,
  `readBlob`, a commit id as the `ref` of `read`, `log` or `diff`) see only objects out of
  quarantine, and so do a thin pack's delta bases. So a refused push's objects are never served,
  nor used as a base. A fork that keeps only its default branch holds nothing of the branches it
  dropped: its `seal` drops their refs and the source's pins (a fork's readers are the source's),
  then deletes what only those refs reached, before the fork is ready, so no read, ref move or
  push can name it. What the kept branch reaches reads by id at once. A branch deleted in the same
  repo stays readable by id, to holders of that repo's tokens, until a gc after no read under way
  pins it. `ls-refs` peels a tag of a tag to what it finally names, as git does (up to 100 tags deep).
- gc never deletes what a ref or a reader needs, nor a push's or a copy's own objects. A fetch pins its
  wants, checked and pinned in one transaction, and the annotated tags it follows (include-tag),
  read and pinned in one transaction, until its pack is sent; the pin lasts 10 minutes and is renewed as the pack streams,
  so only a client that stalls for over 7 minutes, or a stream dropped unread, lets it lapse. A copy
  pins its captured refs. gc reads the generation (advanced in the transaction of every ref move and every new pin)
  before marking, and again inside every delete transaction; one that finds it changed deletes
  nothing. Since transactions run one at a time, no ref move or pin can land between gc's check and
  its delete. That rests only on `Sql`'s contract, not on the order a host runs other statements in.
  Each of gc's transactions also changes nothing while a push or a copy is under way (their new
  objects have no ref yet); one that begins after it stores its objects after it. What only a pin
  keeps, gc leaves as it is (it doesn't take it out of quarantine), and it leaves the `gcNeeded`
  mark set, so the gc after the read collects it. A push can still fail on gc in one case: git's
  push over HTTP reads the refs, then sends its pack in a second request, leaving out what those
  refs reached; if a branch was deleted and a gc collected it (10 minutes after the delete at the
  soonest) between the two, the push is refused as missing that commit, and git's retry sends it.
- Names in a tree are bytes: a file-API commit keeps the paths it doesn't touch byte for byte,
  UTF-8 or not (the subtrees it doesn't open keep their ids). A path named `__proto__` or
  `constructor` is a path like any other, and so is an option named so: an unknown option. A
  commit's `changes` may also be a list of `[path, content]` pairs: RivetKit's CBOR (cbor-x) loses
  an object key named `__proto__` before grove sees it, but no transport loses a pair.
- The file API's commit refuses an author or email holding `<`, `>`, a newline or NUL, and a message
  holding NUL, before anything is written; a host's commit and updateRefs calls are type-checked
  (`commitInput`, `refMoves`) before they reach the store.

- unit: "a fetch planned before its branch is deleted and gc runs still sends its whole pack"
- unit: "a fetch planned with include-tag before its tag is deleted and gc runs still sends the tag"
- unit: "a push that begins while gc marks lands whole: gc deletes nothing while it is under way"
- unit: "refuses wants and by-id reads of what no ref reaches: a refused push's objects"
- unit: "seal with defaultBranchOnly: the dropped branch's objects are deleted before the fork is ready, so no read or write can name them; the kept branch reads at once" (an `updateRefs` to the dropped commit: missing)
- unit: "a fork taken while a fetch of the source pins a branch: its seal drops the source's pin, so no gc brings the dropped branch back"
- unit: "a seal stopped after it dropped the other refs: its retry still deletes what they reached"
- unit: "a fetch planned before its branch is deleted and gc runs still sends its whole pack, and the gc after it collects the branch"
- unit: "a thin pack's delta base must be out of quarantine: a refused push's object can't be one"
- unit: "ls-remote peels a tag of a tag to its commit, as git's own server does"; e2e: the same, against git's `ls-remote .`
- unit: "a file named __proto__ is a path like any other: written as text or bytes, and deleted, in an object or as pairs; prototype names aren't options"; e2e: "a file named __proto__ through the file API, as a [path, content] pair, is written like any other"
- unit: "gc gives up when a ref moves while it marks, and deletes nothing the move needs"
- e2e: "the refused commit can't be fetched by id, or read through the file API"
- e2e: "defaultBranchOnly: the dropped branch's commit can't be read by id or fetched from the fork"; "defaultBranchOnly: the kept branch's commit reads by id at once"
- e2e: "defaultBranchOnly: the fork was made without it, so updateRefs to it is refused (missing), no branch"
- e2e: "a have of a deleted branch's commit, or of a refused push's: not acknowledged"
- e2e: "the name's byte (ff) and content are as pushed, and the commit passes git fsck --strict"
- e2e: "an author with a newline, and a content that is a number: INVALID_INPUT, nothing moves"

## 9. Errors reach the caller with Cloudflare's codes

Store errors map by meaning (`toArtifactsError`): a limit or bad input is INVALID_INPUT, a missing
ref or commit NOT_FOUND, anything else INTERNAL_ERROR. Rivet's actions send the code and its number
(`metadata.code`). OpenOrange's binding rejects with an `ArtifactsError` whatever fails, its objects
and their transport included; an unexpected failure is INTERNAL_ERROR with a fixed message, its
cause in the runtime's log. An object whose start failed starts again on its next call. Its git
route answers 503 when the namespace object fails, and a push's answer carries none of the
binding's own headers.

- e2e: "numeric codes: ALREADY_EXISTS 10201, NOT_FOUND 10200, INVALID_TTL 10103, INVALID_INPUT 10100"
- orange (binding.test.ts): "an unexpected failure reaches the Worker as ArtifactsError INTERNAL_ERROR, without its internal text"; "an object whose start failed answers INTERNAL_ERROR, and starts again on the next call"
- orange (route.test.ts): "a namespace object that fails, or answers what isn't JSON, is a 503, not the runtime's 500"; orange: "a push's answer carries no header of the binding's own"
