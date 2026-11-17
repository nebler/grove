# What grove promises

2026-11-17. What `grove-store` (the primitive) and `grove-artifacts` (Cloudflare Artifacts' rules)
guarantee to whoever hosts them, and the tests that prove each. Tests named `e2e:` are checks in
[`scripts/e2e.sh`](../scripts/e2e.sh) (real git and curl against the running self-hosted instance);
`unit:` are in `packages/*/test/` (`pnpm check`); `orange:` are in OpenOrange's
`tests/artifacts/artifacts.test.ts` (real git against `orange dev`).

## 1. A ref only ever points at a whole graph of the right types

Every object a ref reaches exists, and is of the type whatever names it says: a commit's tree is a
tree and its parents commits, a tree's entries trees or blobs (a submodule's commit is another
repository's), a tag's object the type the tag says. A branch (`refs/heads/…`) names a commit.

How: every new object enters a quarantine table (an insert trigger). Before any ref moves, in the
same transaction, the store walks what the new target reaches through quarantined objects and
releases them only if the walk finds nothing missing or mistyped; an object out of quarantine is
known whole, so the walk stops there, as git's connectivity check stops at what the existing refs
reach. This holds for pushes, `updateRefs`, the file API's `commit` and a copy's last page alike,
because all four move refs through one function. Before gc deletes anything, every object it will
delete goes back into quarantine, so a gc stopped half-way never leaves an object that counts as
whole without the objects it names.

- e2e: "a branch at a commit whose tree is missing: refused, no branch"
- e2e: "a whole commit whose parent is that refused one: refused too (the parent stayed in quarantine)"
- e2e: "a branch at a blob: refused"
- e2e: "after the hostile pushes the repo still clones and fscks"
- unit: "creates, moves and deletes branches by compare-and-set, all or each" (a branch to a missing commit is refused)
- Not tested: gc stopped between its delete batches (no hook stops it there yet; the order above is argued in `gc.ts`).

## 2. Hostile input is bounded in memory before it is trusted, and refused unread when the caller isn't allowed

- A push's body is held up to its limit (64 MiB), a fetch's up to 8 MiB; each again after gunzip.
- Every inflate of a pack entry is bounded by the size its header claims (`maxOutputLength`), and
  that size by the per-file limit (32 MiB) before anything is allocated. A delta's result size is
  checked the same way. What a pack holds at once as delta bases is bounded by 256 MiB.
- The limits (64 MiB, 50,000 objects, 32 MiB a file) are checked before the first object is stored.
- The token is checked before a body is read; a read token's push is refused (403) before it. In
  OpenOrange the git route accepts only git's three requests and checks the token and its write
  scope before it reads a byte of the body.

- e2e: "a blob whose header says 1 byte and whose stream makes 3 GiB: refused unread"
- e2e: "100 delta bases of 30 MiB (3 GB to hold at once) from a 3 MiB pack: refused at 256 MiB"
- e2e: "a fetch body that gunzips to 3 GiB, sent with a read token: 413"
- e2e: "the server stayed up, and its peak memory grew by under 700 MiB"
- e2e: "a file over 32 MiB…", "a push over 64 MiB…", "a push of 50,002 objects: refused with git's unpack error, no branch"
- e2e: "read token: clone works, push refused with 403"; "no token: refused with 401"
- orange: "refuses a read token's push, and a path that isn't git's, before reading the body"
- unit: "300 mutated packs: each is read or refused with an Error, under the limits"; "refuses a header over the per-file limit before inflating anything"

## 3. Every ref move is compare-and-set

A move names where the ref must be (`expect`, null for "doesn't exist"); it lands only if the ref
is still there, checked inside the transaction that moves it. Pushes, `updateRefs`, `commit`
(`expect` optional) and a copy's refs all go through it.

- e2e: "the loser was refused by the server's compare-and-set", "exactly one push wins", "the branch is the winner's commit"
- e2e: "commit with a stale expect: conflict"; "updateRefs with a stale expect moves nothing"
- unit: "refuses a commit onto a branch that moved, and leaves the branch alone"; "creates, moves and deletes branches by compare-and-set, all or each"

## 4. Lifecycle operations are serialized per repo incarnation, have an operation ID, and a retry only resumes the same operation

- A repo's incarnation is a random id, never reused. Hosts address the repo's database by it (Rivet:
  actor key `[namespace, id]`; OpenOrange: object `<namespace>/<id>`), and tokens belong to it.
- Making a repo (create, fork, a fork's copy) is an operation recorded before the host does anything:
  its own id, everything the caller asked for (source incarnation, read-only, default-branch-only,
  description, default branch) and a lease its runner renews. Every step is conditional on the
  operation and the lease. A retry takes the operation over only when it asks for the same thing and
  the lease has lapsed (or the host restarted, ending every runner), and goes on with what was recorded.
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
- orange: "a fork into a deleted repo's name gets the source's history, not an empty repo"

## 5. A crash at any step leaves a state that recovery finishes or clears

| Stopped in | Left on disk | Recovery |
|---|---|---|
| a push, between object batches and its refs | objects nothing reaches, in quarantine; a `pushStarted` mark | the host finds the mark on start and schedules gc (Rivet: actor schedule; OpenOrange: durable alarm) |
| a push refused after storing objects | the same, without the mark | the host schedules gc from the push's `clean: false` |
| a create or fork | the row with its operation | the caller's retry of the same request resumes it; a delete clears it |
| a fork that became a copy | the row in `copying`, the copy's cursor | the retry resumes the copy where its last page landed |
| a delete | the tombstone | the next start finishes it (Rivet: namespace wake; OpenOrange: the binding's first call) |
| gc | some dead objects deleted, the rest back in quarantine | nothing is needed: the next gc deletes the rest |

- e2e: the "crash: the server is SIGKILLed in the middle of a push" section (8 checks, from "the push stopped at the hook" to "the same push, retried, succeeds")
- orange: "collects what a refused push stored, on an alarm that survives a restart"
- unit: "a push stopped between its objects and its refs leaves the refs; a restart finds it; gc clears it"
- unit: "finishes a create a crash interrupted when it is retried"; "deletes a repo and its tokens; false for none; a restart finishes an interrupted delete"
- unit: "copies a repository page by page into an empty one, and resumes after a stop"
- e2e: "after a control plane restart the fork's branch is unchanged" (self-hosted)

## 6. A copy never publishes refs to objects it didn't copy

The first page captures the source's refs and opens an export session; until it expires (10 minutes
after its last page), the source's gc keeps what the captured refs reach, so the pages that follow
can't miss an object those refs need. A page is at most 4 MiB of rows (or one larger row), one
transaction on the copy. The refs land last, in one transaction, each only on a whole graph (1);
a gap (a session that expired between pages) lands nothing and the copy starts over. A copy
resumes only from the source it began with.

- unit: "keeps what the captured refs reach when the source's gc runs mid-copy, and resumes only from its own source"
- unit: "holds a page to PAGE_BYTES, or one row larger than that"
- e2e: "a fork chain 18 deep: 1-16 Rivet forks, 17 a copy, 18 a fork of the copy"; "all 18 clone the source's HEAD and pass git fsck --strict"

## 7. Read-only means read-only, in both places

A repo created or forked read-only has it in its namespace row (tokens get no write access) and in
the repository's own settings (every write refuses: push, `commit`, `updateRefs`).

- e2e: "a repo created read-only refuses the file API's commit and a push (403)"; "readOnly fork: clone works, push refused with 403"
- orange: "a repo created read-only refuses pushes"
- unit: "refuses every write when read-only"
