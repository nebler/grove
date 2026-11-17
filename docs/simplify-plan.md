# Simplify plan (2026-11-17)

Nine review rounds found about 100 issues and the score never reached 9/10. About 70% of the
findings came from three design choices, each of which added coordination state that later fixes
then had to defend. This plan removes those choices instead of patching them. Code should get
shorter: the store is about 5,400 lines today and should end under 4,000.

`docs/guarantees.md`, `docs/store-design.md` and the README describe the code before this plan.
They are replaced at the end (step 5). Until then, do not keep them true sentence by sentence.

## What grove is

A git server whose repositories live in actors: one repository is one actor with its own SQLite,
so a fork is the host's copy-on-write fork of that actor. `grove-store` is the primitive (git's
formats, a `Repository` on a SQL seam, git's smart HTTP). `grove-artifacts` adds Cloudflare
Artifacts' rules. `grove-rivet` and OpenOrange's binding host them.

## Threat model (fixed; reviews judge against this and nothing wider)

- **Untrusted:** the bytes of a git HTTP request, and the values a user can put into a public
  call (ref names, paths, ids, file contents, lists of moves). They must not corrupt a repository,
  reach another repository, or make the process hold or do work without a bound.
- **Trusted:** the host's code. It is expected to call the store as documented. The store does
  not defend its API against a host that calls it wrongly.
- **Assumed from the host:** one `Repository` instance per database at a time (an actor, a
  Durable Object), transactions that apply all or nothing and run one at a time.

## Invariants (the whole list)

1. A ref only ever points at a complete, well-formed graph (quarantine, then the connectivity
   check, then the ref moves, in one transaction; as strict as `git fsck --strict`).
2. Every ref move is compare-and-set.
3. A crash at any point leaves a repository that is correct as it is, or that the next start
   cleans up. Recovery restarts work; it does not resume it.
4. gc never deletes an object a ref reaches, or that a request under way needs.
5. Work done for untrusted input is bounded, and the bound is enforced in one place.

## Non-goals

- Resuming a half-made repository after its runner died. A retry starts over on a new id.
- gc running while requests run.
- Forks past the host's fork depth of repositories larger than the clone cap (a documented limit).
- Mutation testing. `scripts/mutations.ts` is retired.
- Limits on a trusted host's own jobs.

## The changes

1. **gc takes the repository alone.** `Repository` holds a read/write lock in memory: every
   request shares it, gc (and a fork's `seal`) takes it exclusively. A fetch holds its share until
   its pack stream ends, is cancelled or errors; a stream nobody reads is aborted after an idle
   timeout. Waiting is first come, first served, so gc is not starved; a gc that waits too long
   answers "deferred". This removes pins (`pins.ts`, the `exports` and `pinned` tables), the
   generation counter, `GcRaced`, `steady`, `refsVersion` and `pinUnmoved`. gc still puts dead
   objects back into quarantine before it deletes them, so a crash mid-gc breaks nothing.
2. **A retry gets a new incarnation id.** A make whose lease lapsed is never resumed: its
   incarnation becomes a tombstone and the retry starts on a fresh id. A stale runner can then only
   write to an orphan, and its `finish` fails the compare-and-set. This removes fences from the
   store (`checkFence`, `FencedError`, the `fence` parameters), `sameIntent` resumption and the
   `copying` state. A repository that was emptied (`clear`) refuses every later write.
3. **A fork past the host's depth is an internal clone.** The source sends one pack of everything
   its refs reach (`send`), the new repository receives it (`receive`): the two paths every push and
   fetch already use, for example as a git bundle (refs, then a pack). This removes the page
   protocol (`copy.ts`, `copy-export.ts`, `copy-pages.ts`, the `captured` table, export sessions,
   cursors). A source over the clone cap is refused with a clear error.
4. **Limits are charged where bytes are read.** One request-scoped object carries the database
   handle and the meter, and is the only way to read an object, inflate, or parse a line: no caller
   can forget to charge because there is nothing else to call. Public `Repository` methods check
   their arguments once at the boundary (lengths, counts, safe integers) and pass on checked values.
   Two or three counters replace ten.
5. **Docs and comments.** One page (`docs/design.md`) replaces `guarantees.md` and
   `store-design.md`: the threat model, the invariants, the limits, the known limits. The README
   says what it is, how to run it and what was measured, without history. Comments say why; a doc
   comment that restates its function goes. A fetch reads top to bottom in at most three files.
6. **Performance is measured against plain git** (`scripts/perf.sh`, `git http-backend` beside
   grove on the same machine), and the numbers decide any storage change.

Order: 1, 2+3 and 6 in parallel, each in its own checkout. Then 4, on the merged result, then
OpenOrange's binding follows the new API, then 5. Then two reviews against the rubric below, one
fix pass, and stop.

## Rubric for 9/10

- Correct inside the threat model above: no blocker (data loss, a hole, unbounded work for
  untrusted input).
- A newcomer follows push, fetch, fork and gc in an hour: each is one short path through few
  files, with no state that exists only to coordinate two features.
- Within an agreed factor of plain git on push, clone and small fetch (set after the first
  baseline).
- `pnpm check` and the end-to-end suite green on the self-hosted instance.

## Rules for everyone working on this

- Delete before you add. If a change needs a new table, flag, counter or retry loop, stop and say
  why in your final message instead of adding it quietly.
- Tests: mostly end to end (`scripts/e2e.sh`, real git). Unit tests where e2e cannot make the case
  happen. Delete tests of machinery that is gone. No test that restates the implementation.
- Never keep or add complexity because it would make a good talking point.
- No file over about 250 lines is a guide, not a rule: do not split one path across files to meet it.
