# grove (prototype)

Git repositories as Rivet actors, with an API shaped like Cloudflare Artifacts.
Prototype: built 2026-11-16 to prove the design end to end. Not published.

- `src/git.ts`: git's formats (pkt-line, objects, packfiles with deltas). No Rivet code.
- `src/repo.ts`: one repo = one actor. Objects (compressed) and refs in its SQLite; the file API (`commit`, `read`, `list`, `log`, `info`) as actions; `branchMoved` events; `onFork`.
- `src/serve.ts`: git smart HTTP in `onRequest`: fetch over protocol v2 with negotiation (v1 for old clients), push over v1; packs stream out.
- `src/namespace.ts`: one namespace = one actor: `create`, `get`, `list`, `delete`, `fork`, tokens.
- `src/server.ts`: starts Rivet and a front door that maps `http://host:8787/<ns>/<repo>.git` to the repo's actor.

Run on the VPS, self-hosted: `scripts/selfhost.sh` once (a `rivetdev/engine` control plane in Podman,
port 6420 on localhost, token kept on the server), then `SELFHOST=1 scripts/dev.sh` (grove joins as a node),
then `scripts/dev.sh sh 'BIG=1 bash scripts/e2e.sh'`. Without `SELFHOST=1`, RivetKit starts its own engine.
Latest result: `e2e-result.txt` (57 checks, real git CLI, self-hosted control plane).

## Measured (VPS, 4 vCPU arm64), expressjs/express: 6,186 commits, 32,576 objects

| | |
|---|---|
| push | 12 s |
| clone, actor awake | 4.2 s (was 55 s before negotiation, compressed storage and the hex read) |
| clone, actor asleep | 12.4 s |
| fetch of one new commit | 1 object sent |
| fork | 94 ms |
| grove process after a push | ~400 MB (the container, with the engine and file cache, ~840 MB) |

Two RivetKit 3.1.1 behaviours worked around here, worth reporting upstream:
- a BLOB column comes back as a JS array of numbers: slow and large. `hex(z)` in the SQL avoids it.
- Rivet's gateway reads `Authorization` as its own token, so git's credentials travel as `x-grove-authorization`.

## Not in the prototype

Protocol v2 for push (git doesn't use it); deltas in packs we send (packs are ~5x GitHub's size);
limits; Cloudflare's numeric error codes; copy past fork depth 16; garbage collection of objects
a crashed push left; the OpenOrange adapter.
