# grove-fleet

Thousands of small Git repositories in one SQLite database, such as one Rivet actor's. What they share is stored once, so you can ask
which of them hold a file, and fix it in all of them, with one call.

```ts
import { Fleet } from "grove-fleet";

const fleet = new Fleet(c.db);

const template = await fleet.create("template");
await template.commit({ expect: null, message: "Start", changes: files });

const app = await fleet.fork("template", "app-1");
await gitHttp(app, request, { read: true, write: true });

await fleet.everHeld(oid);
await fleet.replaceEverywhere({ oid, content: fixed, message: "Security fix" });
```

`create`, `fork` and `repository` return an ordinary [`Repository`](../store/README.md): files, history, `git clone` and `git push`
work as they do for a repository with a database of its own.

[`demo/fix-everywhere`](../../demo/fix-everywhere) shows that last call on 500 small websites.

| Call | What it does |
|---|---|
| `migrate()` | Makes the tables. Call it in Rivet's `onMigrate`. |
| `create(name)` | A new, empty repository. |
| `fork(source, name)` | A copy that shares every object with its source. Neither sees what the other writes next. |
| `repository(name)` | The repository of that name, or `NotFoundError`. |
| `remove(name)` | Deletes it. What others hold stays. If it is cut short, call it again. |
| `everHeld(oid)` | The names of the repositories that hold a file, in any version, by its git id. |
| `replaceEverywhere({ oid, content, message, author? }, { onReplaced? })` | Commits a new content for that file to the default branch of each repository whose newest commit has it. Returns `{ replaced, failed }`, and calls `onReplaced` as each commit lands. Safe to run again. |
| `metrics()` | Repositories, objects held and stored, and the database's size. |

## Measured

On a Hetzner server (4 ARM cores, 8 GB, Ubuntu) with a local Rivet 3.1.1 engine and the release build of the addon. The app is a React
starter with shadcn components (69 files) and five commits. The ranges are three rounds, each step alone on the machine.

| | An actor each | An actor each, made with Rivet's fork | One `grove-fleet` |
|---|---:|---:|---:|
| Disk an app | 292 KB | 74 KB | **35 KB** |
| Memory added by opening 290 of 300 apps | 289-304 MB | 186-222 MB | **29-57 MB** |
| Fix a file that 5 of 500 sleeping apps have | 8.8-9.0 s | | **0.8-0.9 s** |
| Fix a file that all 500 have | 10.7-11.2 s | | **7.3-7.5 s** |
| `git push`, median | 57-60 ms | 63-65 ms | 54-57 ms |
| A small commit, median | **18-19 ms** | **18-19 ms** | 20-21 ms |
| Make the 300 apps | **13.4-13.8 s** | 15.5-16.9 s | 23.1-23.4 s |
| Commits a second, 60 apps writing without pause | **255-281** | | 99-101 |

So a fleet is smaller, and quick to search and fix, and it commits more slowly when many write at once. One store runs
its commits one after another. Spreading the apps over 4 fleets gave 197-203 commits a second and 8 gave 207-228. A neighbour that
commits 1,000 lines without pause raised another repository's commit from 21 to 33 ms; with an actor each it stayed at 18 ms.

Disk is the database's pages. The fork's figure is the pages that differ from its template, counted with the same store on
`node:sqlite`, since Rivet does not report it. Memory is the resident size of the host and the engine;
the fleet's range takes in an earlier run too. A restarted engine began at 104 or at about 400 MB, by how full its own log was when it
stopped, and its first clone then took 0.5 or 0.9 s.

[`examples/fleet`](../../examples/fleet) has the programs: `bench.ts`, `busy.ts`, `fix.ts` and `fork-pages.ts`. Each reads its sample app
from the folder `TEMPLATE_DIR` names.

## When not to use it

- **Your repositories have little in common**, are large, or have long histories of large files. Give each its own actor.
- **Many of them write at the same moment.** One actor runs one transaction at a time. Spread them over several stores.
- **Their owners must not learn anything about each other**, not even by timing. No request reads another repository's objects, but
  writing a file a neighbour already stores can take less time. Use a store for each owner.

How it keeps repositories apart, and the test behind each guarantee: [design.md](../../docs/design.md#many-repositories-in-one-database-grove-fleet).
