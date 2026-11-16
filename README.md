# grove (prototype)

Git repositories as Rivet actors, with an API shaped like Cloudflare Artifacts.
Prototype: built 2026-11-16 to prove the design end to end. Not published.

- `src/git.ts`: git's formats (pkt-line, objects, packfiles with deltas). No Rivet code.
- `src/repo.ts`: one repo = one actor. Objects and refs in its SQLite; git smart HTTP (v1) in `onRequest`; the file API (`commit`, `read`, `list`, `log`, `info`) as actions; `branchMoved` events; `onFork`.
- `src/namespace.ts`: one namespace = one actor: `create`, `get`, `list`, `delete`, `fork`, tokens.
- `src/server.ts`: starts Rivet and a front door that maps `http://host:8787/<ns>/<repo>.git` to the repo's actor.

Run on the VPS: `scripts/dev.sh` (sync + restart in Podman), then `scripts/dev.sh sh 'BIG=1 bash scripts/e2e.sh'`.
Latest result: `e2e-result.txt` (47 checks, real git CLI).

## Not in the prototype

Protocol v2; have/want negotiation (every fetch sends the whole history, hence "no common commits"
and a 55 s clone of expressjs/express); limits; Cloudflare's numeric error codes; copy past
fork depth 16; garbage collection of objects a crashed push left; the OpenOrange adapter.
