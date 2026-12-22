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

| Call | What it does |
|---|---|
| `migrate()` | Makes the tables. Call it in Rivet's `onMigrate`. |
| `create(name)` | A new, empty repository. |
| `fork(source, name)` | A copy that shares every object with its source. Neither sees what the other writes next. |
| `repository(name)` | The repository of that name, or `NotFoundError`. |
| `remove(name)` | Deletes it. What others hold stays. If it is cut short, call it again. |
| `everHeld(oid)` | The names of the repositories that hold a file, in any version, by its git id. |
| `replaceEverywhere({ oid, content, message, author? })` | Commits a new content for that file to the default branch of each repository whose newest commit has it. Returns `{ replaced, failed }`. Safe to run again. |
| `metrics()` | Repositories, objects held and stored, and the database's size. |

## Measured

On a Hetzner server (4 ARM cores, 8 GB, Ubuntu) with a local Rivet 3.1.1 engine and the release build of the addon. The app is a React
starter with shadcn components (69 files) and five commits. The ranges are three rounds, each step alone on the machine.

| | An actor each | An actor each, made with Rivet's fork | One `grove-fleet` |
|---|---:|---:|---:|
| Disk an app | 284 KB | 74 KB | **35 KB** |
| Memory added by opening 290 of 300 apps | 280-291 MB | 191-220 MB | **44-60 MB** |
| Fix a file that 5 of 500 sleeping apps have | 8.9-9.4 s | | **0.9-1.1 s** |
| Fix a file that all 500 have | 10.5-11.0 s | | **8.4-8.7 s** |
| `git push`, median | 58-70 ms | 62-68 ms | 64-74 ms |
| A small commit, median | **18-20 ms** | **17-19 ms** | 23-26 ms |
| Make the 300 apps | **13.7-14.0 s** | 15.8-16.7 s | 24.8-27.7 s |
| Commits a second, 60 apps writing without pause | **258-271** | | 84-91 |

So a fleet is smaller, and quick to search and fix, and it writes more slowly. Spreading the apps over 4 fleets gave 169-175 commits a second and 8 gave
180-191. A neighbour that commits 1,000 lines without pause raised another repository's commit from 22 to 37 ms; with an actor each it
stayed at 18 ms.

Disk is the database's pages. The fork's figure is the pages that differ from its template, counted with the same store on
`node:sqlite`, since Rivet does not report it. Memory is the resident size of the host and the engine.

[`examples/fleet`](../../examples/fleet) has the programs: `bench.ts`, `busy.ts`, `fix.ts` and `fork-pages.ts`. Each reads its sample app
from the folder `TEMPLATE_DIR` names.

## When not to use it

- **Your repositories have little in common**, are large, or have long histories of large files. Give each its own actor.
- **Many of them write at the same moment.** One actor runs one transaction at a time. Spread them over several stores.
- **Their owners must not learn anything about each other**, not even by timing. No request reads another repository's objects, but
  writing a file a neighbour already stores can take less time. Use a store for each owner.

How it keeps repositories apart, and the test behind each guarantee: [design.md](../../docs/design.md#many-repositories-in-one-database-grove-fleet).
