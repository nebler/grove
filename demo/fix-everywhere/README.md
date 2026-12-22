# Fix one file in 500 apps

500 small websites, each a Git repository of its own, all in one Rivet actor. They started from one template, and a file they share has a hole: a visitor's note can run as code. One call to [`grove-fleet`](../../packages/fleet/README.md) fixes the file in every app that has it, and the page shows each commit as it lands.

```sh
pnpm install && scripts/build-addon.sh      # once, from the checkout's root
pnpm --dir demo/fix-everywhere start        # then open http://127.0.0.1:8791
```

It needs Node 22.13 or later, pnpm, and Rust to build grove's addon. RivetKit's npm package carries its engine and starts it; the engine wants 4 GB free on the disk. The first start makes the apps, which took 13 to 20 s on a server with 4 ARM cores. Later starts keep them.

## What you see

1. **500 apps, taken over.** Each square is a website served straight from its repository's `main`. The shared `lib/notes.js` puts a visitor's note into the page as HTML, and one note replaces the page. Open a square to see it happen.
2. **One call.** *Fix it everywhere* runs this in the actor, with the file's git id and its new content:

   ```ts
   await fleet.replaceEverywhere({ oid, content, message, author }, { onReplaced });
   ```

   On that server it took 4.4 to 6.9 s for 493 apps, and finding the apps that ever had the file took 2 to 5 ms. Nothing is deployed: the next request to an app reads the new commit.
3. **Moved files are found.** Five owners had moved the file to `js/visitors/`. It is found by its content, so they are fixed too.
4. **Rewritten files are left alone.** Seven owners had changed the file. The fix does not overwrite their work, and the page lists them, since their hole is still open.
5. **It is Git.** Every fix is a commit in that app's own history. Clone any app with the command the page shows.

*Put the hole back* is the same call the other way round, so you can run it again.

## A recording

`pnpm --dir demo/fix-everywhere record` runs the fix on a demo that is up and writes `replay.html`, or the file you name after the demo's address: the same page with the run's real timing, commits and files, which needs no server. [One is kept](../replay/fix-everywhere/index.html) beside the workspace replay. Record on a fresh `data/`, or the histories hold every run before it.

## Settings

| | |
|---|---|
| `APPS` | How many apps, 1 to 500 |
| `DEMO_PORT` | The page's port, 8791 |
| `RIVET_RUN_ENGINE_PORT` | The engine's port, 6520. It uses the ones just above it too. |
| `RIVETKIT_STORAGE_PATH` | Where the apps are kept, `data/` in this folder |

The server listens on 127.0.0.1 and has no accounts. Each app is served sandboxed, so what its page runs cannot reach the demo's page.

`pnpm --dir demo/fix-everywhere test` starts the demo with 45 apps on ports of its own, and checks the fix, the moved and rewritten files, a clone, and a restart.
