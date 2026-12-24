# grove: design

grove is an agent workspace: files with history in one SQLite database, kept in git's formats so
a git client can clone from it and push to it. One repository is one database; on Rivet it is one
actor with its own SQLite database, so forking a repository is the host's copy-on-write fork of that
actor: no object is copied. `grove-store` is the file store (git's formats, a `Repository` on a SQL
seam, and packs in and out: `send`, `receive`, `bundle`, `unbundle`). `grove-git` is the transport:
git's smart HTTP (`gitHttp`, and the reading of a request's body, `http-body.ts`) on top of the store,
taking what it needs of the store's insides through one entry of the store's, `grove-store/transport`
(the request parsers and writers over the addon, the limits and meters a request is held to, the
buffer a body is read into, admission's release and a refused push's results), that a host keeping only files never imports
(the store's `entries.test.ts` holds each entry's names, grove-git's `source.test.ts` grove-git's). `grove-artifacts` adds Cloudflare Artifacts' rules (namespaces, the lifecycle
of a repository, tokens, names, limits, error codes) on top of both. Two hosts run them: `grove-rivet` (Rivet
actors, this repository) and OpenOrange's `env.ARTIFACTS` binding (Durable Objects).
`grove-releases` keeps the releases of apps made with Rivet's Dynamic Apps on the store alone
(see "Releases"); grove-rivet hosts it in an app actor, apart from grove-artifacts. A workspace,
an agent's files with their history, is grove-rivet's workspace actor and grove's product: the
store, one workspace per actor keyed by its name, with no namespace or lifecycle, and a read-only
git URL with one token of its own (Rivet host, below). The repository and namespace actors are the
Cloudflare Artifacts compatibility layer on top. On Rivet,
actors' actions are for trusted callers only (the host's own code), and `registry.ts` allows
messages of up to 32 MiB to every actor, so the engine's port must not be reachable from outside:
on the VPS it listens on 127.0.0.1 only.

```
grove-store  <──  grove-git  <╌╌  grove-artifacts  <──  grove-rivet (repo actor, namespace actor, front door)
  ▲  ▲  ▲                              │  ▲
  │  │  └──────────────────────────────┘  │
  │  └───────────────────────────── OpenOrange's binding (Durable Objects)
  ├── grove-rivet (workspace actor; grove-git for its read-only git URL)
  └── grove-releases  <──  grove-rivet (app actor, releases.ts)

<╌╌  the type Access alone
```

## Threat model

- **Untrusted:** the bytes of a git HTTP request, and every value a user can put into a public
  call (ref names, paths, ids, file contents, lists of moves). They must not corrupt a repository,
  reach another repository, or make the process hold or do work without a bound.
- **Trusted:** the host's code, which calls the store as documented. The store does not defend its
  API against a host that calls it wrongly.
- **Assumed from the host:** one `Repository` per database at a time (an actor, a Durable Object),
  and transactions that apply all or nothing and run one at a time (`Sql`, `sql.ts`).

## The five invariants

**1. A ref only ever points at a complete, well-formed graph.** Every new object is stored in
quarantine. A push stores its pack as it arrived under a `packs` row whose state is `quarantine`
(Storage, below), and a pack in that state is seen by its own push's check alone: reads by id, a thin
pack's bases and a file-API commit's "already stored" see only loose objects and live packs, so an
object that only a push under way holds is not there for anyone else, and the gc that deletes that
pack after a crash leaves no ref reaching into it. A file-API commit stores loose objects
(`Tx.putObjects`, `db.ts`) in the transaction that stores them: it inserts quarantine rows before
the objects and skips both for ids already stored loose or in a live pack. That order quarantines
new objects and preserves publication of existing ones. Before a ref moves, in the same
transaction, `moveRefs` runs the push check (`format/checked.ts`, driving the Rust core's
`walk::Check`), walking what the target reaches through the objects not yet published, via
`connected.ts`'s storage: loose ones in quarantine, the push's own pack, and the packs of earlier
pushes none of whose moves landed (state `dead`, until gc deletes them), so a later push can finish
a graph an earlier one left incomplete. Each must exist, have the type that names it, and pass
`git fsck --strict`'s checks (`crates/format/src/fsck.rs`), its `.gitmodules` and `.gitattributes`
too. A check that cannot finish (a limit, an error of its own) refuses the move and keeps no
verdict. Only then are the checked objects published (`publish`, `publishPacks`): their quarantine
rows go, and a pack in quarantine or dead that holds one of them becomes live, after a quarantine
row is put for each of its objects that no landed move checked and that is not already stored
elsewhere. If the checked ids would take more than one batch to delete, `publish` first asks
whether the quarantine table is empty, in that same transaction. After the last ref check,
`publishPacks` counts the distinct checked ids found in the push's index without changing it.
If the count matches the index size, the new pack has no unchecked id to quarantine. Packs from earlier pushes
still need the full query. A push none of whose moves landed marks its pack dead. An object out of quarantine was
found whole before, so the walk stops there. A file-API commit hands its check the objects it has
just stored, as a push hands its own: their ids and types, and the bodies of its trees and commit,
so the walk reads none of them back and looks up in SQLite only the ids it inherits (its parent and
the unchanged entries of the trees it wrote), each of which must still be stored with the type its
entry names, and is walked into if it is still in quarantine (`test/committed.test.ts`: a commit over
an inherited blob or tree that is missing, or of another type, or under a tree still in quarantine
whose blob is missing, is refused, and one over a published tree whose blob is missing lands, as before).
It hands over only the objects whose rows it inserted: since the insert skips an id already stored, the
row SQLite keeps for such an id is not the commit's copy, so the commit asks, in one statement before it
writes (`storedAlready`), which of its ids are stored loose or in a live pack, and the check looks those
up like inherited ones (a stored row of another type, or a tree in quarantine whose blob is missing,
under an id the commit makes refuses the commit). Every ref move goes through `moveRefs` (`refs.ts`):
pushes, `updateRefs`, the file API's `commit`, a clone's refs and a seal. Reads by id see only
objects out of quarantine. A fetch refuses a want that is in quarantine and sends what the want
reaches; after a gc that crashed, that can include an object still in quarantine (Known limits).
The check settles a tree's `.gitmodules` or `.gitattributes` problem ahead of any below the tree,
and refuses an object found below itself (ids that are not their bodies' hashes), since calling
it whole could hide a problem past it. A special file's answer says what the store is to keep in
one of three shapes (nothing new, no problem, the problem), so a driver that writes a row for
every answer cannot write "no problem" over a problem it kept: that is how a bad `.gitmodules`
pushed in two steps once landed unread.
*Tests:* "refuses exactly the branches whose history git fsck --strict finds broken"
(`test/bindings/check-walk.test.ts`), `checked.test.ts`, "agrees with git on 50 commits, tags and
trees" (`fsck.test.ts`) and "agrees with git on every spelling of .git, .gitmodules and
.gitattributes" (`names.test.ts`), git the judge; "no object is ever stored outside quarantine"
(`writes.test.ts`); "an object only an unfinished push holds is seen by nobody else" and "a commit
refused for lacking its tree waits in its dead pack, and a later push of the tree alone moves a
branch to it" (`stored.test.ts`); e2e "a branch at a commit whose tree is missing: refused" and "a
whole commit whose parent is that refused one: refused too".

**2. Every ref move is compare-and-set.** A move names where the ref must be (`expect`, null for
none) and lands only if it is still there, read in the transaction that moves it (`moveRefs`). A push naming the same destination twice fails as a batch, as in Git 2.53. Its unpacked pack
becomes dead in the ref transaction (`request-differences.test.ts`, `batches.test.ts`). For other
pushes and for `updateRefs`, moves succeed or fail individually, with deletions first.
Each input position gets its own result, even if a caller reuses the same move object.
`createBranch`, `moveBranch` and `deleteBranch`
are one move each, as `updateRefs` makes it, and tell a conflict from another refusal by the tip
that move's own transaction read (`observedMoves`), never by reading the refs again after it, when
another call may have moved the branch. *Tests:* "creates, moves and deletes branches by
compare-and-set" (`repository.test.ts`); "are compare-and-set: a create where the branch is, or a
delete whose expected tip moved, is a conflict", "move a branch back to an older commit at its
expected tip" and "tell a conflict by the tip their own transaction saw" (`branches.test.ts`); e2e
"two pushes race on one branch". A workspace's
`rewind(name, { expect, to, keepAs })` is the one call whose moves land together or not at all: it
creates `keepAs` at `expect` and moves `name` from `expect` to `to` in one transaction, and if either
move is refused it throws that refusal (`ConflictError` or `InputError`, told apart as `moveBranch`
tells them) from inside the transaction, so neither lands: a kept branch without the move, or a move
whose old tip no branch keeps, is never left behind. *Tests:* "rewind moves a branch back and keeps its
old tip as a new branch, both in one transaction" and "a rewind refused for either branch changes
neither" (`branches.test.ts`). A commit through the file API names its expected tip as a move
does: one that leaves `expect` out is refused, and `"any"` is the one way to say the tip does not
matter, so no caller overwrites a commit it never saw by forgetting a field. *Test:* "a commit
that names no expected tip is refused and writes nothing" (`staged.test.ts`). A repository given
no limits takes `defaultLimits` (64 MiB a push, 50,000 objects, 32 MiB a file, 1 MiB of ref
commands), never none. *Test:* "a repository given no limits holds a push to 64 MiB"
(`limits.test.ts`).

A host that keeps rows of its own beside a repository (an actor's state, an index of what each
commit holds) can make them land with a commit or not at all: `commit`'s `alongside` is a function
the store calls with the commit's transaction handle and the commit's id, after the ref has moved
and before the transaction ends. The host's statements then apply with the objects, their
publication and the ref move, all or nothing, and the invariants above hold unchanged: the function
runs only once the ref's compare-and-set and its check have passed (a stale `expect` or a refused
check never calls it), if it throws the transaction rolls back and no object, quarantine row or ref
change lands, and it runs under the commit's share of the lock and its admission, so a gc waits for
it. It is the host's code, trusted, and unmetered; it must run its statements on the handle it is
given, since a statement outside the open transaction waits for it to end, and call nothing of the
repository's. The store lends it the transaction's `execute` alone and runs nothing on it
(`Gate.lend`, which a gate outside a transaction refuses): the handle has no `transaction()`, so a
host helper cannot ask through it for a nested transaction and wait behind the one it is in; it
refuses a statement once the function has settled, so a handle kept past it cannot write outside the
transaction after the commit; and the transaction ends only once every statement it started has
settled, so a statement the function started and did not await lands inside it. One rule holds for a
statement that fails: the commit rolls back and `commit` rejects with the statement's error, whether the
function awaited it, did not, or caught the error on purpose. The store cannot tell an error the host
dealt with from one it never saw, so a host that means a statement to fail harmlessly says so in its
SQL (`INSERT OR IGNORE`, `ON CONFLICT`). A call the function makes on the same `Repository` and that
would wait is refused at once: the call would wait for the transaction and the transaction for the
call. `Lock.lend` knows such a call by its async context (`AsyncLocalStorage`), so another request's calls wait
for the commit as before; a call through a second `Repository` over the same database is not
seen, and still hangs. A callback is the simplest shape that keeps every rule: the alternative,
a store that runs inside a transaction the host opened, would have to take its lock and admission
inside the host's transaction and could not keep a host from moving a ref around `moveRefs`.
*Tests:* `alongside.test.ts`.

**3. A crash leaves a repository that is correct as it is, or that the next start cleans up.**
Recovery restarts work; it never resumes it. A push writes its pack's chunks as its bytes arrive and
its index rows as its objects resolve, all under a pack in quarantine, then moves its refs: a push
that fails before its refs deletes that pack, and a crash at any of its transactions leaves it in
quarantine, which nothing reads and `needsGc` reports on the next start, and which gc deletes whole.
A push whose pack is still unwritten at its end (under 8 MiB and 2,000 objects) writes it in the
transaction that checks it and moves its refs, so a crash or a failure there leaves nothing of the
push ("a small push whose one transaction fails at any of its statements …", `batches.test.ts`). gc first stores whole, as loose objects, the live
objects whose own base is an entry it will delete, and only then deletes that entry, so a crash
at any step leaves every live object readable; it puts all dead objects back into quarantine before
deleting any. GC removes all dead pack index entries before it deletes loose copies
and their quarantine markers together. If it stops between those steps, the next GC
finds any orphaned markers through `gcOrphansAfter`. A crash during deletion then
leaves no published object whose dependencies GC has removed. If the plan contains
deletions, GC sets `gcNeeded` before deleting those rows. It deletes
a pack (one in quarantine, a dead one, or a live one with no index row left) first by putting it in
quarantine, in a transaction of its own, so from then on nothing reads it and `needsGc` reports it;
then its index rows, 10,000 a transaction (`LOCATED_TRANSACTION_ROWS`, the bound a push writes
them under, below), then its chunks, then its row, so a crash between any two leaves a pack in
quarantine with some of its rows and chunks, which the next gc deletes whole ("a pack of 25,000
index rows is deleted in six transactions …", "a deletePack killed after its third transaction …",
`batches-delete.test.ts`). A repack (gc step 7) writes its pack under a `packs` row in quarantine and makes
it live in the transaction that marks the packs it copied dead: a crash before that leaves a pack
in quarantine and its sources live, a crash after it leaves dead packs whose objects the live one
holds, and the next gc deletes either whole, so every live object has a row in a live pack at every
transaction. The `clean` mark (Fetch, below) changes only in
the transaction that changes what it describes, and gc forgets it before its first write and sets it
only in its last, so a crash at any step leaves it unset or true. A make (create,
fork, clone) that fails or loses its runner is abandoned. Its incarnation becomes a tombstone
and is destroyed. A retry starts on a new one (`namespace.ts`, `flows.ts` in grove-artifacts). Both hosts run one recovery,
`finishDeletes`: it destroys every tombstone `doomed` names, and `doomed` first makes a tombstone of
every make whose lease lapsed. *Tests:* "a push killed between its objects and its refs"
(`gc.test.ts`); "a streamed push whose process dies at each of its transactions leaves no ref moved and
a pack gc deletes whole, and git's retry lands" (`batches-retry.test.ts`); "whose body stalls/ends after 10 MiB
of a pack is refused, its written chunks deleted, and a fresh repository finds nothing of it"
(`streamed.test.ts`); "whichever of its transactions fails" for gc and a push, "gc of an amended,
force-pushed history, killed at each of its transactions and run again" (`batches-delete.test.ts`) and
"gc joining 18 packs, one mostly dead, killed at each of its transactions and run again" (`batches-repack.test.ts`); random histories
with gc killed at random transactions, judged after every step against git (`random-gc.test.ts`); "gc
killed at each of its transactions, with a refused move's objects left in a live pack, never leaves a
stored copy that sends them" (`clean.test.ts`); "a
failed make is destroyed at once, and a retry starts over on a new incarnation" and "a make whose
runner died is destroyed by the host's next recovery once its lease lapses, though nobody asks for
its name" (`lifecycle.test.ts`); e2e "crash: the server is SIGKILLed in the middle of a push".

**4. gc never deletes an object a ref reaches, or that a request under way needs.** What a ref
reaches is the marking's to say (gc below): a marking that cannot say, for any object, deletes
nothing. Of a live pack gc deletes index rows: a dead entry's bytes stay in the pack's chunks,
never read or sent again, until the pack has no row left and is deleted whole, or half its bytes are
dead and gc copies its live entries into a new pack (step 7), so a secret pushed and then deleted
stays on disk inside its pack until then. `Repository`
holds a read/write lock in memory (`lock.ts`). Every request shares it from the start of its public
method to the end; a fetch keeps its share until its pack is read to the end, fails, is cancelled, or
goes unread for 30 s, and so does a file API export (`exportFiles`) until its files are, which
waits 30 s for each 2 MiB of the file it last handed out, since a reader takes a file in such
pieces. A direct caller that stops after a 32 MiB file can therefore hold the share for eight minutes
("waits its idle limit for each 2 MiB of the file it last handed out …",
`bulk-reads.test.ts`). A stream
closed while a read of its own is under way (a statement the host has not answered) gives its share
back once that read settles or the idle limit passes, whichever is first, rather than wait for the
read as a generator's `return` would; what the read brings is dropped, and nothing it would have
written exists, since a stream only reads. An export resolves its commit under its share when it
opens and returns that commit's id with its files, so a commit that lands before its first read is
not exported. A seal and `clear` take it alone for all of their work. gc takes it alone in turns: it walks
and plans without it, so requests read, store and move refs meanwhile, and holds it for each transaction
that points or stores a base, for its last look and everything it deletes, and to swap a repack's
packs (gc below). The lock serves waiters in arrival order. A second lock lets one gc, seal or `clear`
run at a time. A database in the host's own process may answer every statement at once, so gc also lets
the event loop turn before a statement once 10 ms have passed (`GC_YIELD_MS`), or the host could not
take a request to give the lock to. While a request holds a share it also waits up to 20 ms more
(`GC_ASIDE_MS`), so a push of many statements does not wait for a piece of gc between each two, and gc
under steady traffic still does a third of its pace ("the host's event loop turns while it walks …",
`gc-meanwhile.test.ts`). The order is admission, that lock, the repository's.

Each public method acquires the lock once. If a method holding a share tried to acquire another
behind a waiting GC, GC and the method would wait for each other. GC can run between HTTP calls
to repository methods. The send operation checks wants again under its own share, and losing a
common commit or a peeled tag between calls can only add pack data or omit a peeled line.

Returning an async generator before its first read skips its body, including its `finally`
block. The pack stream closes its plan on that path too. Cleanup runs once and preserves the
operation's error if closing also fails. The idle timer does not keep the process running.
HTTP cancellation closes both the side-band wrapper and the underlying pack. The wrapper can
be cancelled before its first read, while the pack already holds a lock share.

`Repository.gc` accepts a wait and defaults to 15 s. Under a process budget the same wait bounds
its first turn at the lock and its wait for another gc, and the admission wait is also capped by the
budget's GC wait. A later turn waits 1 s, then leaves the queue for 1 s so what queued behind it runs,
up to 60 times, and then waits 15 s once (`GC_TURN_WAIT_MS`, `GC_TURN_PAUSE_MS`, `GC_TURNS`). The repository and workspace
actors have a separate 10 minute action timeout. Rivet starts with a 1 s wait to limit how long readers queue behind an
attempt that cannot get the lock promptly. On timeout, gc leaves the queue and returns "deferred". Before
its first turn it has written nothing; a gc that gives up at a later turn has stored some bases whole or
left an unfinished repack in quarantine, as a crash there would, and the next gc finishes. After 60 deferrals since the last successful gc, Rivet asks for
the full 15 s wait. The count lives in durable actor state and survives sleep. A collection error
preserves the count. Rivet retries after 60 s. On wake it brings any needed gc forward to recover
quarantined objects promptly. At the regular retry interval, a steady stream of 2 to 10 s clones
can put off collection for about an hour where the full wait would have collected on the first
try. A reader queued behind a waiting gc spends up to 1 s there in the brief phase and up to 15 s
in the full phase. Once gc has a turn, the reader waits for that turn to end, not for the walk. The last
turn is as long as what there is to delete and what arrived since the walk began.

*Tests:* `gc-meanwhile.test.ts`: "a gc of a deleted branch while other requests run" (eight kinds of
request, each begun before one after another of the gc's statements; git judges what landed, and what the
next gc leaves) and "pushes land while it walks, however long that takes". "gc defers at the requested wait and releases a queued read without changing the database"
and "gc waits the full 15 seconds by default" (`gc.test.ts`).
"gc gets the full wait after 60 deferrals across wakes 45 seconds apart" (`upkeep.test.ts`).
"a fetch planned before its branch is deleted still sends its whole pack; the gc waiting for it
then collects the branch" (`reads.test.ts`).
"gc waits for a fetch under way, and requests that come after the gc wait for it, then succeed"
and "a fetch whose pack nobody reads is aborted after its idle limit and frees its share"
(`gc.test.ts`).
"holds its share of the lock until read to the end, closed, or left unread past the idle limit",
"closed while its read of a file is paused frees its share within the idle limit" and "exports the
commit its ref named when it opened" (`exportFiles`, `bulk-reads.test.ts`).
For well-formed trees, gc keeps what `git rev-list --objects --all` lists and deletes what
`git fsck --unreachable` finds. For legacy gitlinks, GC and the file API's `read` skip the
exact mode `160000`. GC keeps blobs that `read` serves under other spellings, including
`0160000` and `160644`. Fetch skips the entries Git treats as gitlinks. A marking that fails
leaves every table as it was (`marked.test.ts`, `walk_reach.rs`).
The e2e test "gc deletes the deleted branch's commit, tree and file, and nothing a tag reaches"
checks the result of collection.

**5. Work done for untrusted input is bounded, and the bound is enforced in one place.** Each
request gets one `Meter` (`meter.ts`), made at the door: `gitHttp` makes a push's or a fetch's and
passes it to every method it calls; a host's call to a public `Repository` method gets its own. The
request's `Db` (`db.ts`) carries it. Every statement the store runs is declared once, by name, in `statements.ts`:
its text with the `LIMIT` that bounds it, whether it reads or writes, the rows it may return, the width
of each column it returns or writes, and, for a read of stored bytes, the charge it makes before it
runs and what of that its rows keep. The gate (`sql.ts`) holds the host's `Sql` in a private field and
runs a statement by its name (the one other thing it does with it is lend a transaction's handle to the
host's own function, a commit's `alongside`, above); it takes no SQL text, so a read of stored bytes cannot be written without
its declared charge, nor a write that returns rows: each is a type error (`gate-escapes.ts`, which the
typecheck covers). A test reads the store's source, and another grove-git's, through the TypeScript compiler, under the
repository's tsconfig, and fails on any diagnostic, the tsconfig's own included, so no unresolved type passes it; it refuses any
value whose type is assignable to the host's `Sql` (an `any` among them) outside `sql.ts`, the public
entry and the `Repository` constructor that hands it to `gateOf`, however it was imported or named,
and any identifier or bracket read `execute` however it is spelled;
lint refuses an import of the `Sql` type, of the public entry, of `node:sqlite` or of a test helper
inside the store, and the same but the public entry inside grove-git's source, where lint also refuses
the addon (`gate.test.ts`, grove-git's `source.test.ts`). Before a write runs, the gate holds each value it writes to the
width its column declares (its lists of ids and rows are made by helpers that check each one), so a
fixed read of what the store wrote cannot be wider than declared. After a read, it checks what the
host returned: the first row's columns by name, each value's width, the rows against the bound for
every read (a charged read's row past it is refused as a limit, with the meter as it was) and the stored
bytes a charged read returned against what it charged; a write that returns a row is refused.
`statements.test.ts` holds the catalogue to its rules: no comment or second statement in a text, every
read ending in the `LIMIT` it declares, every write an `INSERT`, `UPDATE`, `DELETE`, `CREATE` or `DROP`
that SQLite says returns no column, and every read's columns as SQLite reports them. A class field or a
module-level value of the store or of grove-git that grows with data is a `KeptMap` or `KeptList` (`kept.ts`), made
with a budget (the request's meter, or an `Allowance` of its own) and charged on every insert; a kept
value is a string, a number, a boolean, null, bytes, a `KeptMap` or `KeptList`, or a plain record of
those, checked in one function and frozen as it is kept (a `Map`, a `Set`, an array, a class instance,
a hidden or a symbol key is refused, nested or not; an accessor, which freezing would not stop, is
refused by the build in an object literal or through `Object.defineProperty`, and a class's as a
class; one in a record made outside the store's source is not seen), so its cost, a function of its
primitive key and its value, is what is given back when it goes; a list builds an item for keeping only
after its charge is taken.
The pack caches evict within their budget, a push's index refuses past `maxObjects` entries, the push's check holds its graph
within `CHECK_BYTES`, gc's plan refuses past `GC_PLAN_BYTES`, a splice's gaps and a
commit's edited directories are charged to the request's meter. A test reads the source's types and
fails on any class field or module-level value from whose type it reaches, through properties, index
signatures, union and intersection members, type arguments, base types and type parameters'
constraints and defaults, a type assignable to a `Map`, `Set`, `WeakMap`, `WeakSet`, array or tuple,
or `any`; it stops at `KeptMap`, `KeptList` and the store's classes, whose own fields are checked where
each is declared. What it finds outside a short list, each with its reason, fails (`kept.test.ts`, and
for grove-git's source its `source.test.ts`). What remains discipline: that a declaration's widths,
charge, `used` and cost function are the right ones (they sit in one file and the gate checks values
against them, but whether a charge covers what is made from the rows, an inflated body, is its
author's claim, and a cost must be a function of the key and the frozen value alone); that a value
written before the write check, or into the database by anything but the store, is refused only after
the host has returned it, and nothing but the database bounds the bytes that wastes; that widths count
characters, not bytes, and a number or a NULL is not checked against a row's declared type; that
SQLite's own work inside a statement (a sort, a recursive walk) is bounded by its `LIMIT`s and its
inputs, not charged; that a function's local or returned maps and lists (a diff's tree cache,
`objectsMade`'s set of ids) are bounded by the batch or the charged rows they come from, since the
checks see class fields and module-level values only; that gc, seal, migration and settings run on an
unmetered meter bounded by their page and batch sizes; that a page of refs is counted as items after it
is read, the page's size being declared; and that the `Repository` constructor names the host's `Sql`
only as `Parameters<typeof gateOf>[0]`. The hosts, `packages/rivet` and `packages/artifacts`, hold a
`Sql` to give the store; artifacts' own database of namespaces and tokens is outside the store and its
gate. The pkt-line reader, the pack reader
and a push's check, for each body it walks in memory, charge the same meter. The pack reader charges
each object's size when it reads the object's header, before it inflates a byte of it, and each
entry it reads back from the stored pack (its size and its stored length) before it asks for the
bytes, so a meter with no room refuses a read-back with no stored byte read. The rest of a request's
work goes with what it was charged for, because each walk meets an object once: the moves of one
push share one walk (`Checks`, `format/checked.ts`). Each fetch walk visits a given commit once,
and the fetch meter bounds the combined work of negotiation and selection. Public methods check their arguments (lengths, counts,
safe integers) before any work. *Tests:* the gate's refusals (`gate.test.ts`), "every stored byte a query returns was charged first"
(`limits.test.ts`), the pack bounds (`packs.test.ts`), "arguments checked at the door"
(`limits.test.ts`); "charges a read-back before it reads the stored bytes" and "refused at a limit as
its bytes arrive" (`streamed.test.ts`); "a push's check walks each object once" and "a fetch's negotiation is linear"
(`work.test.ts`, which counts the blocks of code a request runs); e2e "hostile input: bounded in
memory, refused before it is trusted".

## Storage: one SQLite database per repository

| Table | Holds | Why it exists |
|---|---|---|
| `packs` | id, state (`quarantine`, `live`, `dead`), bytes | one a push: the pack as it arrived, and one a repack: the live entries of the packs it copied. In quarantine while its push stores and checks it or its repack writes it, live once a move it carries lands or its repack ends, dead if none does or a repack copied it, until gc deletes it |
| `pack_chunks` | pack, seq, 256 KiB of the pack | the pack's bytes, header and trailer included, never updated: deleted whole with their pack. A table with rowids (below) |
| `located` | pack, at, oid, type, size, len, base_at or base | one row an entry: where it lies in its pack, and, for a delta, the entry it was resolved from (`base_at`) or the id outside the pack it was resolved against (`base`, a thin pack's) |
| `thinned` | pack (the key) | the live packs whose index rows were deleted, marked by a trigger on `located` (`located_thinned`) in the statement that deletes a live pack's row, whatever code runs it, so an older version's gc, run on a store a newer version migrated, still marks what it deletes; forgotten with the pack's row. A pack not in it has a row for each object its header counts. The migration that makes it marks every pack an older version stored |
| `objects` | oid, type, size, zlib-compressed body | a loose object: what the file API writes, and what gc stores whole when a delta's base dies |
| `whole_bases` | oid, size, zlib-compressed body | a copy of a packed object that pushes build on and whose delta chain is long, where chains end (Whole bases, below); a cache, not a stored object |
| `refs` | name, oid | the refs |
| `quarantine` | oid | loose objects no ref move has checked, and objects of a published pack that none did (invariant 1) |
| `parents` | commit, parent | indexed when a checked commit leaves quarantine so a clone can read its history in one recursive query, and a `log` skip its offset |
| `special` | blob, kind, problem | the verdict of checking a blob as `.gitmodules` or `.gitattributes`, so each is parsed once (`verdictsBy` in `meta` records `"rust"`; verdicts written by older versions without it or by the former TypeScript layer are deleted and judged again on the next push) |
| `meta` | key, value | settings (`defaultBranch`, `readOnly`), `gcNeeded`, `emptied`, `verdictsBy`, `clean` (the clean clone, below), `forkedAt` (the highest pack id a fork inherited, gc step 7) |

`objects` has a second index, `objects_type` on (oid, type), so the check finds an object it
inherits, and its type, in an index page alone: its lookup (`checkCandidates`) reads the table's
row, where the compressed body begins, only for an object in quarantine, whose body it walks
(SQLite seeks the row lazily, `DeferredSeek`), and its packed half asks the same index whether an
id is loose, so a loose id costs the pages of one index (`test/committed.test.ts`). On a fork every page is
fetched from its parent the first time it is touched, so a page saved this way is a fetch saved.

Queries return stored bodies and chunks as `hex(z)`. RivetKit 3.1.1 returns a BLOB as a
JavaScript array of numbers: 32 MiB took 5.9 s that way and 0.22 s as hex (step 0 of the storage
redesign, on the VPS).

### Stored packs

A push's pack is kept byte for byte, so an entry's `at` is the offset git's own index of the pack
gives, and the chunks put together are a pack `git index-pack --strict` takes (with `--fix-thin` for
a thin one). 256 KiB rows read fastest cold in step 0's measurements through RivetKit (12.2 s for
700 MiB against 36 s at 64 KiB) and cost a small read that misses the cache 3.8 ms against 16 ms at
2 MiB. Ids in `located` are 20-byte BLOBs (`unhex`, SQLite 3.41; RivetKit has 3.46), half the size of
hex. Index rows go in 2,000 a statement as one JSON parameter, which step 0 measured 2.4 times as
fast as bound parameters. Each row adds an entry at a random place in the index on `oid`, so a
transaction of rows rewrites up to a page of that index a row: workerd's push of 140,304 objects
spent 3.0 s writing its rows at 2,000 a transaction and 1.0 s at 10,000 on a local Rivet engine, and
the engine's CPU fell from 4.7 to 2.2 s. Counting only the index on `oid`, 10,000 rows change
about 40 MiB of 4 KiB pages when each lands on a page of its own (more where a page splits), under
Rivet's 128 MiB limit on a transaction's changed pages. This estimate covers one index.
The engine counts all changed pages at commit. In the engine test a single 129 MiB write
rolls back with zero rows visible, then the same rows land in transactions of 64, 64 and
1 MiB (`engine-limits.ts`, run by `workspace-engine-limits.test.ts`). The first 2,000 rows still go alone, in a
transaction of their own, while the pack is unwritten (`LOCATED_INSERT_ROWS`): a small push's one
transaction also writes its chunks, its `quarantine` and `parents` rows and their index pages, so
its bound stays where it was. A pack's id is `AUTOINCREMENT`, never reused once its row is committed, because a repository keeps
its chunks and resolved objects in memory by pack id (`PackCache`, 8 MiB each, and 16 MiB of the runs
of chunks its fetches have streamed; a gc, a seal and a clear empty it, so it holds nothing they deleted). A transaction rolled back gives its id to the next pack, so
the one transaction that reads a pack it wrote, a small push's, drops what that memory holds of its
pack when it fails, before the rollback and again after it ("… and another push then lands as git
has it under the pack id the failed one had", `batches.test.ts`), and nothing of another pack's, so
a push made to fail costs no later clone a read ("a small push whose transaction fails leaves what
the repository remembers of its other packs …", `batches.test.ts`). `pack_chunks` has
rowids, as it has had since stored packs existed: in a table `WITHOUT ROWID` a row lives in an index
b-tree, whose overflow pages SQLite walks without its cache, and on this Mac (node:sqlite) a whole
256 KiB chunk took 611 µs there against 284 µs, a 300-byte `substr` of one 375 µs against 45 µs.

**Bases in groups.** A thin push names a base outside its pack for nearly every file and tree it
changes. The reader asks for one at a time, and only once the pack has ended, since a base may come later
in the same pack; by then it knows all it still wants (`nextBases`). So the first ask looks up to 400 of
them up in one query, and reads them with their chains together, up to 4 MiB of objects ahead of the asks
(`BASES_AHEAD_BYTES`, which a push's reservation counts; a larger one is read alone when asked for).
What was looked up and is not stored is remembered, so a pack naming many missing bases looks each up
once. The reader takes and checks each base as before. *Tests* (`bases-ahead.test.ts`): "are looked up
together: a push that edits 100 files asks SQLite about as often as one that edits 10", "are the same
however the pack is cut into pieces", "are held within their bytes …" and "a base no object has is
refused …"; "a_reader_names_the_bases_it_will_ask_for_in_the_order_it_asks_each_once" (`pack_read.rs`).

**Whole bases.** A thin push makes a changed file or tree a delta on the version the server has, so
without a limit a chain grows by one pack a push: pushing godotengine/godot in about 150 pushes made
chains 400 deltas deep, and a byte read cost 34 bytes made. When a push asks for a base whose chain is
50 deltas deep (`CHAIN_STEPS`, git's own `pack.depth`), crosses 12 packs (`CHAIN_PACKS`) or made half of
what a read may (`CHAIN_BYTES`, 32 MiB), `receive` also stores that base whole in `whole_bases`, and a
chain that names it by id ends there (`basesById`). 12 packs is where the storage it costs and the work
it saves met on that history: 10% more stored for 8.9 bytes made a byte read, against 3.6% and 12.7 at
24 and 15% and 6.9 at 8. The table is a cache: the object is still in its pack, no clone sends the
copy, it does not count as stored twice for `clean`, and a row can go at any time. One push keeps at most
64 MiB of them (`PUSH_WHOLE_BASE_BYTES`, sizes before compression), written in transactions of 256 KiB or
one larger base, before its refs move and whether or not they do, since each was published already. gc
deletes those whose object is gone or loose, then the oldest past the larger of 8 MiB and a quarter of
the live packs' bytes ("gc keeps the newest whole bases …" and "a file of 2 MiB edited in each of 40
pushes still reads at every version once gc has joined their packs …", `whole-bases.test.ts`).

An object can be stored more than once: loose and packed, or in two packs, when a push resends what
the store has. Every read takes one row for an id: the loose one, else the oldest live pack's entry,
chosen in SQL with `min()` and `GROUP BY`, whose bare columns SQLite takes from the row `min()`
chose, so however many pushes stored an object again, a lookup hands JavaScript one row for it. A pack never holds an object twice (the reader refuses such a pack, as
`git index-pack --strict` does), so within a pack an id is one entry and the reader's order of
resolving gives an order of bases; a base outside the pack was published before the pack came, so
it is loose or in an older pack. gc may move an entry to a newer pack than those made from it (step 7), but as a delta of the same
object, and it deletes the newer of two copies, so
following bases still ends at an entry stored whole, loose objects are whole, and no chain loops. `PackReader` (`packs.ts`) resolves a batch of entries: one recursive query
brings the index rows of their chains of `base_at`, 16 levels an entry a query (`CHAIN_ROWS_PER_ENTRY`,
so that rows past a base already in the object cache stay few), and one query their bases named by id
(a loose base's size first, its bytes after, in runs the meter has admitted). Each index row it keeps
for a chain, and each base it asks for by id, is charged to the meter first (`CHAIN_ROW_BYTES`, 256
bytes, about what a row costs in JavaScript), and a query asks for no more rows than the meter has
left, so a pushed chain of any length is refused before the reader holds it. Then the entries are read in runs
of 8 MiB, each run in stored order, a base's before those made from it, and an entry over 1 MiB on
its own past the cache. A
chunk is read whole into the cache while the cache has room, or when the batch wants more than 8 of
its entries or 32 KiB of it; otherwise its entries are read with `substr`, so a walk that touches a
few small trees in every chunk of a pack larger than the cache does not read each chunk again and
again (on workerd's `main`, 132,651 objects: 34,135 chunk rows read for one clone before, 2,040 and
19,928 slices after). A fetch's stream reads its chunks whole, four a statement (`STREAM_READ_CHUNKS`),
into one buffer the fetches streaming that pack share: the repository keeps the last 16 MiB of such runs
(`STREAM_CACHE_BYTES`) and a fetch that wants a run another is reading waits for that read, so ten
clones at once read a pack's chunks about once, and a clone of stored packs of up to 16 MiB that
follows another while the repository is awake reads no chunk from SQLite (docs/perf.md; `test/packed-reads.test.ts`,
"a fetch streaming a stored pack of 12 MiB after another streamed it"). Each fetch is charged a run's bytes
whether it read them or found them, and is handed its own copy of them, so what a
host does to the bytes it was given changes no other fetch's: a fetch answered in side-band packets
has each run framed into packets of its own straight from the shared buffer, the one copy made of it
(`SendOptions.shared`, which `Repository.send` takes and so a host can set: the rule for whoever
sets it is that the chunks it gets are the repository's own memory, to be read and copied and never
written to or handed on, as `git-http.ts`, its one caller, frames each into packets before a host
sees a byte; left unset, every chunk is the caller's own.
`test/packed-reads.test.ts`, "fetches cloning one stored pack at once through side-band", overwrites
one fetch's packets), and any other is given copies 256 KiB at a time (`test/packed-reads.test.ts`,
"fetches streaming one stored pack at once"). A copy the stream made and then joined and framed was
three allocations of a pack's size for each clone, and V8 marks its whole heap once for about every
12 MiB of buffers allocated (docs/perf.md). The reader inflates each entry in Node's zlib
and applies each delta in Rust (`applyDelta`). It reads a base whatever `quarantine`
says, so a delta whose base gc has put back into quarantine stays readable; publication is checked
on the object asked for, not on its bases. It asks the meter for each chunk it reads whole a full 256 KiB before the read, and gives back
after it what the chunk did not hold (a pack's last chunk is short), so a chunk costs what it stores
and no read selects one the meter has no room for. Chunks read to rebuild an object are asked of a copy of
the meter, since their bytes are counted as below.
An object asked for costs a read what it returns, the larger of its size and its stored length, beside
its index rows; the same whether its chain was read or found in the cache. What it is made from is
counted twice, apart from that. What is in memory at once (a run's entries, a delta's instructions, a
base until the last delta made from it) is held against `held` and past that against the read's own bytes,
and let go when the buffer is, so a chain holds two of its versions however long it is. What is
rebuilt in all (`rebuilt`) is every step's stored length, result and instructions: 1 GiB (`REBUILD_BYTES`),
or the meter's bytes where those are more. A step's length and result are charged from its index row, so a
chain past it is refused with no byte of a pack read, and its instructions before they are inflated, so
a pusher who builds absurd chains makes only its own reads refuse, each for at most about a second's
work, which yields to other requests every 64 MiB (`REBUILD_TURN_BYTES`). Every step was once charged as if the read returned
it: a file of 1.5 MiB could not be read after its 42nd push, nor a pushed one of 32 MiB at all.
*Tests:* "a file of 6 MiB edited by one push after another …", "the largest file a push may carry …",
"a read is charged what it returns …", "a delta chain whose versions pass the work a read may do …" and
"a delta whose instructions inflate past the work a read may do …" (`packed-reads.test.ts`).
Internal reads take the pack cache's buffers as they are. File reads and exports hand out owned
buffers, so editing returned bytes changes no later read. A single loose file can use the fresh
inflate buffer directly. Packed files use a copy of the cache's bytes. `readMany` gives each path
its own editable buffer, even when two paths name the same blob. The other way, a commit
reads its caller's object twice at most: its keys as `commit` is called and before it awaits anything, and,
once an attempt, after its admission, everything else in one step (`staged.ts`:
the branch, the expected tip, the message and the author's name and email, each a primitive string,
and each own key of its changes with its content, a string, `null` or a `Uint8Array` (a `Buffer` is
one; a `DataView` and other typed arrays are refused), whose size is read through the built-in
`%TypedArray%` getters, never the view's own properties, and kept as a view of the store's own over
the same memory, 128 bytes a path reserved for it, `STAGED_FILE_BYTES`), so that after it every value
is a primitive or an object the store made; and everything after (the limits, the count, the reservation, the edit, the hashing and the storing)
works from that snapshot alone. It copies no bytes, and stores no id and bytes from two readings of
them: it refuses bytes whose length is not the one it took where it hashes them; a
commit hashes a file to count it, then hashes it again in the same synchronous step as it compresses
it to store it, and refuses the commit if the two ids differ (its caller changed the bytes in between);
a push's piece of body, which the core has just read, is copied whole into the pack's blocks before
anything awaits (`PackWriter.append` flushes after the copy, in statements of 32 rows, and mid-piece
only once `UNSTORED_BLOCKS`, 48, whole blocks are unstored: between appends at most 31 whole blocks
and one partial are, during a push's copy of a 1 MiB piece at most 35 and one partial, so only a
repack's own entries reach 48).

Every host's `Sql` implementation runs transactions one at a time. Standalone statements wait
for an open transaction to finish, run atomically, and are seen in the order the caller awaits
them. OpenOrange queues statements that its transaction API would otherwise refuse.
Request writes use a transaction handle. Schema migration and initial settings use standalone
statements under the same SQL contract. The migration makes the trigger `located_thinned` last, so a
start that finds it and none of the tables and trigger older versions left (`exports`, `pinned`,
`captured`, `quarantine_new`) asks SQLite that one question and stops: every start of an actor runs
it, a fork's first among them. A step added to the migration must therefore come with a new mark,
made last, that the start's question asks for, or a store that has the old mark never runs it.
*Tests:* "a start of a store that holds the migration's mark asks SQLite one question, and a first
start runs all 21 steps …" and "a start of a store that holds a table an older version left runs
every step of the migration …" (`writes.test.ts`).

For a named file read, SQLite checks the branch, literal ref, and tag in that order. The same
statement can read the winning ref's loose commit within the request's remaining byte budget.
An id lookup checks the type and publication before reading the body's bytes. An annotated tag
still goes through the tag walk.

A `log` skips its offset along the index: one recursive query follows up to 4,096 commits
(`SKIP_PAGE_COMMITS`, and no more than the meter's items left: all of them charged before the query
runs, and what it did not pass given back) while each has
one parent row, since the index does not record which parent is first; at a merge, or a commit with no
row, it reads the commit for its first parent. It trusts the index as it trusts the database: the rows
are written from checked commits in the transaction that publishes them and deleted with them by gc,
so a wrong row (one a host's own SQL wrote) would send it down that edge, unchecked against the
commit's body. The result page reads up to 400 first-parent ids in one query and reads their
bodies in batches. The page can include a merge or a commit with no index row as its last entry.
The body's first parent starts the next page. Both queries charge the commits they may select
before SQL runs.

`diff` reads differing trees together at each depth, at most 400 tree ids per statement, and refuses
a changed path that is not UTF-8, and paths that come to over 64 MiB together (`READ_BYTES`). It
charges the entries again when another path uses the same tree. `readMany` resolves its paths
in groups of up to 400, shares the parsed trees across the call, and returns files in request order.
It copies the paths it is given as it checks them, before it awaits anything, so a path added to
the array after the call is neither checked nor read, and it charges each path an item, an item for
each of its parts and its bytes as it copies it: a part is a lookup in a parsed tree, and the parsed
trees are shared, so without that charge 262,144 paths of 2,048 parts would be half a billion
lookups for 262,144 items. *Tests:* "reads the paths as the array held them when it was called"
and "charges an item for each path and each of its parts" (`bulk-reads.test.ts`).
`exportFiles` looks up siblings together and keeps Git's depth-first file order. It retains the
stream's separate meter for each exported file.

`exportFiles` and `filePaths` name each file by a path relative to the root, with `/` between its
names and the directory asked for in its canonical spelling (empty parts dropped, as a read drops
them), so no path starts with `/`; a stored tree passed git's checks, so no name is empty, `.`, `..`,
`.git` or holds a `/`. A name may hold a `\`, which git does not take for a separator and Windows
does: a host that writes to Windows refuses such a path itself. A name that is not UTF-8, which
`git fsck --strict` accepts, has no string of its own (the bytes 0x80 and 0x81 both decode to
U+FFFD), so the walk refuses it with `InputError` when it reaches it rather than yield a path that
names another file or none; an export has then yielded the files before it. *Tests:* "yields paths
relative to the directory's canonical spelling" and "refuses a tree holding a name that is not
UTF-8" (`bulk-reads.test.ts`).

The parents index gives a root commit a row with an empty parent, so an indexed root is
distinguishable from a commit with no index row. The migration drops the old quarantine
trigger after it fills the index. A start can check for that trigger in the schema without
paging in the object tables through the fork chain, and a failed fill can run again.

A namespace (grove-artifacts) is another database: `repos` (name, incarnation id, state, lease),
`tokens` (hashes only, per incarnation) and `doomed` (tombstones to destroy).

### Rivet host (`grove-rivet`)

- `workspace.ts` is the workspace actor, registered alone by `startWorkspaces` in the demo or beside
  `repo`, `namespace` and `app` by `startGrove`. The workspace-only front door serves the
  workspace git route and answers repository routes with 404. There is one
  workspace per actor, its key the workspace's name, its `Repository` on the actor's own SQLite
  with the registry's limits (the store's defaults, `limitsFrom`, and the test limits beside them)
  and its shared admission budget, as the repository actor has. Its
  actions are the store's file API without file bytes: `commit` (bytes in as base64, as the app
  actor takes them), `list`, `stat`, `filePaths`, `log`, `diff`, `readCommit`, `branches`,
  `createBranch`, `moveBranch` and `deleteBranch` (the store's, each with its `expect`, so the
  branch a `rewind` keeps can be deleted), `rewind`, `gc` and `readToken`. The store actions the
  repository, app and workspace actors share (`commit` and `updateRefs` then gc, `rewind`, `read`
  as base64, `list`, `stat`, `log`, `diff`, `readCommit`, `branches`, `gc`, and the one
  `Repository` an actor keeps) are written once
  (`store-actions.ts`); each actor gives its limits, its log, its commit's and its ref moves' decoding and its error
  mapping: the app and workspace actors the store's (`runStoreAction`, in `errors.ts`, which imports
  nothing of Artifacts, nor does the workspace's admission, whose default limits are the store's
  `defaultLimits`; the app's limits it also covers are in `limits.ts`, so neither the workspace
  actor, its client nor its admission imports grove-artifacts or grove-releases: "the workspace
  actor, its client and the admission …", `workspace.test.ts`), the repository and namespace actors Artifacts' codes (`action`, in
  `artifacts-errors.ts`, beside them). Each reads an error's class, never its message: a
  `UserError` as it is, a conflict with its ref and both tips and `read_only` the store's in either
  (`userErrorOf`), and the rest the store's code or the Artifacts code of it. A caller's side maps a
  store code back to the store's own error class, the app host's (`releases.ts`) and the workspace's
  client alike (`unwrapStoreError`, `storeErrorOf`), and only a code of RivetKit's `user` group:
  RivetKit's own `actor.not_found` stays RivetKit's, so `isActorNotFound` still sees it ("a RivetKit
  error of its own …", `workspace.test.ts`). A workspace's caller reaches it through one client,
  `workspaceClient(handle)` (`workspace-client.ts`), which wraps every action so, and the README and
  the demo use it ("through the workspace's client …", `workspace.test.ts`). Its reads of file bytes are requests to the actor (`onRequest`), as the
  repository actor's `/bundle` is: `/read`, `/read-many` (the paths in the body, UTF-8, each ended by NUL, which no git path holds) and
  `/export`, which the client's `read`, `readMany` and `exportFiles` call
  (`workspace-client.ts`, the caller's side; it and the actor share only the header lines' shape,
  `workspace-frames.ts`). A request is matched by its whole path after RivetKit's `/request` and by its method
  (`GET` `/read`, `/export` and `/info/refs`, `POST` `/read-many` and `/git-upload-pack`; never
  `/git-receive-pack`, which the front door answers 403 and the actor 404): another method on a known path is 405 with `Allow`, and any other path 404
  ("a workspace's requests are matched by their whole path …", `workspace.test.ts`). Every
  answer goes through `pumped`, as the repository actor's do (Known limits, "Memory"), so a large
  export holds one buffer of at most 2 MiB, not every chunk ("an export of 32 files of 256 KiB is
  handed to RivetKit's pump in two buffers …", `workspace.test.ts`). An action's result is
  carried by the engine's gateway, which failed one of 16 MiB as `core.internal_error`, for a
  reason not known, where 15.9 MiB passed (rivet-notes.md, "Action bytes"); an action whose answer
  grows with the repository (`list`, `log`, `diff`, `readCommit`, `branches`, the workspace's
  `filePaths`, the app's `files`, and the repository actor's `info`, `readTree`, `artifactsReadTree`
  and `artifactsLog`) counts its answer's JSON an element at a time, stopping at the first past
  12 MiB (`carried`, run for every such action by `runCarried`, `store-actions.ts`), and refuses it
  as `limit` rather than let it fail as an internal error. CBOR is no longer than that JSON for strings under 64 KiB (below), and
  12 MiB leaves a quarter of the 16 MiB that failed, since its cause is not known ("answers over a
  real engine past what one action's result carries …", `workspace-engine.test.ts`). The app's
  file as base64 (`read`, an action of the app actor's alone) is bounded by its largest file
  instead: its 10 MiB come to 13.4 MiB, which passed, so it refuses a file whose base64 would pass
  14 MiB ("the app's read hands back a file of 10 MiB …", `app.test.ts`). The repository actor's files are as large as its host's `maxFileBytes` (32 MiB by
  default, 43 MiB as base64), so its `read`, `readBlob`, `artifactsReadBlob` and `artifactsReadFile`
  refuse a file whose base64 would pass the same 12 MiB, from its length before it is encoded
  (`carriedBase64`), as a limit, which Artifacts' codes call `INVALID_INPUT` ("a repository actor's
  file of 10 MiB …", `workspace-engine.test.ts`). An
  action's value is one message, capped at 32 MiB (`registry.ts`), and RivetKit 3.1.1 sends a
  `Uint8Array` in one as base64 made a byte at a time (`encodeJsonCompatValue` in its
  `src/common/encoding.ts`; on an M4 Pro, in process, 21 ms for 1 MiB and 264 ms for 8 MiB, where
  Buffer's base64 and its CBOR took 0.6 and 8.5 ms), a third larger either way; a request's answer
  is a stream of the raw bytes. Each answer is a header line of JSON, then the bytes it counts, per file,
  and a last line that says it is done or carries the store's error; an export streams one file at a
  time, so it has no total of its own (the store's per-file read, 64 MiB), and a caller that stops
  reading it closes the store's export, which gives back its share of the lock. The paths of a
  `/read-many` are refused with `limit` past 32 MiB or 262,144 paths (`MAX_READ_PATHS`).
  The client counts the paths and their UTF-8 bytes including each terminating NUL before
  joining them. An oversized upload can fail in transit before the actor's refusal arrives.
  The actor checks the size independently and counts the body's NULs before splitting it,
  so a body of NULs never becomes millions of empty strings ("a
  /read-many body of a million NULs …", `workspace.test.ts`); an empty path, and a body that is not
  UTF-8 paths each ended by NUL, are `invalid_input`. They are read under the actor's admission,
  496 MiB held from before they arrive until their files are read (112 MiB for the paths: the body;
  the paths decoded from it, at most twice its bytes in UTF-16; and 64 bytes for each path's string
  and slot; and 384 MiB for the store read, six times the 64 MiB read meter, `MAX_READ_BYTES`), waiting as a
  git request does and refused `busy` without room, and
  within a fetch's body deadline (`fetchBodyMs`), past which they are refused as `limit` ("the paths
  of /read-many are read under the workspace's admission …", `workspace.test.ts`); they
  are read whole before the answer starts: RivetKit 3.1.1 cancels a request's body once `onRequest`
  returns (`src/registry/native.ts:5394-5400`). Once its files are read, a `/read-many` keeps only
  what its answer holds: their bytes, 256 bytes a file for its slot and view (a `Uint8Array` with a
  buffer of its own measured 234 bytes in Node 22), and 64 KiB for its lines, which are made one at
  a time and are each under the 64 KiB the client reads of one. It shrinks its 496 MiB to that in
  place (`Admission.shrink`), which serves the admission's queue with the rest, so a request
  waiting for room does not keep it at 496 MiB ("a /read-many of one byte read while another
  request waits …", `workspace.test.ts`). A `/read` checks the path length even for a missing ref. It then resolves the ref to a commit (and answers a
  ref that names none as a file not found at once), states the file there, and holds six times
  its size and 64 KiB while the store reads it, as much as the store's read holds
  (`READ_HELD_PER_BYTE`, below), then shrinks to its size and 64 KiB; it reads that commit's file,
  so a branch moved meanwhile cannot hand it a larger one. The trees on the way to the file are
  read as a direct `stat` reads them (Known limits, "Outside the budget"). An `/export` holds one
  file at a time and cannot know the largest before it walks the tree, so it reserves six times the largest file
  the store writes (`fileLimit`, at most 32 MiB) and 64 KiB for the whole walk ("a
  /read holds six times its file …", `workspace.test.ts`). So a read's answer is counted while it streams, and a hundred reads of one byte fit
  where a hundred of 64 MiB would not ("a hundred reads of one byte at once …", "a read's answer
  is counted by the workspace's admission until it ends …", `workspace.test.ts`). The room is
  given back once: when the answer ends, fails or is cancelled, when the request is aborted with
  its answer unread, and when the answer is not pulled for 30 s (`STREAM_IDLE_MS`, the store's idle
  for a fetch or an export, whose own abort ends the store's side without a pull).
  The client closes an export even if the caller returns or throws before asking for the
  first file. An async generator skips its finally block in that case, so the client uses the
  store's `closeOnStreamEnd`. Both streams have zero high-water marks. A queued slice or even
  an empty view of a file would keep its whole buffer alive after the idle timeout, so each
  stream drops the last view as it hands the piece on (`pumped.test.ts`, “a stalled reader …”).
  `asyncGeneratorToReadableStream` ends on one `AbortSignal`, which fires its listener once ("a
  read's room is given back when its request is aborted …", "an answer held for more than it turns
  out to need …", `workspace.test.ts`). It hands its answer on in pieces of at most 2 MiB, one a
  pull, as `pumped` sends them, so its idle time counts from the reader's last piece and not from
  the last file: a reader that takes a 32 MiB file at under 1 MiB/s, slow but steady, keeps its
  room ("a reader that takes one 2 MiB piece of a 16 MiB answer every 60 ms …",
  `pumped.test.ts`). An answer ended while its generator is reading (the request aborted, the
  idle time passed) gives its room back once that read settles, since the read's bytes are held
  until then ("an answer aborted while its generator reads …", `pumped.test.ts`). RivetKit 3.1.1 pumps an answer's body to the engine and
  cancels it when the engine drops the receiver (`pumpResponseBody`, `src/registry/native-http.ts`),
  but a receiver that is alive and stops reading leaves the pump waiting on its write, which the
  idle time ends. A
  store error crosses as the store's codes (`runStoreAction`, `userErrorOf`: `conflict`
  with the ref and both tips, `busy`, `limit`, `invalid_input`, `not_found`, `read_only`), not
  Artifacts' codes, since a workspace has none of Artifacts' rules; a request's caller gets the
  store's error of that code, as the client's `commit` gives a commit's. A write schedules gc as the repository actor's
  do (`gcAfterWrite`), and a wake schedules it soon if it is due. A host forks a workspace with
  `forkWorkspace`, Rivet's actor fork of the workspace's own actor retried while Rivet answers
  "overloaded", as the namespace forks a repository, without the namespace (`forkActor` in
  `overload.ts` reads Rivet's fork refusals for the namespace, the app host and the workspace, and
  `RIVET_MAX_FORK_DEPTH` is its one constant): past Rivet's fork depth (16) it refuses with
  `LimitError`, since the namespace's fallback, a clone through the
  repository actor's `/bundle` and `/clone` requests, belongs to the repository actor, and onto a
  name that has an actor it refuses with `ConflictError`. A `commit` travels in one message. Binary files expand to base64,
  leaving about 24 MiB for their contents. Text travels directly and its size depends on UTF-8
  encoding and JSON escaping. Paths and other fields share the message budget. RivetKit's client refuses a larger message before sending it as
  `rivetkit.internal_error` ("too large buffer", bare-ts's 32 MiB), so the workspace client's
  commit and the app host's (`sendableCommit`, `wire-commit.ts`, written once) refuse it first with `LimitError` when the commit's JSON is over 32 MiB less
  64 KiB (`MAX_WIRE_COMMIT_BYTES`): the CBOR RivetKit sends is no longer than that JSON for strings
  under 64 KiB (a key and its value each gain at most one byte of header over their quotes, and lose
  JSON's `:` and `,`), at most 3 bytes more for each longer string, of which a message holds at most
  512, and the 64 KiB covers that and the envelope ("errors over a real engine …",
  `workspace-engine.test.ts`). A `commit` as it travels
  (`WireCommit`, `wire-commit.ts`, the app actor's too) is hostile input: its changes are text or
  null, its bytes strict base64 (a string Buffer's base64 gives back unchanged, so no padding left
  out and no character skipped), a mode is for a path it writes, never one it deletes, and a path is in its changes or its
  bytes, not both; anything else is `invalid_input`, the caller's, before the store sees it, which
  checks the rest of the commit as it checks one made in process.
- **A workspace has a read-only git URL**, `<public URL>/_workspace/<its name, percent-encoded>.git`
  (`workspaceRemote`; no namespace's name begins with `_`, so it is no repository's), for git's
  fetch, clone and ls-remote. The front door sends its `info/refs?service=git-upload-pack` and its
  `git-upload-pack` to the workspace actor by its key, asking no namespace, with the Basic password
  or Bearer token as `x-grove-token` (a client's own `x-grove-token` is not sent on), and answers
  `git-receive-pack` and its advertisement itself with 403; the actor serves git with `gitHttp` and
  read-only `Access`, so it refuses a push too. The workspace checks the token itself against its
  read token (`readToken`), comparing the two's SHA-256 digests with `timingSafeEqual`, and answers
  401 to none or any other. The token is 32 random bytes kept in the actor's state with the actor's
  key, saved before it is returned. Concurrent readers await the same save in the actor's
  temporary variables. If persistence fails, all waiting calls fail, the previous state is
  restored and a later call retries (`workspace.test.ts`). An actor whose key is not the one stored with the token makes a
  new one before it answers, so a fork, whose key is its own whatever of its source's state Rivet
  copies, never takes its source's token. A workspace that does not exist is the gateway's 404. The
  token is never revoked or rotated, and a workspace has no Artifacts codes, tokens of several
  scopes or lifecycle: a host that must cut a reader off forks the workspace and drops the old one.
  *Tests:* "a workspace serves git's upload-pack to its own read token alone, which a fork does not
  inherit, and never receive-pack" (`workspace.test.ts`), "a front door sends a workspace's fetch
  to the workspace actor by its key …" (`front-door.test.ts`), and "a workspace and its fork clone
  through the front door with each one's read token, by git's reading their histories, …" and "… and
  read tokens outlive grove's process …" (`workspace-engine.test.ts`).
- *Tests of the workspace actor:* `test/workspace.test.ts` (among them "an export of 24 MiB, past what one action's
  message holds as base64, streams every file whole", "an export its caller stops reading releases
  the workspace, so gc deferred while it was open then runs" and "a store error reaches a request's
  caller with the action's code and message, and paths over 32 MiB are refused as a limit", and "a
  branch is made, moved and deleted through the workspace actor …"),
  `test/workspace-engine.test.ts`, the same calls against a real engine (a 20 MiB file read whole by
  all three requests and judged by git, eight clients racing on one tip, sixteen forks of forks and
  a seventeenth refused, a sleep and a restart on the same storage), and `test/upkeep.test.ts` in
  grove-rivet.
- `sqlite-settings.ts` checks RivetKit 3.1.1's undocumented
  `RIVETKIT_SQLITE_OPT_VFS_PAGE_CACHE_CAPACITY_PAGES` setting on first wake and warns if ignored.
- With `GROVE_LOW_MEMORY=pager`, `scripts/dev.sh` sets the SQLite pager budget across the
  process to 48 MiB and keeps the 1,024-page VFS cache. The [post-push measurements](perf.md#paired-git-runs-and-memory-after-a-push-2026-12-12)
  track the pager separately because releasing pages may leave memory in the process.
- `scripts/dev.sh` and `scripts/quickstart.sh` load tsx directly in Node to avoid keeping npm and
  the tsx launcher in the container. The [startup comparison](perf.md#direct-node-startup-and-publishing-a-checked-pack-2026-12-12)
  measured the server before creating a repository and again with ten clones.
- `scripts/dev.sh` starts the server with a young heap of 4 MiB a half (`--max-semi-space-size=4`)
  and glibc's mmap threshold fixed at 64 KiB (`MALLOC_MMAP_THRESHOLD_=65536`): a push and a clone
  make garbage at the rate they read (each chunk's hex text, twice its bytes), Node's default young
  heap let V8's heap reach 190 MiB with 90 in use during workerd's push, and glibc's default
  threshold rises with the largest block freed, after which freed buffers stay in its heap. In a
  container without RivetKit workerd's push peaked at 335 to 341 MiB without the two and 184 to 196
  with them (docs/perf.md); not yet measured on Rivet. `GROVE_NODE_DEFAULTS=1` leaves both out.
- `startGrove` caps the cold-store data block cache of the engine it starts at 32 MiB
  (`RIVET__STORAGE__COLD_STORE__BLOCK_CACHE_BYTES`, set in its process's environment before the
  registry starts the engine, unless it is set already; RivetKit 3.1.1's default is 512 MiB), so
  every grove server has it, `scripts/dev.sh`'s instances, those `bench.sh` starts and
  `quickstart.sh`'s alike ("the embedded engine gets two arenas …", `start.test.ts`; "grove
  started with no engine of its own has given the engine it starts a block cache of 32 MiB",
  `workspace-engine.test.ts`). The engine inherits the process's environment, and that is the one way
  in: RivetKit 3.1.1 hands the engine it spawns no environment of its own (its serve config,
  `JsServeConfig`, names the binary, host and port, and `engine-process` starts it with the
  process's environment), so the variable is set for the whole process; a self-hosted engine
  (`SELFHOST=1`) is not changed by it. The block cache is shared by every database of the
  engine's process and keeps entries across an actor's sleep, so it fills with what was written and
  read: after three workerd-sized pushes, two default instances held 805–811 MiB of engine anonymous
  memory and one instance with the block cap alone held 192 MiB; its three push and three clone times
  showed no clearly resolved cost for that workload (docs/perf.md). The unflushed memtable budget
  remains at 1 GiB: one instance with it capped alone at 64 MiB showed no reduction in engine peak or
  retained anon for this workload, and SlateDB pauses writes while unflushed bytes exceed it. `GROVE_ENGINE_DEFAULTS=1` leaves RivetKit's default
  (`scripts/dev.sh` passes it on to the server, and `bench-server.sh` to `dev.sh` on the server).
- On Linux with at most four CPUs available to Node, the embedded engine uses two jemalloc
  arenas. Grove uses `os.availableParallelism()`. With the CPU set fixed at 0–11 on
  Docker Desktop (Linux arm64, cgroup v2), Node 22.24.0 and 24.22.3 both reported 12
  without a quota and 2, 4 and 5 with `--cpus=2`, `--cpus=4` and `--cpus=5` respectively.
  Fewer arenas leave fewer separate pools of free memory after a push. A 500 ms
  dirty-page decay and zero muzzy-page decay let jemalloc return unused pages sooner.
  Decay controls reclamation over time and gives no deadline or upper bound on memory.
  The [engine measurements](perf.md#embedded-engine-memory-after-a-push-2026-12-12)
  cover a four-CPU host. Larger hosts keep their arena count by default to avoid extra contention.
  On larger Linux hosts, `GROVE_LOW_MEMORY=engine` selects the same two arenas and decay
  settings without changing the SQLite pager budget. The [memory modes](development.md#memory-settings)
  are mutually exclusive. `pager` and `1` adjust only SQLite through `scripts/dev.sh`.
  On [12 CPUs](perf.md#embedded-engine-memory-on-12-cpus-2026-12-12)
  the engine held less memory after a push, but some concurrent clones took longer.
  Both startup paths set `_RJEM_MALLOC_CONF` in the Node process before RivetKit starts
  the engine. Other children inherit it too. An existing value wins, including an empty
  one. `GROVE_ENGINE_DEFAULTS=1` skips both the allocator and the block-cache settings.
  Connecting to a configured endpoint leaves both settings alone.
- `grove-rivet` writes logfmt directly to stdout because RivetKit 3.1.1 shares one log level across
  its JavaScript and native layers.
- The front door (`front-door.ts`) asks the namespace actor once a request (`gitRoute`) for the
  repository's id and for what the request's token may do, and sends the request to the repository
  actor by its key (`rvt-method=get`, `rvt-key`), with that answer as `x-grove-access` (`read`,
  `write`, or absent for none). `Authorization` is not sent on (Rivet's gateway consumes it as its
  own token). The front door sends on only the headers it names and no query parameter but
  `service`, so a client can neither claim an access nor inject `rvt-*` parameters ("a front door
  takes a Basic password as the token, and sends no access of a client's own claiming …",
  `front-door.test.ts`). A request is one call to the namespace and one to the repository, where
  looking the actor's id up and checking the token from inside the actor made it four. The namespace
  answers from one statement, the repository's row joined to the token's ("a git request's route
  and its token's access are read in one statement", `artifacts.test.ts`). A failed lookup is
  answered by its code alone, never its message: 404 for RivetKit's `actor.not_found`, an Artifacts
  code's own status for a `user` error that carries one, 502 for anything else, so a host failure
  whose message says "not found" is not blamed on the caller ("a front door answers a host error
  whose message says not found with 502 …", `front-door.test.ts`).
- **The front door keeps a connection to a namespace it has just asked, and still asks on every
  request** (`kept-routes.ts`). A stateless action is an HTTP request the engine routes by the
  actor's key each time; the same action over an open connection costs about half the time and
  CPU (docs/perf.md). No answer is remembered: each request sends `gitRoute` again, over the
  connection, so a token revoked between two requests is refused on the second ("every request
  over a kept connection asks the namespace again …", `kept-routes.test.ts`). A request made while
  the connection is being opened is a stateless action as before. An error the namespace itself
  answers over the connection (RivetKit's `actor.not_found`, or one of the Artifacts codes the front
  door gives a status of its own) is the request's error. Anything else falls through to the stateless action, which only
  reads and so may be asked twice, and the connection is disposed: a rejection that is not the
  namespace's answer (RivetKit rejects every waiting action on a connection-level error without
  leaving `connected`, and a connection's action is not retried where a stateless one is, "a
  rejection over a connection still open …"), no answer within 2 s (`LINK_ANSWER_MS`: the client
  has no ping and no deadline of its own, so a socket that died silently would stall every request
  of its namespace, "a connection that does not answer within the deadline …"), and a connection
  RivetKit reports `disconnected` or `idle` ("a connection RivetKit reports lost …"). A connection
  is opened only after a call to that namespace succeeded, so a disposed one is replaced by the
  next request that is answered; at most 64 are kept (a namespace beyond them is asked
  statelessly), and one unused for 10 s is closed: an open connection keeps its actor awake, and a
  namespace nobody is asking must be able to sleep.
- **The repository actor checks no git token itself.** It takes the `x-grove-access` header's word
  ("a git request has the access its x-grove-access header names", `admission.test.ts`), as it takes
  an action's (`commit`, `updateRefs`) and `/bundle`'s, which never carried a token. The front
  door's `gitRoute` call is therefore the only check between a git client and a write: a request
  that reaches the actor's gateway by any other way writes with a header it sets itself. The
  gateway is Rivet's engine (`RIVET_ENDPOINT`, port 6420 in `scripts/selfhost.sh`), and it lets in
  whoever holds the engine's token (`rvt-token`), which `start.ts` takes from the endpoint and, when
  the endpoint names none, sets to `default`. So the engine's port must be reachable only by
  grove's own processes, and a deployment that exposes it must set a token of its own: whoever can
  reach it with the token can read and write every repository, as they could before through the
  actors' actions.
- The front door answers protocol 2's capability request (`GET info/refs?service=git-upload-pack`
  with `Git-Protocol: version=2`) itself once the namespace has found the repository and given the
  token read access: the answer is the same bytes for every repository (`uploadPackV2Advertisement`, which `gitHttp` answers with too),
  so a fetch, a clone and an ls-remote each reach the repository actor once less. Any other
  advertisement, and that one without read access (the actor's 401), goes to the actor.

## Many repositories in one database (`grove-fleet`)

[`packages/fleet`](../packages/fleet) keeps many repositories in one SQLite database, on Rivet in one actor, and stores an object they
share once. Each is an ordinary `Repository`: `scopedSql` hands it a database in which it is alone, by rewriting each statement of
`statements.ts` to one repository's rows. A statement it has no scoped form for is refused, not run as it is. The store's own tests
run against it with `GROVE_FLEET=1`, beside two neighbours whose rows mislead whoever reads them; the 14 that fail set up or inspect
the tables of a repository's own database.

- **A repository reads and changes its own rows alone.** `fleet_held` says which repository holds which object, and a read joins it.
  An object another repository holds is, to this one, an object nobody has: by id, in a fetch, as a branch's tip, or named in a push
  that does not send it. What still tells is time: a write of bytes a neighbour stores writes fewer pages. Put repositories whose
  owners must not learn even that in stores of their own.
  *Tests:* "by id, by a fetch, by a branch, or by a push that names them without sending them" (`fleet.test.ts`), and "no statement of
  the store, scoped to one repository, scans a table all repositories share" (`plans.test.ts`).
- **Two objects are one only if their SHA-256 is.** An object's git id is a SHA-1, and the core's hash does not detect collisions, so
  `fleet_pool` is unique on the id and the SHA-256 of type, size and body, taken from the bytes stored. A planted collision stays its
  planter's. *Test:* "a planted object with a colliding SHA-1 id is not read by a neighbour that stores the real one".
- **An object goes with its last holder**, in the transaction that takes it from that holder.
  *Test:* "keeps one copy of a template, and drops an object with its last holder".
- **gc unpacks small packs** (`unpackRows`), since only an object stored alone can be shared. It is a pass of its own after the collection
  (`unpackSmall`), because a gc of a clean repository plans none of its live packs. One query picks the packs of at most 2,000 entries whose
  objects take no more than 64 KiB and 8 times the pack's bytes, or a push of 100 versions of a 4 MB file would grow from 4 MiB to 386 MiB.
  An entry's loose row is written and its index row deleted in one transaction, so no object is stored twice. A pack that takes several
  transactions first has its deltas name their bases by id, so that a delta still finds a base that left before it.
  *Tests:* "gc leaves a pack whose objects would take far more room unpacked" and "shares a pack that takes several steps to unpack, killed at
  each transaction and run again …".
- **Whole bases stay with their repository** (`fleet_whole_bases`): they are a cache of packed objects, and those are not shared. A fork
  copies them. *Test:* "a file edited in each of 40 pushes reads at every version …".
- **A gc does not empty the pack cache**, as a repository's own does: all of a fleet's repositories share one, and each gc would make the
  others read again. It holds 32 MiB at most, and pack ids are never reused.
- **Transactions that arrive together share a commit** (`groupedSql`). Rivet answers a commit once it is durable, about 7.6 of the
  11 ms a small commit took, and an actor waits for one at a time. Each transaction runs in a savepoint of the shared one and is
  answered after the shared commit; one that fails is rolled back alone. A group closes at 64 transactions, 8 MiB of parameters or
  25 ms, so a reader waits no longer than that and one commit. If the commit fails, all of them do. A handle refuses statements once
  its transaction has ended, so none lands among a neighbour's. *Tests:* `group.test.ts`.
- **A transaction's writes go with its next read** (`togetherSql`). One store runs its commits one after another, and each statement is a
  trip from JavaScript to SQLite's thread and back, about 0.2 ms on Rivet, so a small commit's 14 trips are now about 7. The store's own
  writes are held and sent before the next read, or with the savepoint's end, as one text with their values written in, since Rivet takes
  several statements only without parameters. A statement of the host's is never held. A held write that fails undoes its transaction even
  if the error was caught. Values over 64 KiB, or that a literal cannot hold exactly, stay parameters. A database that runs one statement
  a call is asked once and then gets one a call. If Rivet comes to keep compiled statements, measure this again: a text with values in it
  is new each time. *Tests:* `together.test.ts`.
- **A fork copies rows, not contents**, in one transaction: which objects are held, refs, settings, live packs. It is writable though
  its source is read-only. A source of over 20,000 unpacked objects or 32 MiB of packs is refused, as its copy might pass the 32,768
  pages Rivet takes in one transaction. *Tests:* "a fork" (`fleet.test.ts`).
- **A removal can stop anywhere and be repeated.** It marks the repository `emptied`, which refuses every write, then deletes 500
  objects a transaction, then the rest and the name. The objects of one repository lie all over the shared table, so in one
  transaction 60,000 of them touched 34,837 pages. Whoever still holds the `Repository` is refused from then on.
  *Tests:* "a removed repository" (`fleet.test.ts`).
- **One name is one `Repository`** while anything uses it, a clone still being sent included: its lock is what keeps gc from a pack
  being read. The fleet keeps the 64 used last and finds others through a weak reference to their `Sql`, which a stream holds. All
  share one pack cache; pack ids are never reused. *Tests:* "a repository in use is the same one …" and "gc waits for a clone still
  being sent …".
- **`replaceEverywhere` commits a file's replacement to the default branch of each repository whose tip has it**, 64 at a time, each
  with `expect`, so a commit that lands meanwhile is kept. Equal folders are read once for all repositories. A repository it cannot
  change is listed with the reason and does not stop the others: over 1,000 paths, a path over 4,096 bytes, folders 256 deep or over
  4 MiB of them. Links and submodules are left alone. Run again, it does what is left.
  `onReplaced` hears of each commit once it can be read, and what it throws is ignored, since the commit has landed. *Tests:* `replace.test.ts`.

The planner is told each table's shape by fixed rows in `sqlite_stat1` (`FLEET_STATISTICS`), so that a lookup by id starts from the ids
asked for. Without them SQLite read all a repository holds.

**Limits.** One actor runs one transaction at a time, so repositories that write much at once belong in several stores. A repository
with a long history of large files gains nothing here and is better in a database of its own.

## The paths

**Push** (`git push`)
1. `gitHttp` (`git-http.ts`) reads the ref commands off the front of the body (within 1 MiB, as
   they arrive: it tries to read them each time what it holds has doubled, so a body sent a byte at
   a time costs two readings of it at most), then calls `repo.receive` (`repository.ts`) with the
   rest of the body as a stream: a share of the lock, a push's meter. A first piece that holds the
   commands whole is read where it lies and the pack after them handed on as a view of it; otherwise
   the commands are copied once, into room for the limit and one pkt-line. The body is not gathered:
   what is held of it at once is one piece the host handed over and the writer's blocks below. The
   body counts against 64 MiB as it arrives (`PushBody`, grove-git's `http-body.ts`), a gzipped body's own bytes
   as well as what they inflate to; past it the push is refused as over the limit.
2. `receive` (`receive.ts`) feeds the core's `pack::Stream` (`format/ingest.ts`, through the Rust
   addon) each piece as it comes, 1 MiB at most a call. The stream parses each entry's header,
   then hashes each whole object as it inflates. For a body it keeps, each step hashes only the
   bytes just appended. For a blob too large to cache, it hashes from a 32 KiB scratch buffer.
   A delta inflates to instructions. The stream hashes the result after applying them, immediately
   if the base is in its cache of resolved objects (16 MiB, below). A base the cache let go is built again
   from the bytes already fed: the stream asks for them back (`read`) and checks them against the
   CRC it kept of the entry. A ref-delta, and a delta whose base is one, waits for the end of the
   pack, where the stream finds its base in the pack or asks for it outside (a thin pack's), in pack
   order. The bytes the stream took go into the pack as they are (`PackWriter`, `packs.ts`), 32 chunks
   a transaction under a `packs` row in quarantine, the row made with the first transaction; a read
   back is answered from the bytes not yet written or from the stored chunks. One `located` row an
   object, as objects resolve: the first 2,000 in a transaction (`LOCATED_INSERT_ROWS`) and, once the
   pack's row is written, 10,000 a transaction (`LOCATED_TRANSACTION_ROWS`). The reader hands
   each entry to the writer synchronously and waits whenever the writer flushes a batch
   before handing it another entry. The pack's end is one transaction: its last
   chunks (32 at most), its length and its last index rows. A push under 8 MiB and 2,000 objects has
   written nothing by then, and the bytes it holds are within what a push is admitted for
   (`PUSH_HELD_BYTES`), so its pack's end, the row included, is the start of the transaction that
   moves its refs (step 3): one transaction a small push, where the check reads the pack through the
   rows that transaction wrote (on Rivet a transaction's commit cost 6 to 7 ms and a statement 0.2
   to 0.9, docs/perf.md; "a push whose pack is under 8 MiB and 2,000 objects runs one transaction",
   `batches.test.ts`). A statement of the pack's end that fails there refuses the push as a pack
   that could not be stored does, and a later one fails the request, as the ref transaction's did;
   either rolls the whole push back. A move the transaction refuses is neither: the transaction
   commits with no ref moved and the pack dead, as the two did ("a small push whose ref move is
   refused on a host with no push hook …", `batches.test.ts`), and "push stored" is logged once
   it has committed. A host that set a hook to stop a push between its pack and its
   refs (`Hooks`, which tests and `GROVE_TEST_HOOKS=1` set) gets the pack stored first, in a
   transaction of its own ("a small push on a host that stops pushes between their pack and their
   refs runs two transactions", `batches.test.ts`). A commit's, tree's or tag's bytes cross to
   JavaScript, a batch's in one buffer, and are offered to the push's check 1 MiB at a time
   (`Check::offer`, `checked.ts`, `OFFER_RUN_BYTES`), which checks each as git's fsck does and keeps what it names,
   4 bytes a name, and not its bytes; the push keeps no body, and each offered body is charged to
   the request's bytes as one answered is. A blob's bytes never cross. Nothing is deflated: step 0 put the deflating of
   resolved objects at 85% of reading workerd's pack (40.9 s against 6.1 s). The stream holds back
   the last 20 bytes it was fed until more come or the pack ends, so an entry that runs into the
   checksum is cut short at that entry and bytes between the last entry and the checksum are junk,
   as a reader that saw the whole pack says. A push that fails before its refs, for any reason (a
   limit, a malformed pack, a body cut off or stalled, a duplicate), deletes its pack; one that
   cannot (a crash) leaves it in quarantine, which gc deletes whole.
3. One transaction moves the refs (`refs.ts`): for each, compare-and-set, then the push's check
   (`format/checked.ts`) walks from the ref's new commit over what the pack's objects were offered
   as, asking the store only for what was not offered (a blob's type, an object stored before), on
   one graph that all the moves share, so each object is walked once. An offered object no ref
   reaches is never judged, as one never asked for was not. Offers that would take the check past
   `CHECK_BYTES` are dropped with the graph they built and the check reads the push's commits and
   trees back from the stored pack, as it did before offers (workerd's push: 506 statements and 7.9
   s offered, 862 and 9.4 s read back, docs/perf.md). A commit made through the API keeps its few
   new objects' bytes instead (`PushedObjects`) and hands each to the check once (`handOver`); the objects a landing move found whole leave quarantine and their
   pack goes live (invariant 1), or the pack is marked dead. The answer is Git's report-status. The
   host broadcasts what moved only after the commit or ref-update transaction is durable, so a
   listener never sees a change a rollback undid.

Grove keeps the part of an oversized body that fits because a push's ref commands come first.
After any refusal it reads the rest of a plain body, up to twice the limit, so Git has time to
receive the answer, and a body found over the limit there is answered as over the limit, whatever
the stream refused first; no ref has moved then, since refs move only once the whole body has been
read and judged. A plain fetch cancels at the limit. Git matches each report-status line by its ref
name, so grove keeps that name whole and trims the reason to fit the pkt-line.

A push's lock share is held while its body arrives, so a slow pusher keeps gc waiting (gc defers and
tries again) for as long as the body's deadlines allow: 8 minutes in all and 30 s between reads,
whether or not a budget admits the push.

A pack the input broke (an `InputError`, which is what an addon error blamed on the input
becomes) is refused: grove logs the detail and tells the pusher that the pack could not be stored.
One over a limit is refused with the limit's text. Any other error while the pack is stored (a
storage error, an error the addon blames on the host, its panic, a broken invariant) is not the
pusher's fault and can reveal SQL or host details, so the push throws it unchanged to the host's
own error path and tells the pusher nothing (`receive.ts`, `test/stored.test.ts`).

**Fetch** (`git clone`, `git fetch`)
1. `gitHttp` answers the advertisement; under protocol v2, `ls-refs` lists the refs.
2. `fetch`: `repo.have` (`select.ts`, `commonCommits`) finds which haves a ref reaches. Its walk
   from the refs (`format/reached.ts`) reads ahead of what the walk asks: one query of the parents
   index names the nearest ancestors of the ids asked, 32 the first time and twice as many each
   time after, up to 400 (`REACH_AHEAD_IDS`, `READ_BATCH_IDS`), and their bodies are read with the
   ids asked and kept, within 1 MiB (`REACH_AHEAD_BYTES`), for the steps that ask them, so a have
   16 commits below a branch costs 2 queries and not 17. A body read ahead is charged to `reach`
   when it is read and not again when the walk asks for it, and is read only if what the step
   asked still fits beside it, so `REACH_BYTES` bounds what a have list makes the store read,
   asked or ahead, and a walk is refused at most 1 MiB of bodies sooner than it was; a query of
   the parents index is charged to the request's bytes, 100 for each id it may name, and is not
   made when they do not fit ("a have no ref reaches, on a reach budget of 4,000 bytes", "a look
   ahead of 32 ids", `reached.test.ts`). After two queries in a row that name nothing new
   (`REACH_AHEAD_TRIES`: a repository with no parents index, or tags, which have no row in it) the
   walk reads a level a query, as before.
3. `repo.send` (`send.ts`): refuse a want no ref reaches (`unreachable`). Then, for a clone of a
   clean repository, send the stored copy (below). Otherwise walk: choose the objects
   (`format/selected.ts`: the commits the client lacks, walked down to where they meet its history, then
   the trees and blobs it lacks, below), add the tags if asked, plan which go as stored deltas, and stream
   each object's stored bytes (`format/pack-write.ts`): 65,536 planned objects at a time
   (`SEND_WINDOW_OBJECTS`), 400 a query to find where each is stored, the packed ones sorted into the
   order they are stored and the loose ones after, so the window reads its chunks in sequence rather
   than in the walk's order (on workerd's `main` the walk's order read the pack's chunks 60 times
   over); then runs of at most 8 MiB of stored bytes (or one larger object), each read and sent before
   the next is read. A packed entry's stream is sent as it is, whole or as the delta it arrived
   as, unless the plan sends a packed delta whole (its base is neither sent nor the client's, or its
   chain is past 50), when it is resolved and deflated; a delta whose base comes later goes as a
   `REF_DELTA`, which git resolves wherever in the pack its base is. Loose objects go whole: one
   query brings the small ones' bytes, the larger are read 8 MiB a query.
   A round queues each have once when it first marks it, and removes haves and duplicates
   from the wants. When the wants run out, only pending haves need a commit-time cutoff.
   At the handoff to planning, converting the flags into send positions consumes the flags
   vector before the plan reserves its marks and bases (`out_of_memory.rs`).
   A selection sends more or fails, never less than the wants reach and the common commits do
   not: its walk of the wants stops only at a commit a common commit reaches, the commit-time
   cutoff only leaves fewer commits had. What it needs to send the wants and cannot read (a
   commit or tag of the wants' history, an object the wants reach that is missing, an id trees
   name both as a file and as a directory) refuses the fetch; what it only uses to send less
   (a commit at the border of what the client has, or a tree of the client's, that is missing or
   is not what its name says) makes it send more instead. A tag include-tag might add whose
   header does not parse is left out, and the fetch goes on.
   With common commits, the trees to send are read beside the client's, a depth a query: a tree of
   the client's (a tree of a commit at the border of what it has) is read only where the wants have
   a tree it lacks under the same path, so a fetch reads the trees on the paths that changed and
   not every tree of the commit the client has (`TreeMode::BesideTheClients`, `walk/select.rs`;
   paths are told apart by 8 bytes of a SHA-1 of their names, and two paths that share one only
   read a tree more). Everything a tree of the client's names is the client's, read or not, and
   what was chosen before a tree read later showed the client has it is kept back. Which of the
   client's trees are read can depend on the order a depth's trees are read in (a name already
   chosen to send is not looked at again), so two orders can send different objects; each sends
   everything the client lacks. This is the walk of git's own `pack-objects --sparse`, which
   `git upload-pack` uses by default (`pack.useSparse`): what the client has only under a path
   whose tree was not read is sent again, so a directory renamed and changed in one commit sends
   its unchanged files, as git's does ("a commit that renames a directory and changes a file in
   it", `git-http.test.ts`). That is more, never less: for each of the 74 selections of
   `select-vectors.bin` real git packs the same objects with `--sparse`, but for four where grove
   sends more, three of them exactly what it sent before this walk and the fourth more than git
   before it too (`walk_select_git.rs`, which also holds each selection to what git says the wants
   reach and what it calls the client's to what git says the haves reach). The 42 unchanged vectors pin the former TypeScript walk's order and plans.
   For the other 32, the fixture records the objects git packs and the objects reachable from
   the haves. The native test checks the fixture against git on every run. The same sets are
   available to the 32-bit tests without spawning git. Only the tree phase owns decoded
   names, and only the walk beside the client's trees keeps paths. Both release their
   storage against the walk's budget before tag processing begins. A fetch with no common commit reads every tree of the wants, as before.

**The clean clone.** `meta.clean` says that every object a ref reaches is stored once, loose or in a
live pack, and nothing else is published: no object stored twice, nothing unreachable. A fetch takes the stored copy when it has no common commits, the client speaks
`ofs-delta`, its wants include the object of every ref (as `git clone` asks; a fetch of some
branches, or of `refs/heads/` and `refs/tags/` alone in a repository with other refs, walks), and,
read in one transaction (`Db.storedCopy`), the repository is marked clean and has nothing in
`quarantine`. That transaction also reads the live packs (their ids, sizes and the object count in
each pack's own header, and the index rows of a pack in `thinned` only: counting a pack's rows reads
every page of its index, each a fetch on a fork or after a wake) and the highest rowid of `objects`. The stream writes a header with
the sum, then each of those packs' entries: a pack whose rows are all still there as its chunks are
(`PACK_HEADER_BYTES` to the trailer, 4 chunks a query, past the cache), a pack gc deleted entries from
by its rows in order, each ofs distance rewritten to the bytes now between the entry and its base
(`spliced`); then the loose objects up to that rowid, whole; then the SHA-1. Pushes and file-API
commits share the lock with the stream: what lands while it is read is a new pack or a higher rowid,
so the count and the bytes stay the snapshot's (the review's O2). Its deltas are the stored ones, so
its chains are as deep as the pushers made them, which git's index-pack takes.

When the mark changes, all in the transaction of the change, so a crash never leaves a stale mark:
- An empty repository is clean (`initSettings`). A repository made before the mark is not until gc.
- Every ref transaction (`moveRefs`: pushes, file-API commits, `updateRefs`, a seal's drops, a
  clone's bundle) forgets the mark if a move may have left history no ref reaches (a deletion, a
  force-push: the moves that set `gcNeeded`). It has not if every tip it left is still a ref's, or is an
  ancestor of the default branch or of a branch the same transaction moved, found within 4,096 commits
  of the parent index (`tipsStillReached`): a merged branch deleted, or a branch fast-forwarded to
  commits pushed before, needs no gc (`merged-branches.test.ts`). A push or a file-API commit that leaves objects in quarantine
  (a move refused) keeps the mark but makes the stored copy refuse until gc, by the `quarantine` test
  of the snapshot. A push stopped before its refs leaves a pack in quarantine, which no snapshot reads.
- A pack that a ref transaction makes live may hold objects already stored (git resends an object that
  only older history reaches, such as a file reverted to an old version). The same transaction drops
  those copies (`dropCopies`, `connected.ts`), pack by pack in order of id: a delta stored by offset on
  a copy is pointed at the object by its id instead, then the copies' index rows go. The mark stays. No
  delta can end on itself this way: nothing stored before can lean on a pack nobody could see. The
  pack's bytes still say "by offset", so what sends or copies such an entry writes it as a delta by id
  (`withBaseId`). A pack at least half copies sets `gcNeeded`, so that gc rewrites it. A copy whose
  object is in quarantine is left, and forgets the mark: gc may delete that object, so nothing may be
  pointed at it.
- A gc that walks forgets the mark, if set, before its first write, and its last transaction sets it if
  nothing is left in quarantine or in a pack no push published, and no object is stored twice. gc
  makes that so: it deletes the index rows of every entry whose object is stored loose or in an older
  live pack, and stores whole first what leans on it, as on a dead entry. A gc of a store with the mark
  keeps it (gc, below).
- A fork's database is its source's, mark and all, and as true for it; a seal that keeps the default
  branch only deletes refs (forgetting the mark) and runs gc (setting it again).
- `clear` deletes `meta`.

*Tests:* `resent.test.ts` ("a push that resends what is stored": one copy kept, killed at each
transaction, joined by a later gc, made live by a later push, a loose copy kept, and a mostly
duplicate pack rewritten) and "a push that resends a blob still in quarantine and leans a file on it
keeps the file readable after gc" (`leftovers.test.ts`). `clean.test.ts`: "a clone of what two pushes stored is their packs' entries byte for byte
under a new header", one test for each event that forgets the mark ("the next clone walks, and after gc
the stored copy is exactly what the refs reach", git's fsck and its count of objects the judge), "a
pack gc deleted entries from is sent without them, each ofs distance across the gap and past a header it
shortened rewritten", "a clean clone counts the index rows of a pack gc deleted entries from and of no
other pack", "a store written before gc marked the packs it deleted entries from counts the rows of every
pack it holds", "a live pack whose index rows code that knows nothing of the mark deletes … is counted by
its rows when cloned", "a file-API commit and a push that land while a clean clone streams change
neither its count nor its bytes", "gc killed at each of its transactions … never leaves a stored copy
that sends them", "a push stopped before its refs leaves the repository clean", and the fork's.

Tag peeling usually reads at most 256 compressed bytes of a loose tag; a packed tag's entry is read
whole through the chunk cache, and a tag stored as a delta is resolved. The core needs up to 64 inflated bytes
for the target header. If DEFLATE headers or empty blocks use more of the prefix, the store
charges the whole compressed size before reading the rest.

**Fork**
1. `forkRepo` (grove-artifacts `flows.ts`) records the make in the namespace: a new incarnation id
   and a 60 s lease the runner renews.
2. The host forks the source's actor (`namespace.ts` in grove-rivet: Rivet's actor fork, retried
   while Rivet answers "overloaded").
3. The new repository's `seal` (`seal.ts`), holding its lock alone: record the highest pack id it
   holds (`forkedAt`, gc step 7); with `defaultBranchOnly`, drop the other refs and gc what only they
   reached; then the settings, in the transaction that records `forkedAt` when no ref is dropped. `seal` runs after `fork` rather
   than inside `onFork` because `defaultBranchOnly` walks the graph and runs gc against the open
   repository.
4. `finish` marks the row ready and issues a first token, re-checking that a fork's source is still
   `ready` (OpenOrange clears deleted repositories in place instead of destroying them).

Past Rivet's fork depth (16), the host refuses with `fork_too_deep`, and the fork is a **clone**:
the new repository is made empty, then its actor fetches the source's `bundle` (the refs, then one
pack of everything they reach, made by `send`) and `unbundle`s it as a push (`receiveBundle`), then
seals. A source over the clone cap fails with INVALID_INPUT and nothing is left under the name. A
clone whose request fails starts over once, on a new incarnation.

**gc** (`gc.ts`). While `clean` is set, every object out of quarantine is
reached by a ref and stored once, so what is in quarantine is the garbage, all of it. Such a gc walks
nothing (`planLeftovers`) and does all but step 7's copying in one turn at the lock: it plans from the quarantine table, the live packs that hold an id of it and
the packs no push published, does steps 2 and 5 to 8 below, and never forgets the mark. Its cost follows
what was refused since the last gc and what step 7 rewrites, not the repository, and its result counts no
reachable objects (`reachable` is null). A crash leaves quarantine rows until the rows they name are gone,
so the stored copy refuses and the next gc is asked for. *Tests:* `leftovers.test.ts`: "runs as many
statements for 60 commits of history as for 5", "stores whole the deltas that lean on what dies, and those
further down their chains stay deltas" and "killed at each of its transactions, it leaves every clone and
read as git has them, and says gc is needed until one ends". Without the mark gc walks, steps 1 and 2
beside other requests.

What lands meanwhile can make a dead object live (a branch put back, a blob resent) or lean on one (a
push's delta whose base is dying). A walk of everything goes on from new tips once it is done
(`Marking.more`, `walk::Reach`), asking only for what it has not seen. So gc's last turn first walks on
from the refs as they are, plans the live packs it has not seen (`planArrivals`), and plans again
every pack with an entry the walk now reaches (`replanRevived`), storing or pointing what those need. Only
then does it delete, and nothing can land before it ends. An object stored after the plan is in no
plan, so it is not deleted; if nothing reaches it, the move that left it asked for a gc. `gcNeeded`
counts how often gc was asked for: gc reads it before it walks and clears it, or sets `clean`, only
if it has not changed. If the walk meets an absent object, which a repack or a gc by an older
version may have moved under it, gc starts over in one turn. *Tests:* `gc-meanwhile.test.ts`, and
"over_everything_a_finished_walk_goes_on_from_new_tips_and_asks_for_nothing_twice" (`walk_crafted.rs`).

1. Mark: walk from every ref; every other object and packed entry is dead
   (`format/marked.ts`, driving the Rust core's `walk::Reach` over everything and its `mark`). A
   marking that fails (a commit, tree or tag it cannot read; the walk past 256 MiB; a stored commit,
   tree or tag that trees name only as a file, which the walk never reads) stops gc here, before its
   first write: the database is as it was, the `gcNeeded` mark included
   ([development.md](development.md)). GC also refuses before writing if its separate plan of
   pending changes exceeds 256 MiB. A live entry whose object is also stored loose or in an older live
   pack is a copy. For each live pack the plan finds the entries whose own base is a dead entry, a copy,
   or an id that is dead: they will lose it.
2. Forget the `clean` mark if it is set. Point the deltas that lean on such an entry by offset at it by
   its id. Then store such entries whole as loose objects, in batches, each deleting their index rows in
   the same transaction, so that no object is ever stored twice by it; what is further down the chain
   stays a delta. Then delete the copies' rows. The loose row, or the older pack's, is the one reads
   take, so nothing changes for a reader.
   Storing the whole chain whole, as gc once did, took a store of 40 versions from 0.23 MiB to 8.57 MiB
   when its branch moved back one commit, for good. *Tests:* "a branch moved back one commit …"
   (`repack.test.ts`) and "gc of a branch moved back one commit, killed at each of its transactions …"
   (`batches-delete.test.ts`).
3. Put the dead back into quarantine.
4. Take the live objects in quarantine out of it.
5. Delete the dead from every table, in batches of up to 500 rows and 32 MiB of inflated object
   sizes, packed entries by their row. An object larger than the byte target is deleted by itself.
   After step 6, forget the verdicts (`special`) of objects no longer stored, a refused push's among them.
6. Delete whole the packs no push published (quarantine, dead) and the live ones no row is left in:
   their index rows, then their chunks 256 at a time (64 MiB, under Rivet's 128 MiB of changed pages a
   transaction), then the pack's row. gc never changes a chunk, so a fork, whose pages are its
   source's until written, copies only the rows it deletes and the packs it rewrites (step 7).
7. Rewrite packs, when it pays (`repack.ts`). From the rows step 6 left, a live pack is chosen when
   at least half its entry bytes are dead, three quarters if its id is at most `forkedAt`, and when
   more than 16 live packs are under 1 MiB, those are chosen too. In order of id, at most 256 of them,
   64 MiB and 2^20 entries of what is left in them (and always one), are copied into one new pack in
   quarantine: a header, each entry as it is stored, the SHA-1, and its `located` rows 2,000 a
   transaction. An ofs-delta's distance is rewritten to where its base now is; a ref-delta whose base
   entry was copied before it becomes an ofs-delta to that entry, its delta as it was; a ref-delta
   whose base is elsewhere stays one. A delta whose base has a whole copy ("Whole bases") names it by id
   in the new pack, whichever way it did before, since a chain ends at the whole copy only when it asks by id. Each entry's base comes along or is live elsewhere, since step 2
   stored whole the entries whose base dies. One transaction makes the new pack live and the copied
   ones dead, which are then deleted as in step 6. Step 1 reserves the repack's share of the
   256 MiB plan before the first write. The live pack and entry counts can only fall before
   selection. Reserve 64 bytes per slot of every full page plus a final page, even when empty.
   Each old and new offset pair costs 16 bytes. Reserve for up to 2^20 rows or the largest pack,
   whichever is larger, capped at the original live packs' combined row count. The first pack can
   exceed the row target. A collection can therefore refuse even if fewer rows would survive.
8. Clear the `gcNeeded` mark, or set it if step 7 left packs it would have chosen, and, in the same
   transaction, set `clean` if nothing is left in quarantine or in a pack no push published, and no
   object is stored twice.

Why step 7's numbers (`bench:repack` on this Mac, [development.md](development.md)): a clean clone
makes about one statement a live pack (1,008 for 1,001 packs, 8 for one) and gc about four (4,206),
which at Rivet's 0.3 ms a statement (docs/perf.md) is 0.3 s and 1.3 s; 16 small packs cost a clone
15 statements, about 5 ms there. Only packs under 1 MiB are joined, so a join rewrites at most 16 MiB
and what the last join made, and a pack past 1 MiB is not joined again: a repository in steady use is
never rewritten whole. A run copies at most 64 MiB (30 MiB took 0.15 s here) and 256 packs (1,000
small packs took four runs of about 1 s and 5,000 statements each). Half dead is the review's rule
for a pack of a repository's own. A fork's inherited packs are pages it shares with its source until
it writes them, so rewriting one copies its live part into pages of the fork's own while the source
keeps the old; past three quarters dead that copy is at most a quarter of the pack. A repository
knows what it inherited because a fork's seal records `forkedAt`; a source cannot know it was forked
(Rivet forks its database without calling it), so it applies the half rule, and a rewrite there
leaves the engine holding the old pages for the fork as well. A clone's seal records its own pack
too, which only defers that pack's rewrite to three quarters. Small packs are joined in a fork as
anywhere: each is under 1 MiB. *Tests* (`repack.test.ts`, git's `index-pack --strict` and `fsck` the
judges): "a pack half dead or more is rewritten … and a pack a third dead is kept", "a rewritten pack
holds the live entries as they were stored …", "a fork keeps a pack it inherited two thirds dead,
which its source rewrites, and rewrites one four fifths dead", "more than 16 live packs under 1 MiB are
joined into one …, and 16 are left as they are", "one gc joins at most 256 packs and leaves the rest
to the next, which needsGc asks for", "gc reserves the repack pages and offset pairs before
writing or scanning the survivors"; "a gc that leaves work for the next one
schedules it 10 minutes on" (`upkeep.test.ts`).

The host asks `needsGc` on start and after every write: no `clean` mark, a ref moved off its history,
anything in quarantine, a pack no push published, or more than 16 live packs under 1 MiB. A gc that
finishes always sets `clean` (step 8 leaves nothing in quarantine, in a pack no push published or
stored twice), and it forgets the mark before its first write, so a gc stopped at any transaction
leaves the next start asking for one; so does a push that stores an object again, which forgets the
mark in its ref transaction. *Tests:* "gc joining 18 packs, one mostly dead, killed at each of its
transactions …" and "gc of a push that resent a large blob, killed at each of its transactions …"
(`batches-repack.test.ts`). grove-rivet schedules a gc 10 minutes after a write or after a gc that left work, 1 s after a wake or a seal,
scheduling any replacement alarm before cancelling the previous one so a scheduling failure never
leaves the actor without an alarm (`upkeep.ts`). After a push, the repo actor reports `lastPushAt`
to the namespace actor so `list` never wakes individual repos; the push's answer does not wait for
that report, which the actor stays awake for (`waitUntil`; "a Git push is answered before the
namespace has recorded when it happened", `admission.test.ts`), so a `get` in the few milliseconds
after a push can show the push before's; if that notification fails, only `lastPushAt` remains stale.

**Delete**: the namespace turns the row into a tombstone (the name is free at once, its tokens gone),
then the host destroys the actor; a crash between leaves the tombstone, which the host's recovery
(`finishDeletes`) destroys: grove-rivet's on the namespace's next wake, OpenOrange's beside its next
binding call. OpenOrange can't destroy an object, so it empties the database (`Repository.clear`),
which then refuses every write.

Which format work is in Rust: everything that reads bytes a client sends (requests, packs, the
push's check), the walks, and a published tag's target, read from the start of its stored stream.
The file API's tree and commit helpers stay in TypeScript (`format/objects.ts`): they read only
stored objects, and their commit reader is lenient on purpose, because older pushes stored commits
the strict one refuses (a parent line that is no id), which `log`, `read` and `stat` still read.
Commit parsing copies object IDs from the byte buffer because a sliced string can retain a
whole commit's text while a walk holds its IDs.
The walks' drivers inflate bodies in Node's zlib, packed entries' streams too: `flate2`'s pure-Rust
inflate takes about twice as long for a small object (4 µs against 2), which made a fetch's walk 12%
slower (docs/perf.md). A stored delta is applied in Rust (`applyDelta`), which bounds its result by
the size the index row gives.

The walk drivers reuse a buffer up to 8 MiB and send larger answers separately. A larger answer briefly holds two
copies of its body, one from zlib and one in the record.

**Reads** (Cloudflare's `log`, `readCommit`, `readTree`, `readBlob`, `readFile`): the host checks
the arguments (`logOpts`, `checkHash`, `fileArgs` in grove-artifacts `input.ts`), then `reads.ts`
calls the store's `log`, `readCommit`, `readTree`, `readBlob` or `read` and turns the result into
Cloudflare's shape. The store reads only what a ref has reached, so a refused push's objects and a
fork's dropped branches stay hidden. In grove-rivet they are the repo actor's `artifacts*` actions.
The actor sends base64 strings for file and blob bytes. The CLI keeps its text and base64 output
modes. The actor is keyed by its incarnation,
so a handle read before a delete never reaches a repo made later under the name. `info()` is the
namespace's `info(name, id)`, a lookup of that incarnation.

The file API preserves untouched tree names as bytes, including names that are invalid UTF-8.
It refuses lone UTF-16 surrogates in lookup keys because SQLite would replace them with U+FFFD
and could match a different name. A diff charges every visit to a tree, even when it reuses
cached entries. The same subtree can appear at many paths.

A file API change may set its file's mode: `100644`, `100755` or `120000`, a symbolic link whose
content is its target; one without keeps an executable executable and writes anything else as
`100644`, so writing text over a link makes a file. The check every ref move runs (invariant 1)
judges a link as it judges one pushed: one named as git takes `.gitmodules` is refused as git fsck
--strict refuses it, and one named as `.gitattributes` too, where git only notes it (Known limits).

A file API commit's committer is its author unless the caller names one, and validation charges
both identities, the author's twice when it is both. Its time is the call's, in UTC, unless the caller
sets one: seconds from 0 to 2^53 − 1 (git fsck refuses a negative date) and an offset in whole minutes
of at most 99:59 either way, the most four digits of hours and minutes hold (fsck refuses a zone of
other than four). A name or an email with `<`, `>`, a newline or NUL is refused, as fsck refuses the
ident it would make; one time serves author and committer, so the same input makes the same commit id
in any repository with the same tip. To detect overlapping changes regardless of property order, validation sorts with path
separators treated as NUL. The bytes for `-` and `.` otherwise sort before `/` and can separate
parents from their children. JavaScript enumerates integer-like keys first. A write below a deletion would make the result
depend on the order of the changes.

## After a crash

Two tests in `workspace-engine-crash-refs.test.ts` kill the grove process with `SIGKILL` just after SQLite
writes a ref, before the enclosing transaction commits. One interrupts a new branch's first
commit. The other interrupts a rewind between saving the old tip and moving the branch.
On restart with the same storage, only the original branch exists and its file reads as before.

Another test kills grove during a real Git push after SQLite writes the second batch of chunks
but before it commits that batch. On wake, the first `needsGc` check sees one quarantined pack
with 32 chunks (8 MiB). No refs or objects are visible. The scheduled collection removes the
pack and its chunks, the next check reports no work, and Git can push the same tip again.

Three more tests stop the process after a SQLite write and before its transaction commits.
A push of 2,003 objects dies after marking its pack live. Both refs roll back and wake-time
gc removes the quarantined pack before a retry. Killing gc during an index deletion leaves
all six rows in the source pack and all three discarded objects in quarantine. The engine
probe checks both counts before cleanup. Killing a repack after it marks the source dead leaves
three rows in the live source and three in a quarantined replacement. In both cases the next
collection leaves one live pack with three rows. Git clones the surviving branch and checks
it with `fsck --full --strict`. These tests cover the named statements, not every crash point.

| Stopped during | Left behind | What happens next |
|---|---|---|
| a push's chunks or index rows, as its body arrives | a pack in quarantine, some of its chunks and rows, or nothing where the pack's end was its first transaction; no ref moved | nothing reads it; `needsGc` on start; gc 1 s after the wake deletes it whole. git's retry pushes again |
| a push that fails without a crash (a limit, a bad pack, a body cut off or stalled) | nothing: the push deletes its pack before it answers | git's retry pushes again |
| a push's ref transaction | nothing of it (all or nothing) | the pack waits in quarantine, as above |
| a small push's one transaction (pack under 8 MiB and 2,000 objects) | nothing of the push: no pack, chunk, index row or ref | nothing to clean up. git's retry pushes again |
| a file-API commit, `updateRefs` | an interrupted transaction rolls back. A file commit refused by the push check can leave objects in quarantine | the commit action schedules gc even when it throws. After a crash, `needsGc` brings collection forward on wake |
| a publish (grove-releases), between storing the release and moving `active` | the release on `releases`, in history, not active; the old one still served | a retry with the same buildId and hash finds it the newest release and only moves `active`: nothing is stored twice |
| a gc step | some entries stored whole as loose objects (their index rows maybe still there: the loose row is read first), some dead back in quarantine, some deleted, a pack being deleted in quarantine with some of its index rows and chunks, a repack's new pack in quarantine (its sources still live) or the packs it copied dead (the new one live); the mark; no `clean` mark, so clones walk | the next gc marks again from what is stored, deletes the quarantine and dead packs whole, and finishes |
| a seal | some refs dropped | the make fails and its repository is destroyed; if its runner died, as the next row |
| a make (create, fork, clone) whose runner died | a row whose lease lapses within 60 s, maybe a half-filled repository | grove-rivet: the namespace's next wake makes it a tombstone at once (its runners died with it) and destroys it. OpenOrange: the first binding call after the lease lapsed makes it a tombstone (`doomed`), and the recovery beside that call destroys it. On either host a request for the name after the lease lapsed does the same, and starts over on a new id |
| a delete, or the destroy of a failed make | a tombstone | the host's next recovery destroys it: grove-rivet's on the namespace's next wake, OpenOrange's beside its next binding call |

## Limits

Cloudflare Artifacts' (grove-artifacts `LIMITS`): a push of 64 MiB, 50,000 objects, 1 MiB of ref
commands; a file of 32 MiB (also every tree and commit the file API makes). A file-API commit is
held to a push's bytes and objects: it builds its new tree in memory first (reading, charged, the trees
on the paths it changes), counts the distinct objects it makes (its new blobs, each directory's tree
that is left with entries, the root's tree and the commit) and refuses past `maxObjects` before it
writes a row. What that edit holds is charged before it is held, against a budget of its own
(below): each directory 384 bytes, each entry of a directory's map 384 bytes and four times its name
(about twice what V8 was measured to keep: 225 and 318), each id its counting and writing keep 128,
the list of its paths 384 and three times each path, the trees it reads along its paths as they
inflate, and each tree it encodes while it makes it (160 bytes and twice the name an entry for the
encoder's output, order and keys, and twice zlib's `deflateBound` for its compressed pieces and their
join). The largest commit a push's 50,000 objects allow, 49,898 files in 100 directories, peaked at
51.4 MiB of its 64 in tier one; 50 paths each 2,000 directories deep land in tier two, as on `main`,
and under a 3 GiB budget are busy before a row is written ("A commit's reservation", below). A repository name: a
letter or digit, then letters, digits, `.`, `_`, `-`, at most 63, and never ending in `.git` (which
would produce `.git.git` remotes). Token lifetimes: 60 s to a year; expired and revoked tokens stay
for 30 days (`KEEP_ENDED_MS`) before being pruned when a new token is issued. grove-artifacts' commit inputs accept
`[path, content]` entry lists as well as plain records because RivetKit's CBOR drops `__proto__`
keys on plain objects.

For benchmarks only, `grove-rivet` reads three variables when it starts and sets the push's limits
to them, higher or lower: `GROVE_TEST_MAX_PUSH_BYTES`, `GROVE_TEST_MAX_OBJECTS` and
`GROVE_TEST_MAX_INFLATED_BYTES` (the push meter's bytes, `Limits.maxPushInflatedBytes`, 1 GiB without
it). A blank one counts as unset. Its log then has a line naming each one set with its value, and a
value that is not a positive whole number in decimal digits stops the start. Nothing gates them to a
test: a server started with them applies them. A repository the size of cloudflare/workerd needs all
three ([docs/benchmarks.md](benchmarks.md)); with them a push reserves 312,134,784 bytes of the
admission budget instead of 284,934,784, an unbundle 580,570,240 instead of 352,043,648.

The store defines its limits in `packages/store/src/limits.ts`, and grove-git the pkt-line, side-band and
status-line sizes of its smart HTTP in `packages/git/src/limits.ts`. Each request's meter applies
the following work allowances.

| | push | fetch | host call |
|---|---|---|---|
| bytes read or inflated (a push's: its pack, its thin-pack bases and each body its check walks) | 1 GiB | 4 GiB | 1 GiB |
| items | 262,144 pkt-lines | 1,048,576 pkt-lines and refs | 262,144 ids, refs, tree entries the file API reads, a diff's entries and a log's commits |
| bytes of the versions a delta is rebuilt from (`REBUILD_BYTES`, or the row above where that is more) | 1 GiB | 4 GiB | 1 GiB |
| commits and tags searched below the refs for a want or have | | 256 MiB | |
| body | 64 MiB | 8 MiB | 64 MiB (a commit's message, paths and contents) |

Also: a `log` returns up to 1,000 commits whose combined text is at most 64 MiB of characters,
which may take up to three times as many UTF-8 bytes.
The `.gitmodules` limit is 1 MiB and the walk's sent delta chains are at most 50 deep (a clean clone
sends the stored chains as they are). The default GC lock
wait is 15 s. Rivet uses 1 s until 60 deferrals since the last successful GC.

| Store memory limit | Value |
|---|---|
| Resolved objects a push's stream keeps as delta bases (`BASE_BYTES`) | 16 MiB, none over half of it; a base let go is read back from the pack (below). Reading workerd's `main` on this Mac, the stream read back 6,153 entries at 64 MiB, 6,297 at 32, 6,711 at 16 and 7,657 at 8, in 3.1 to 3.2 s at each (docs/perf.md) |
| Pack index cost per object (`PACK_INDEX_ENTRY_BYTES`) | 136 bytes (the core's 88 an entry, and 48 more for a delta it leaves to the end of the pack, below) |
| A piece of a push's body fed to the stream at once (`FEED_BYTES`) | 1 MiB, so a host that hands over a large piece still blocks the event loop for at most a batch of it |
| Objects a push's stream works on at once beside its cache (`PUSH_OBJECTS_IN_FLIGHT`) | 3 of the per-file limit: a delta's instructions, the base it is applied to and its result |
| Stored pack chunk (`CHUNK_BYTES`) | 256 KiB (Storage, above) |
| Chunks and resolved objects a repository keeps in memory (`CHUNK_CACHE_BYTES`, `OBJECT_CACHE_BYTES`) | 8 MiB each; an object over 256 KiB is not kept (`CACHED_OBJECT_BYTES`) |
| Runs of chunks a repository's fetches have streamed, kept in memory (`STREAM_CACHE_BYTES`) | 16 MiB: sixteen runs of four chunks, so clones started together share each read and a clone of up to 16 MiB of stored packs that follows another reads none; each chunk SQLite returns crosses as hex text, twice its bytes, to be decoded and collected |
| Pack ingest step (`STEP_BYTES`) and write batch (`PUSH_BATCH_BYTES`) | 8 MiB targets. A larger first object can travel alone. |
| A push's pack held in memory (`PUSH_HELD_BYTES`) | 16 MiB: 56 blocks of 256 KiB, the ones most recently written or read back, none of them dropped before it is stored, and room for the text of one query of 4 rows (`READ_BACK_ROWS`), which SQLite answers in hex, twice their bytes. A read-back past them fetches each run of the rows it spans that is stored and not held, with those after it, in queries of at most 4 rows. The stream charges a read-back to the push's meter, before it asks, for the bytes it asks for and what they inflate to, so a meter with no room refuses with nothing read; the writer charges the push's meter nothing, since the whole rows and the neighbours it fetches are its cache, kept within these 16 MiB: it reserves each query's text from the 2 MiB set aside for it. The stream's cache already holds the bases it used last, so a read-back reaches far back, but into few rows: storing workerd, a window of the pack's last 8, 16 or 32 MiB sent 2,983, 2,952 and 2,817 read-backs to SQLite (64 MiB, nearly all of its 68.5 MiB, sent none), and the 2,983 fell in 8 rows; these blocks send 3 (docs/perf.md). On Rivet, in three rounds, the strategy without retained committed blocks made 3,078 SQLite slice calls per workerd-sized push, with a median batch total of 1,827 ms (about 0.59 ms per slice); storing was slower by 2.031–2.234 s, and the storing medians differed by 2.107 s (docs/perf.md) |
| Push check state (`CHECK_BYTES`) | 64 MiB (about four times the 15.6 MiB measured) |
| Bodies offered to a push's check in one call (`OFFER_RUN_BYTES`) | 1 MiB, or one larger body alone: the bodies are copied into a buffer of this size as the stream hands them on, about 150 calls for workerd's 150 MiB of trees |
| File API whole-object read (`READ_BYTES`) | 64 MiB, twice the largest file a commit writes (`MAX_FILE_BYTES`, 32 MiB, below the host's `maxFileBytes` if that is larger: a commit refuses a larger file, since it could not be read back), so that the trees on its path and its commit fit beside it while they come to under 32 MiB together |
| What a file API read holds of the entries, bases and instructions it rebuilds an object from (`READ_REBUILD_HELD_BYTES`) | 64 MiB beside the above: a base and its delta's instructions, each of the largest file's size |
| Distinct haves checked (`MAX_HAVE_IDS`) | 256 (room for recent commits in stateless negotiation; the rest are ignored, which costs only a larger pack) |
| Annotated tag chain depth (`MAX_TAG_CHAIN_DEPTH`) | 100 |
| Ref name and path (`MAX_REF_NAME_BYTES`, `MAX_PATH_BYTES`) | 4,096 bytes each (Linux's `PATH_MAX`, since Git stores loose refs as files), checked on a name's length and then its UTF-8 length before any of it is converted, and for a branch on its short name and again with `refs/heads/` before it ("refuse a name over 4,096 bytes", `branches.test.ts`) |
| Fetch reach walk state (`WALK_BYTES`) | 64 MiB |
| Commits and tags a fetch's reach walk reads ahead (`REACH_AHEAD_IDS`, `REACH_AHEAD_BYTES`) | 32 ids the first time, doubling to 400 a query; 1 MiB of bodies kept at once (git's first round of haves is 16 commits, and a commit is a few hundred bytes) |
| Fetch selection and plan state (`SELECT_BYTES`) | 256 MiB |
| Stored object read run (`RUN_BYTES`) | 8 MiB, or one larger object |
| Index rows of a delta chain a query (`CHAIN_ROWS_PER_ENTRY`) | 16 an entry asked for, each charged 256 bytes (`CHAIN_ROW_BYTES`) before it is kept |
| A chunk read whole rather than in slices (`WHOLE_CHUNK_ENTRIES`, `WHOLE_CHUNK_BYTES`) | more than 8 entries or 32 KiB of it wanted, or room in the chunk cache |
| Planned objects a fetch's stream sorts into stored order (`SEND_WINDOW_OBJECTS`) | 65,536 |
| Chunks a clean clone reads a query (`STREAM_READ_CHUNKS`) | 4 (1 MiB) |
| GC walk state (`GC_WALK_BYTES`) and pending changes (`GC_PLAN_BYTES`) | 256 MiB each |
| Packs gc joins and a repack's run (`SMALL_PACK_BYTES`, `JOIN_PACKS`, `REPACK_BYTES`, `REPACK_ROWS`, `REPACK_PACKS`) | more than 16 packs under 1 MiB are joined; a run copies at most 64 MiB, 2^20 entries and 256 packs (gc step 7) |

Whole-object reads test the stored size before inflating the body.

A file-API commit writes its objects in batches of at most 200 (`OBJECT_INSERT_ROWS`, 800 parameters, within
SQLite's historical 999-parameter limit) and 8 MiB compressed (`PUSH_BATCH_BYTES`, or one larger object
alone): a statement quarantining their ids as one JSON parameter, and one inserting their bodies as bound
parameters, as a push writes its index rows and its chunks; a push's index rows go in as one JSON parameter of 2,000 rows, and its chunks
32 to a statement (96 parameters, 8 MiB). Ref conflict checks pass up to roughly 2,000 parent paths to `json_each`
as one parameter so long ref names fit under the same SQLite limit. Push and GC write batches keep ordinary transactions under Rivet's
128 MiB limit on changed pages.

For a body capped at 64 MiB, the store grows one resizable buffer as bytes arrive. Larger caps
use separate parts and a final join, which can hold two copies. Stored object inflation uses
the expected size to choose its first zlib chunk. The default 16 KiB chunks generated about
500 MB of garbage for 30,000 small objects. The 1 MiB chunk cap limits what an unverified size
can allocate initially. The separate output limit enforces the expected size.

### The core's limits, and git's

The Rust core takes what git takes and refuses what git refuses, so most of its constants are
git's: a pkt-line of at most 65,520 bytes as git writes it and 65,523 as `upload-pack` and
`receive-pack` read it; side-band packets of 65,520 (`LARGE_PACKET_MAX`) or 1,000
(`DEFAULT_PACKET_MAX`); from 65,536 `ref-prefix` arguments on, every ref listed
(`TOO_MANY_PREFIXES`); a ref name of at most 4,096 bytes, Linux's `PATH_MAX`, since git keeps a
ref as a file; a tree entry's name of at most 4,096 (`max_tree_entry_len`); a `.gitattributes`
line under 2,048 bytes and a file of at most 100 MiB (`ATTR_MAX_LINE_LENGTH`,
`ATTR_MAX_FILE_SIZE`); a delta of at least 4 bytes (`DELTA_SIZE_MIN`); a sent delta chain of at
most 50 (`pack.depth`); and a tag chain of 100. A pack entry's header may take 9 bytes, the most
git's object reader (`unpack_object_header_buffer`) reads back. For headers padded to 10 or 12
bytes, Git 2.53.0 builds the index but `cat-file` fails. Git 2.56.1 refuses them in `index-pack`
(`pack_read.rs`). An ofs-delta's distance may take 8 bytes, which already reach past 2^49.
A delta's size may take 10 bytes so that its two sizes fit the 20 bytes `get_size_from_delta` reads.

What a pusher names cannot choose the core's cost: maps keyed by an id are `BTreeMap`s or the
walks' `IdMap`, never a `HashMap`, so lookups stay logarithmic whatever the ids. A walk's records
are packed small because a push names each object once a name: a check's node is 44 bytes and a
name 4, whose top two bits hold the type, so it names at most 2^30 nodes, 44 GiB of them, past
any limit a host sets. The pack stream keeps 88 bytes an entry of its own (64 to index it, 24 for
its id, which it sorts at the end to find an object the pack holds twice), reserved at once for the
count the header gives, which the caller's object limit has bounded by then. A delta it leaves to
the end of the pack adds 4 bytes to note it, and at the end 32 to file it under its base and 4 to
ready it, in vectors that at most double their room: at most 48 bytes a delta, 136 an entry in all.
A base the caller lacked adds 20. Its cache's map is the one structure that grows infallibly (the
standard library cannot grow a B-tree fallibly): the cache's byte budget bounds it, each entry
charged 128 bytes beside its object. The stream also allocates a chain of 4 bytes an entry when it
builds a base again, which the entries bound.
No error the core gives repeats a name, a mode or a value from the object it refuses, only
what is wrong and where, so an error is never as large as the object. A `usize` is at most 64
bits on every target Rust has, so the core widens one to a `u64` with
`as`, and never narrows one that way.

The core deflates nothing a push sends: the store keeps the pack's own streams. It inflates an
object whose size a pack claims into at most 1 MiB before the stream shows it makes more, so a
claimed size costs nothing until the bytes are there; then it reserves the claimed size, which the
per-file limit has bounded. A read-back reserves the entry's size at once, since the stream inflated
it before. A stream that makes its whole size and then breaks is refused as making more than its
size however its bytes were cut into pieces, so the answer does not depend on how the host's pieces
fell (the stream fuzz target found that it did).

What a push holds at once, beside the host's own piece of its body: the commands (at most
`maxRefBytes`); the pack's blocks (16 MiB); the stream's index (136
bytes an object at most), its cache (16 MiB) and the objects it works on (three of the per-file
limit at most, a few KiB for most pushes); the Rust batch and the JavaScript copy made by the
addon (`Bodies::of` in `format-napi/src/pack.rs`), each up to 8 MiB or one larger non-blob body
alone so the reader always makes progress (`hand_on` in `pack/stream.rs`); the check's walk, with the
graph it built of the bodies it was offered (64 MiB together); and one run of bodies the check reads back
(8 MiB). None of it grows with the pack's bytes: the index grows with its count of objects, which
the object limit bounds, and the rest has a size of its own. The test "what a stream holds grows
with its index alone however many bytes it is fed" (`out_of_memory.rs`) feeds 32 and 96 MiB of
blobs.

### Process admission budget

One `Admission` (`packages/store/src/admission.ts`) per process bounds concurrent memory-heavy work
across all repositories (`RepositoryOptions.admission`; omitted means no admission control and
identical execution order). Constructing a `Repository` with an `Admission` requires finite
`limits.maxPushBytes`, `limits.maxRefBytes`, `limits.maxObjects` and `limits.maxFileBytes` so every
reservation is an upper bound. Each
operation reserves its fixed worst case, computed from the store's limit constants, all or nothing,
in strict FIFO order before reading its body or planning work: a push reserves
`maxRefBytes + PUSH_HELD_BYTES + PACK_INDEX_ENTRY_BYTES × maxObjects + BASE_BYTES + PUSH_OBJECTS_IN_FLIGHT × maxFileBytes + 2 × max(STEP_BYTES, maxFileBytes) + CHECK_BYTES + RUN_BYTES + BASES_AHEAD_BYTES + WHOLE_BASE_BATCH_BYTES`,
what it holds at once (Limits, above): about 275 MiB under Cloudflare's limits, against 469 MiB when
a push held its body whole, and none of it the body (the stream's index uses about 6.5 MiB at 50,000
objects). `unbundle`, which still gathers its body whole before it reads the bundle's head, reserves
a push's share and the body once up to 64 MiB, twice past it, because such a body is gathered in
parts and then joined (about 339 MiB); fetch (`POST /git-upload-pack`, `send`, `bundle`)
reserves `NEGOTIATION_BYTES + max(WALK_BYTES, SELECT_BYTES + RUN_BYTES)` (272 MiB), entering before
reading the fetch body, releasing when a negotiation-only round or `ls-refs` answers, and handing
the reservation to the pack stream when `send` runs; `gc` and `defaultBranchOnly` `seal` reserve
`GC_WALK_BYTES + GC_PLAN_BYTES` (512 MiB), within which a repack's blocks being written (16 MiB) and
one run of entries read (8 MiB) fit, since the walk is closed by then; a file-API `commit` reserves what it will do (below, "A commit's reservation"); and `updateRefs` reserves `CHECK_BYTES + maxRefBytes` (65 MiB). Each operation acquires
`Admission` before taking the repository lock for the reserved work and releases the lock first.
This order prevents a deadlock between the repository lock and admission. Strict FIFO prevents
later requests from overtaking `gc`.

**A commit's reservation.** A commit's snapshot exists only while a reservation that covers it is
held. At the call, synchronously, the commit reads its input's `changes` once and lists that
object's own keys once (the engine builds the list whole, for an object as for a `Proxy`'s `ownKeys`,
whatever the store does: no JavaScript call lists keys lazily); it keeps that list, the one thing it
holds before admission, and the commit is of exactly those paths: they are never listed again. From
the keys it sums what admission needs (their count, their UTF-8 bytes counted from their code units,
the directories they name and the bound `n` below). Each attempt reserves, for what it knows, tier
one's or tier two's figure with 8 MiB (`CONTENT_ALLOWANCE_BYTES`) more for contents, message and author
it has not read or that may change while it waits; the first knows only the keys. Inside its
reservation an attempt builds the snapshot from the kept keys, reading each value once (128 bytes a
path, `STAGED_FILE_BYTES`, `s` in all, the key list's share among them): a key the caller has since
removed refuses the commit, and a key added since is not seen. The snapshot lives in a call the
attempt awaits and releases its reservation after, so neither exists without the other: an attempt
abandoned for a larger reservation drops its snapshot, and anything sized from it, before it gives
the reservation back, and the second attempt builds the snapshot again from the same keys. A test holds
a weak reference to bytes the first attempt staged and finds them collected while the commit waits for
its second admission, on every Node; the heap's growth tells a held snapshot from none only on Linux
arm64 with Node 22, so that measurement runs only there. Values are
therefore read once an attempt, and what lands is what the landing attempt read. Admission is granted
at once when nothing waits and the budget has room, and then nothing runs between the call and the
first snapshot; while a commit waits, its caller runs. From the snapshot `checkCommit` returns its declared bytes `d` (paths,
contents, message and author, as charged against `maxPushBytes`), its largest object `o` (its largest
file, or the commit it will make: 115 bytes of lines, the message, and the author and committer at 26
bytes beside their names and emails, at most the largest file a commit writes), the directories its
paths name `t` (the root and each path's, at most the trees it can read), and the bound `n` on the
state its paths can make: per path of `k` components and `b` bytes, `(k − 1)` directories at 384 + 3 ×
128, `(k + 1)` entries at 384, `7b` and two ids, plus the root. A file's content is a string, a
`Uint8Array` or `null` (a deletion); `undefined` is refused, as is a path no longer among the
changes' own keys.

A read holds more than the meter charges for it: a loose object comes back as hex (twice its stored
bytes), is decoded into a buffer (once), inflates into zlib's pieces and then their join (twice its
size), and is parsed (once); a packed one comes back as its chunks' hex and their buffers and its
joined entry, then inflates and is parsed. So a read holds at most six times (`READ_HELD_PER_BYTE`)
what it is charged. What a delta is made from is charged the same way while it is held. The file API's
reads have 64 MiB for it beside their own (`READ_REBUILD_HELD_BYTES`), within their six times 64 MiB,
because a packed entry's hex is read 8 MiB at a time; the commit tiers' reads have none, and hold it
against their own bytes.

A commit runs in one of two tiers, each a reservation and the meters it was sized from. A tier's
three phases follow one another, each after the last let go of what it held, so it reserves
`d + s + max(tip, written, checked)` with, for its edit's budget `E`, its trees' meter `T` and its
tip's meter `P`:

- `tip = 6 × min(P, maxFileBytes)`. The branch's tip is read for its tree's line alone: the first
  1 KiB (`TIP_PREFIX_BYTES`) of its stored stream, inflated to at most 1 MiB, or its entry's first
  1 KiB in its pack. Only a tip stored as a delta, or whose stream pads its first line past that, is
  read whole, on the meter `P` (`test/tips.test.ts`: a pushed 2 MiB tip padded with 193 empty
  stored blocks before its line is read by its prefix, with 194 whole; in tier one a padded tip is
  read whole up to a commit of exactly 1 MiB, a delta tip up to a message of 524,052 bytes, its base
  and itself both charged).
- `written = E + max(6 × min(T, maxFileBytes), 2 × 8 MiB + c(o))`. The trees on its paths are read
  a level at a time on the meter `T`: one lookup for every tree at that depth on any of its paths
  (a directory an earlier change deletes or writes a file over is not read for the changes after it,
  which find it gone or a file, as they would applied one by one: `test/writes.test.ts`, a file
  written over a directory of 42,000 entries before a deletion below it lands within a 100 MiB
  budget), their stored sizes reserved together before any
  body is read, and each directory charged to the edit before its tree is read into the edit's state
  (`test/writes.test.ts`: three files two directories deep take one statement for the root and one a level); then it writes, holding a batch under 8 MiB and the copy SQLite binds
  of it, and the one blob or commit being compressed, `c(o) = o + 2 × deflateBound(o)` (its bytes,
  zlib's pieces and their join; trees are compressed within `E`, and the room writing needs is
  checked before a row is written). The quarantine statement's JSON of at most 200 ids is a few KiB.
- `checked = E + 6 × max(8 MiB, o, min(E / 4, the largest file a commit writes))`. The ref move's
  check walks within `E`, and reads in runs of at most 8 MiB (`RUN_BYTES`, or one larger object: a
  special file up to `o`, or a tree, which encodes to at most a quarter of what its entries were
  charged and to no more than a commit writes). The commit keeps what it wrote for the check (each
  tree's encoding, its commit, and 136 bytes an id) only if, once writing's room is checked, the edit
  has room for all of it besides; it charges that to the edit, so the edit's state and what it keeps
  fit `E` together while it writes, and the walk then gets `E` less what is kept. With no such room it
  keeps nothing, and the check reads the new objects back as it did before.

Tier one is the small one: `E = min(64 MiB, 2 × (n + 8 MiB))` (8 MiB, `EXISTING_TREE_BYTES`, for
the entries of the trees on its paths that are already stored, and twice the whole because each
tree's encoding, charged while it is made, is at most what its entries were charged: per entry 160 +
2 × name and its compressed share against 384 + 4 × name), `T = 4 MiB` (`TREE_READ_BYTES`) and
`P = 1 MiB` (`TIP_READ_BYTES`). Tier two is what the store's own limits let a commit read and hold,
main's: the request's 262,144 items for the trees' entries, at most a file's size (`maxFileBytes`)
for each tree and for the tip, and the request's 1 GiB in all: `T = min(1 GiB, t × maxFileBytes)`,
`E = 2 × (n + 262,144 × 384 + 4 × T)`, `P = maxFileBytes`. Those are its most, and what a commit whose tip
did not fit tier one asks for. One whose trees or edit did not fit knows more: before it leaves its
reservation, and with its edit let go, it looks at the trees its paths go through that are there
(`treesOnPaths`, a level at a time, in runs of 8 MiB, which the check's reads are reserved for), and
counts those it opened `o`, their sizes together `B` (a tree on two paths' folders twice, as the edit holds it), and,
below a tree over 8 MiB, which it does not read, the directories `u` its paths still name. A folder
that is not there costs no tree. Then, with `X = min(1 GiB, B + u × maxFileBytes)`, `E = 2 × (n + min(262,144, X / 22) × 384 + 4 × X)`
(an entry is at least 22 bytes: a space, a NUL and an id), never under tier one's; `P` stays 1 MiB; and `T` stays 4 MiB
where the root is the only tree there and tier one read it, and is `(o + u) × maxFileBytes` otherwise, since a tree may be
stored as a delta of a larger one. A meter of tier two's that is below its most and
refuses means the branch moved since, and the commit is busy; one at its most refuses for good. A commit enters on its keys' reservation and runs tier one under it. If its snapshot shows that
writing in tier one needs more than that reservation (its contents are larger than the 8 MiB allowed
for), it still reads its tip and its trees and builds its edit under tier one's meters, which that
reservation covers, and stops before it writes a row; if one of tier one's meters refuses (a tree on
its paths, its tip or its edit does not fit), it stops there, having written nothing, since writing
begins only once its room is known. Either way it leaves admission and enters it again once, with
tier one's figure for a commit whose trees fitted and tier two's for one whose did not, and runs from
the start, as a push's retry starts over; if what it reads then needs more than that (its contents
grew past the allowance, or its branch moved and its trees no longer fit), it is busy rather than
trying a third time. No
reservation is held while another is waited for, so nothing waits in a cycle. If tier two does not
fit the budget the commit is busy, with a message that names what its trees need. Tier two refuses
only by main's limits and the two this work added (the object limit and the 32 MiB file).

Under Artifacts' limits a commit of 3 one-byte files is admitted on its keys at 75,505,581 bytes
and needs 67,116,977 of them in tier one (the check's reads dominate); a commit of 64 MiB with a
32 MiB file among 20,002 is admitted on its keys at 159,626,056 and again in tier one at 338,807,196; a 10,000-file first tree like `bench:workspace`'s, 79.5 MiB declared (it needs
`maxPushBytes` raised to 128 MiB) on its keys at 177,697,658 and again in tier one at 260,777,825. A root tree holds a one-file commit in tier one up to 24,673 names of 10 bytes; past it,
the commit (admitted on its keys at 75,501,199) runs in tier two at 108,978,464 bytes. On a root tree of 200,000
such names (6.8 MB, `T` = 32 MiB) it runs at 471,845,528, and its process held at most 211 to 223 MB above what it held before (three
runs, heap and external memory sampled at every statement and every charge, garbage included): under half
of that. Tier two once asked for its most always, a file's size for each folder a path names, there or not: 11
one-byte files in 11 new folders of a root of 25,000 names asked for 3.63 GB, more than the default budget, and never
landed; they ask for 110,424,611 now and hold 48 MB, and for 250,557,863 once the folders are there. *Tests:* "11 one-byte files in 11 folders …" and "a commit whose branch moves to a wider
tree …" (`tiers.test.ts`). Where `main` reserved 128 MiB for
every commit (and counted neither the reads' hex nor the edit), the 3 GiB default budget holds 42
small commits at once, and 27 of a file on a root of 25,000 names.

The JavaScript offsets map is outside `SELECT_BYTES` and the process reservation, and can hold
nearly one offset per object when a pack consists of deep delta chains. So is the window a fetch's
stream sorts into stored order: 65,536 planned objects with where each is stored, some 20 MiB of
JavaScript objects. A clean clone holds a query's 4 chunks and the list of live packs; sampled after a
forced collection every 50 chunks, its live JavaScript memory stayed under 8 MiB on this Mac for
express's and workerd's clones alike.

**Clones in one process and across two processes.** A clone takes a slot in the process's clone
gate before it reserves its unbundle share (`unbundle` above, written `push` here). The gate
charges each clone `fetch + push` against `budget − fetch`. The target reserves `push` in its
`Admission` and the source reserves `fetch` in its own `Admission` for `/bundle`, including when
both repositories share one process.

For `n` clones in the gate, `n ≤ (budget − fetch) / (fetch + push)`. Their unbundle reservations
consume at most `n × push`, so `budget − n × push ≥ (n + 1) × fetch`. Without other traffic, that
covers all `n` local bundles and leaves room for an incoming bundle from another process. At the
minimum budget, two processes can each hold a push share while serving the other's bundle.

Ordinary traffic can use that room. In one process, the bundle waits in the same FIFO as the
other reservations. Across processes, the bundle waits in the source's FIFO. In either case,
the target has up to 25 s for the gate and its push share combined, then the source has up to
25 s for its bundle share. If either wait expires, the clone returns HTTP 503 and frees its
reservations. The admission waits can add up to 50 s, so a clone cannot deadlock waiting for a
reservation.

**Guarantee.** The sum of the worst cases of admitted work never exceeds the process budget.
A reservation ends on success, failure, stream cancellation, body timeout, or stream idle
timeout. A stream returned unread also releases its reservation.

- The admission decision takes up to 10 s for HTTP pushes, HTTP fetches, direct `send` calls, and
  file-API writes. The limit is 25 s for each clone wait described above, direct `bundle` and
  `unbundle` calls, and `defaultBranchOnly` seals. GC waits for admission up to the caller's wait,
  capped at the budget's own GC wait (15 s by default). It then waits for the repository lock up
  to the caller's wait (1 s in Rivet's brief phase, 15 s in the full one). Body reading, repository
  lock waits, and answering the request follow admission.
- An admitted HTTP request has a total body-read deadline. A fetch has 10 s for up to 8 MiB. A push
  has 8 minutes, enough for a 64 MiB pack at about 1.12 Mbit/s (137 KiB/s).
- An HTTP push also has a 30 s idle limit between reads. A push has both deadlines whether or not
  a budget admits it (the defaults, `PUSH_BODY_TIMEOUT_MS` and `PUSH_IDLE_TIMEOUT_MS`, without one),
  since its lock share is held while the body arrives. Either body deadline cancels the input before
  any ref moves, and the push deletes what it wrote of its pack. The handler returns HTTP 408 unless it
  has already decided an oversized gzip refusal. Without an `Admission`, a fetch body has no added
  deadline. An
  outgoing pack or bundle stream releases its reservation after 30 s without a read, counting
  from the time it was opened if the client has yet to read it.

When admission refuses a push, the handler discards up to `2 × maxPushBytes` of its body for up
to 5 s and answers with git's report-status `unpack server busy, try again`. If the size cap or
deadline cuts the drain short, git may print a transport error. A refused fetch drains up to
16 MiB for up to 5 s and answers with git's `ERR upload-pack: server busy, try again` pkt-line. The file API
throws `BusyError`, a `LimitError` subclass that `grove-artifacts` maps to
`UPSTREAM_UNAVAILABLE` (10401). Rivet's `/bundle` and `/clone` return HTTP 503 on refusal, and
the fork call reports the error without restarting on a new incarnation. GC returns
`{ deferred: "memory budget" }` so upkeep retries later.

**Outside the budget:** HTTP `GET /info/refs` (the advertisement, including v0/v1 tag peeling),
direct `Repository` read/lookup calls (`refs`, `resolve`, `peel`, `peelMany`, `have`, `typeOf`,
`settings`, `metrics`, `needsGc`, `read`, `readBlob`, `readCommit`, `readTree`, `log` up to
`READ_BYTES` = 64 MiB or up to 3× that in UTF-8 bytes for `log`, `diff`, `list`, `stat`,
`filePaths`, `hasFirstParent`), direct `Repository.receive` calls outside `gitHttp`, and memory
held outside the store: Rivet's layer (SQLite page caches at 4 MiB per awake actor, ~150 MiB of
native memory per recently-pushed actor until it sleeps, a push transaction's changed pages, which
RivetKit's VFS holds until the transaction commits (about 40 MiB for 10,000 index rows, counting
only `located`'s index, above), outgoing response stream buffers, and decoded 32 MiB RPC messages), a repository's chunks, resolved objects and streamed runs (`PackCache`: 8 + 8 + 16 =
32 MiB at most an awake repository, where the streamed runs were 4 and the sum 20, held until the
actor sleeps and filled only by reads of stored packs: the 16 MiB by fetches streaming them, "a
repository keeps no more than 16 MiB of the runs its fetches streamed", `test/packed-reads.test.ts`.
It is not charged to `Admission`, which reserves what a request needs while it runs and has no
count of awake repositories: grove bounds the cache of each, and Rivet's sleep, not grove, the
number awake. 100 awake repositories whose packs were cloned hold 3.2 GiB of it where they held
2.0, so the 5 GiB the default budget leaves on an 8 GB server is filled by 160 of them where it
took 256), the separate Rivet engine process, Node/V8 baseline memory, and
native allocator memory not yet returned to the OS. `grove-rivet` builds one `Admission` when its
registry starts (`createRegistry`), sized by `GROVE_REQUEST_MEMORY_MIB` (default 3,072 MiB = 3 GiB
to leave ~5 GiB of headroom on an 8 GB server, refusing values below 884 MiB under the standard limits (the larger of what the repo actor's limits and the app actor's need) so one clone fits in the gate and leaves a fetch share free,
or values whose byte count overflows safe integers). For the 2 GiB development container,
`scripts/dev.sh` sets a smaller default of 1,152 MiB. The benchmark limits require at least
1,098 MiB. This leaves 896 MiB for the runtime, engine and other uncharged memory in the default
container. Admission limits active work and cannot guarantee a ceiling on resident memory.

## Known limits

- **The clone cap.** A fork past Rivet's depth is a clone, so a source over one push's limits
  (64 MiB of bundle, 50,000 objects) can't be forked that deep.
- **A 10 minute action timeout.** RivetKit's action timeout also bounds `onRequest`. A clone's first
  read of a source 16 forks deep goes through the fork chain (planning express's pack took 59 s), and
  the namespace's fork action waits for the clone, so both are 10 minutes.
- **Reads through a deep fork chain are slow in Rivet**: a fork's pages are its ancestors' until
  written.
- **A branch restored right after a crash in a gc.** gc puts the dead back into quarantine before
  deleting them; if it stopped half-way, a ref moved to one of them before the next gc (about a second
  after the wake) is checked only down to the first object still out of quarantine, so some objects
  below can stay in quarantine: whole and fetchable, but unreadable by id until that gc.
- **Repositories made before the parents index and its migrate fill** (they have no quarantine
  trigger to mark them) walk their history a level a query on a clone, as before the index, and a
  `log` there reads one commit a statement once a page shows a commit with no index row.
- **A rare 502 on the first request to a just-created repository.** Seen once, on the first push to a
  repository made 119 ms earlier, in one of 7,200 git operations of a benchmark's sessions part; not
  reproduced in 16 further runs of that part (8 on the branch, 8 on main, 57,600 operations each), so
  its cause is not established; the benchmark now keeps a failed part's container log.
- **Namespaces made before incarnation ids (2026-11-16)** are not migrated: their repositories answer
  502, and a namespace with an unfinished make fails on wake.
- **Memory.** An awake repository holds RivetKit's SQLite page cache (`dev.sh` sets 1,024 pages)
  and some 150 MiB more of RivetKit's native memory after a push, given back when it sleeps
  (docs/perf.md, "Where the memory is");
  RivetKit 3.1.1's response pump keeps every chunk it has read reachable until the response ends
  ([rivet-notes](rivet-notes.md#a-streamed-response-keeps-every-chunk-until-it-ends)), which held a
  clone's whole pack in grove's process: 317 to 338 MiB of ArrayBuffers for four clones of an 80 MiB
  pack at once. So the actor hands the pump each response's chunks in one buffer that it writes again
  for each (`packages/rivet/src/pumped.ts`). That is safe only because of how RivetKit 3.1.1 sends a
  response. `onRequest` always gets a native body stream (`call_request` sets it,
  `rivetkit-napi/src/http.rs:191` in Rivet v3.1.1's source), so `convertNativeHttpResponse` pumps the
  body and never takes its fallback, `response.arrayBuffer()` (`src/registry/native-http.ts:216`),
  which would read the whole body through the one buffer and corrupt any body of more than one chunk.
  The pump (`native.ts:5281` to `native-http.ts:117-182`) awaits `writeResponseChunk`, a `write` of
  the native `HttpResponseBodyStream` per 64 KiB (`native-http.ts:102-115`), before it reads again;
  that native `write` copies the bytes (`data.to_vec()`, `rivetkit-napi/src/http.rs:77-90`) before
  its promise resolves. (`napi-runtime.ts:208`'s `Buffer.from` is the copy of `registry.listen()`'s
  path, not this one.) And the body is read only when the pump asks (`highWaterMark` 0), so no chunk
  is written over before it was copied. A RivetKit that kept a view
  of a chunk past its `write` would corrupt responses; a clone through a real engine of a pack three
  times the buffer, judged by git, fails then, as does one whose client reads slowly enough that the
  pump waits on each `write` ("clones through RivetKit of a pack three times the pump's buffer, one
  read slowly so that the pump waits on its writes, are, by git's reading, the repository pushed",
  `packages/rivet/test/pumped-clone.test.ts`). A client that leaves while the pump waits on the
  store cancels the store's read with it ("cancelling a response while its read waits on the body it
  reads cancels that body …", `packages/rivet/test/pumped.test.ts`).
  The buffer grows to the longest chunk so far, at least doubling, and is at most 2 MiB
  (`PUMPED_BUFFER_BYTES`; a longer chunk goes in pieces), so the buffers a response leaves the pump
  holding total under 4 MiB, which the fetch's reservation does not count ("a body of 100 MiB in
  framed runs is handed over in two buffers, of 8 bytes and of one framed run",
  `packages/rivet/test/pumped.test.ts`). Backpressure reaches the read from SQLite: with four clients
  stopped, the four fetches stood 25 MiB ahead of what the front door had written and read no further
  (docs/perf.md).
- **An early refusal can race the upload.** When a gzip body expands past the limit, grove stops
  inflating. With a body deadline it discards the remaining compressed bytes within the wire cap
  and the deadline. A disconnect or timeout ends the drain and preserves the refusal. Without a
  deadline grove cancels the upload as soon as it detects the overflow.
- **Deltas** are only the ones pushes brought: grove computes none, so objects that arrived whole (or
  through the file API) are sent whole. A packed delta the plan sends whole is resolved and deflated
  for that fetch.
- **Dead bytes stay in their packs** until half of a pack is dead (three quarters of one a fork
  inherited) and gc rewrites it, or all of it and gc deletes it.
- **Loose objects stay loose.** Packed whole into one pack, a workspace of 1,000 file-API commits
  (7,351 objects) took 3.80 MiB against 4.25 and a clone 11 statements against 44, but a file read
  took 0.48 ms against 0.19 and a log or a diff two to three times as long (this Mac), so gc does not
  pack them.
- **A chain older than its whole bases is as deep as the pushes made it.** gc drops the oldest whole
  bases past their budget ("Whole bases", above), so an old version of a file pushed often may read
  through every push between it and the next one kept.
- **A pushed file the file API cannot read.** A commit writes no file over 32 MiB, but a host whose
  `maxFileBytes` is larger lets a push store larger ones: they clone and fetch, and `read` returns them
  while the file, its commit and the trees on its path come to at most 64 MiB together, and refuses them
  past it. So a file of 32 MiB reads only while that commit and those trees come to under 32 MiB.
- **An object a push resends is stored again** in that push's pack (git resends what the server's
  refs do not show it has). Reads take one row for it, and clones walk until gc deletes the copy's
  row; its bytes stay until its pack goes.
- **The clean clone wants every ref.** A fetch that leaves out a ref (a single branch, or `git clone`
  of a repository with refs outside `refs/heads/` and `refs/tags/`) and a client without `ofs-delta`
  walk.
- **A file read on a pushed repository resolves delta chains.** Measured by `bench:workspace` on this
  Mac, warm, under a load of 4 to 5: a small file at the tip 0.71 ms against 0.24 ms loose (0.64 ms on
  main in the same hour), a diff of 100 commits 48 ms against 21 ms (49 ms on main). A chain's index
  rows come 16 levels a query, and none for a base already in the object cache.
- **Stricter than git** in a few corners (an uppercase oid, a zero-padded date, file modes other than
  git's and `100664`, a `.gitattributes` that is a symlink, a `.gitmodules` over 1 MiB, non-UTF-8
  ref names): refused here ([development.md](development.md#where-grove-differs-from-git)).
- **Not built:** `import()` from another git server, the REST API, durable events (`branchMoved` is a
  broadcast, not a delivery), shallow clones, protocol v2 for push (git doesn't use it), Cloudflare's
  100,000 entries per folder and per-repo quotas.

## Releases

`grove-releases` (`packages/releases`) is a release store for Rivet's Dynamic Apps
(`@rivet-dev/dynamic-apps-core` 0.3.2): its `publishRelease`, `loadActiveRelease` and
`watchActiveRelease` are Dynamic Apps' three hooks, and it adds history, rollback, what changed
and remix. It uses only the store's direct calls (`commit`, `read`, `log`, `resolve`,
`updateRefs`, `diff`), imported from the store's root entry alone (lint refuses any `grove-store/`
subpath in its source), and two walks a host runs where the repository is, so that each is one call
(on Rivet, an app actor action): whether a commit is on a branch (`inHistory`, at most 10,000
commits back from the tip, `HISTORY_DEPTH`) and a commit's files (`files`). On Rivet each app is
one `app` actor keyed by its id (grove-rivet `app.ts`), with no git HTTP and nothing of
grove-artifacts: no namespace, tokens, names or error codes. `releases.ts` is the host (`RivetHost`)
and the watch (`RivetWatch`). An app id is Dynamic Apps'
own rule: a lowercase letter or digit, then lowercase letters, digits and `-`, at most 63.

An app is one repository with three branches:

- `source`: the app's files, one commit per deploy (`saveSource`): the files given, and a deletion
  of every other file of the commit before, except a file where a written path's directory now is
  (`a` when `a/b.ts` is written), which the write replaces. A save of more than 2,000 files
  (Dynamic Apps' own `maxFiles`) or with a path over 4,096 bytes (the store's) is refused before
  the app's actor is created; each old file's question, is a written path under it, is a binary
  search of the sorted names, so a long path costs its length, not its length squared.
- `releases`: one commit per release, never rewritten: the artifact's bytes (`artifact`) and its
  fields (`release.json`, with the `source` commit it was built from). A release's id is its commit.
- `active`: one commit of `releases`. Moving it activates a release; a rollback moves it back.

**Publish** (`publishRelease`)
1. Refuse an artifact over the host's limit (`Host.maxArtifactBytes`), before it is hashed and
   before the app's actor is created. Then refuse what Dynamic Apps' loader would refuse, so no
   stored release can fail to load: a `byteLength` that isn't the bytes', an empty artifact, a
   `hash` that isn't the lowercase hex SHA-256 of the bytes, an app with its own actors
   (`usesRivetKit`).
2. Read `active`. This publish moves it from there and from nowhere else.
3. The source: `options.source`, which `deployApp`'s second argument passes on (the commit
   `saveSource` returned), checked to be on `source` unless it is the tip; without it, the tip. A
   publish told a source opens the app without creating it: for an app that doesn't exist, it is
   not found and nothing is made.
4. If the newest release has the same buildId and hash, it is this one (a retry). Otherwise commit
   the artifact and `release.json` on `releases`, expecting `"any"` tip, so two publishes both append.
5. Move `active` from what step 2 read, compare-and-set. The actor broadcasts the move.

A crash between 4 and 5 leaves the release in history and not active ("After a crash"); its retry
reads `active` at the old release (or at its own, if the move landed) and activates it. Storing is
the slow step, and whatever moves `active` while a publish stores stands: of two publishes at once,
both store theirs and the first to activate is active; the other gets a conflict, though it may
have stored first. A rollback made while a publish stores stands too, and that publish gets the
conflict.

**Rollback** checks that the release is on `releases` (`inHistory`, so a commit of `source` whose
files are named `release.json` and `artifact` is refused) and moves `active` compare-and-set. A
release more than 10,000 back is not found, and the error says the search stops there (it can't
tell such a release from none). `changes` checks both releases the same way.

**Load**: `active`'s commit, its `release.json` and `artifact`. Dynamic Apps checks the hash.

**Watch** (`RivetWatch`): the app actor's `branchMoved` events for `refs/heads/active`, over one
connection. Events sent while no connection is open are lost (a broadcast), so every open calls
`changed`, the first included, and a move made while no connection was open is not missed; it
costs a reload. A move sent on an open connection is the connection's to deliver. RivetKit reconnects a dropped connection itself, with backoff up to 30 s (16 s after a
4 s outage in the e2e check). Where it gives up (the app has no actor yet, an actor destroyed, a
refused token) the watch connects again 2 s later, until unsubscribed. A late event from a
connection the watch has disposed does nothing. `watch` resolves at the first open, or once the
first attempt has failed, with the retry still running: a refused or dropped connection, which
RivetKit 3.1.1 reports as "disconnected" while it tries again, or "idle" when it gives up; or 20 s
on, when RivetKit gives up an attempt that never opened, which it does without a status change or
an error (an engine that holds the connection, packets dropped), so only a timer sees it. Resolved
that way, the subscription is not live, and its first open calls `changed`. (While RivetKit's
client is still looking up the engine's metadata, which it retries forever, every call waits, the
load too: the watch's 20 s doesn't make that request answer.)

The first open's `changed` comes before `watch` resolves. Dynamic Apps 0.3.2 (`#appEntry`,
`#resolveAndPrepare`) starts a load only after the watch has resolved, and reads its epoch then;
an invalidation before that only bumps the epoch, so it costs no second load. An invalidation
during a load makes Dynamic Apps load again: that is the cost of an open after a failed first
attempt, or of a reconnect, and it is what keeps a move from being missed.

**Remix**: Rivet's fork of the app's actor, retried while Rivet answers "overloaded", as a fork in
the namespace is (121 ms on the VPS). The remix's `active` is its source's, so it loads at once,
without a build, and diverges from there. The source needs an active release: an app without one
has nothing for its copy to load, and its remix is refused. On success the target exists and is a
copy of a state the source held during the remix (a fork copies the source as it is when the fork
runs): a publish that lands on the source while a remix is under way may or may not be in the copy. Rivet answers `duplicate_key` when the target
exists. Without an earlier overloaded answer, someone else made it: a conflict. After overload, grove defensively reads the target's `source`, `releases` and `active` together
and compares them with the source snapshot read before the fork. Matching refs mean success,
whoever made the target. Different or unreadable refs mean conflict. So two remixes of one source onto one id at once may both succeed, and a publish on the
source between the read and the fork can make a remix that did copy report a conflict.
The standalone `repros/02-fork-ambiguity.mjs` runs did not reproduce an ambiguous overload: all 46
refusals among 4,080 forks left no actor and succeeded on retry. `get(key).resolve()` checks existence.
RivetKit comments warn that a timeout can leave a copy; these runs provoked no timeout.

**gc**: every release stays reachable from `releases`, so gc never deletes one history names.

Limits:

- **An artifact of 10 MiB.** It travels in one action, as base64 made by Buffer: RivetKit's client
  turns a Uint8Array into base64 a byte at a time (30 MiB took 740 MB of its heap). RivetKit caps a
  message at 64 KiB in by default; `registry.ts` raises that to 32 MiB, the cap of its BARE
  encoding, for every actor. An action whose base64 result was 16 MiB still failed (an artifact of
  12 MiB; 11 MiB loaded). Measured through the actor, three runs each: 1 MiB published in 244 to
  262 ms and loaded in 120 to 229 ms; 8 MiB in 601 to 688 ms and 328 to 379 ms; 30 MiB is refused.
  Dynamic Apps' builder allows 64 MiB: a larger artifact is refused at publish, after its build.
- A deploy's source travels in one action too, as text; Dynamic Apps caps a source at 4 MiB.
- **A watch keeps its app's actor awake.** Measured on the VPS (RivetKit 3.1.1): without a watcher
  an app actor sleeps 30 s after its last call; with one it stayed awake as long as the
  connection was open (225 s), and slept 30 s after it closed. RivetKit's experimental
  `canHibernateWebSocket` didn't change that (awake 75 s with a watcher). Dynamic Apps watches
  every app it holds, so those apps' actors stay in memory: 20 small apps awake took grove's
  process from 103 to 110 MB, about 0.35 MB each; an app whose artifact was read holds up to its
  SQLite page cache besides (4 MiB with `scripts/dev.sh`'s 1,024 pages).
- **Requests for apps that don't exist start watches.** Dynamic Apps calls `watchActiveRelease`
  for every app id a request names, before it loads, so each id without a release starts a watch
  that looks for its actor every 2 s. Dynamic Apps bounds them: it keeps 16 apps by default and
  unsubscribes the rest, and an app it holds 15 minutes unused. Measured: 40 requests for random
  ids, 40 watches, 16 left after the requests; those cost grove about 1 ms of CPU per second each.

Not handled:

- **A remix past Rivet's fork depth** (16 forks of forks): refused with LimitError. There is no
  clone fallback, as grove-artifacts' fork has; a remix of an app nearer the first works.
- **Two publishes racing**: both are stored and the first to activate is active; the other's
  caller gets a conflict and nothing retries it.
- **Apps that define their own actors** (`usesRivetKit`): Dynamic Apps serves them only with a
  server environment, which this store doesn't keep, so they are refused at publish.
- Deleting an app, and access control: the hooks trust their caller (the server running Dynamic
  Apps); app ids come from users and are checked before they name an actor.

## Not confirmed against Cloudflare

Cloudflare's declarations don't settle these, and no account was used to probe them; grove chose
the conservative answer.

- `CREATE_IN_PROGRESS` has no number on Cloudflare's errors page: its `numericCode` is 0.
- `log`: a `limit` of 0, a negative or fractional `limit` or `offset`, an empty `ref` or an unknown
  option is INVALID_INPUT; a `limit` over 1,000 is cut to 1,000.
- `readCommit` and `readTree` of an object of another type are INTERNAL_ERROR, and `readBlob` of
  one answers null: the declarations say null "if the object is missing" for the first two and "if
  the object is missing or is not a Git blob" for the third.
- A read whose stored data is too large is MEMORY_LIMIT: a blob or a tree over 64 MiB; the commits
  a `log` returns over 64 MiB together (the ones its offset skips don't count); a `readFile` that
  scans over 262,144 tree entries along its path; a `log` walking past 262,144 commits or 1 GiB
  of them.
- A commit's date past 2^53 (git's fsck lets one reach 2^63) reads as the nearest number.
- `readFile`'s path is read as the store's file API reads one: empty segments are skipped, so
  `a//b`, `/a/b` and `a/b/` are `a/b`.
- A ref or path over 4,096 bytes, or a ref over 1,000 characters in `log`, is INVALID_INPUT.
- `readFile`'s type is `text/plain;charset=utf-8` for UTF-8 without a NUL (HTML, SVG and
  JavaScript included), else `application/octet-stream`; the name's extension is never read. A
  symlink reads as its target's path, not followed.
- A grove-rivet handle to a deleted repo reads its old data until the actor is destroyed, which
  the delete does next (or the namespace's next wake, if that failed).
