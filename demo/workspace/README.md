# An agent's workspace you can rewind and fork

A scripted agent builds a small project in a grove workspace actor, one commit per step. You rewind it to any commit, fork it into three actors that go on with different plans, keep one, and clone any of them with git.

[Compare three forks in your browser](https://nebler.github.io/grove/) without starting an engine. The [replay](../replay/index.html) shows recorded timings, changes and command output from a local run. Each download is a Git bundle with the six shared commits and that fork's three commits.

```sh
pnpm install && scripts/build-addon.sh      # once, from the checkout's root
pnpm --dir demo/workspace start             # then open http://127.0.0.1:8790
```

It needs Node 22.13 or later, pnpm, and Rust to build grove's addon. No container, no account, no key: RivetKit's npm package carries its engine for macOS and Linux and starts it on the laptop (`127.0.0.1:6420`), and grove's git front door listens on `127.0.0.1:8787`. The agent is a script (`agent.ts`), deterministic, a step every 2.5 s (`STEP_MS`); the page is on `DEMO_PORT`, 8790 by default.

## What you see

1. **A workspace being worked in.** The agent writes `wordfreq`, a word counter, in six steps. Each step is a `commit` to `main` that names the tip it built on (`expect`), so a writer that had not seen the tip would get a conflict, not overwrite it. The timeline grows as it commits.
2. **Rewind.** Choose a commit (by mouse or keyboard): the page shows the files as they were then and the diff to the commit before, read from the store by commit id. *Continue from here* saves the current line as a branch (`before-rewind-1`) and moves `main` back to that commit in one call (`rewind`), both or neither, and the agent goes on from there. The old line is listed under the session's branches.
3. **Fork into three.** One button forks the workspace's actor three times with Rivet's copy-on-write actor fork (`forkWorkspace`). Three agents go on at once from the same commit, each with its own plan (tests, a command line, speed). Each column shows what its fork took, timed by the demo server around `forkWorkspace`: on a shared Apple M4 Pro, 56 to 425 ms each (20 of 21 under 110 ms) across seven tries of three at once in two runs, each on an engine just started, not counting the first fork since the engine started, whose three took 3.5 to 3.7 s in one run and 10.7 to 18.7 s in the other. The commits below its dashed line are the history the three share, with the same ids. A fork of a fork counts toward Rivet's fork depth of 16: after 16 rounds of fork and keep, the session is 16 forks deep and the next fork is refused (grove's `LimitError`; the page shows the refusal and the session goes on). There is no full copy to fall back on.
4. **Keep one.** *Keep this one* makes that fork's actor the session: its line is now the session's main line, and the others stay as they are, each still a workspace with its history.
5. **git.** Every workspace, the session and each fork, has a clone URL with its read token on the page (`workspaceRemote` and the actor's `readToken`). `git clone <url>` gives the timeline's commits, ids included, and the rewound line as `origin/before-rewind-1`:

   ```sh
   git clone http://x:<token>@127.0.0.1:8787/_workspace/ws-<id>-try1-cli.git && git -C ws-<id>-try1-cli log --oneline
   ```

   ```
   c087f38 Document the command
   4a9bb2a Read standard input when no file is given
   11122cd Add a wordfreq command
   7bbf2bd Ignore case and punctuation
   6e5d9b1 Count each word
   56fdd23 Split a text into words
   449b017 Start wordfreq: a README and a package
   ```

Every action (fork, continue, keep) names what the page last saw, as a commit names `expect`: this run of the server (the prefix of its workspaces' names, `ws-<id>`), the session's workspace, the session's version, and for a fork the commit to fork at. The server runs actions and reads of the session one at a time, so a version always comes with the view it describes. An action that names anything else than what is current is refused, and the page shows the refusal and refreshes; the same action sent again before any other (a double click, or two tabs clicking the same thing) gets the first one's answer instead of running again. Only the latest action is remembered: a repeat sent after a different action is refused as stale, so it is never run twice either way. If the agent committed between the page's view and a fork, the forks start at the commit the page showed.

## What it shows about grove

Each workspace is a [`grove-store`](../../packages/store/README.md) repository inside a Rivet actor's SQLite database, grove-rivet's `workspace` actor ([`workspace.ts`](../../packages/rivet/src/workspace.ts)), one actor per workspace, keyed by its name. The demo calls it through grove-rivet's `workspaceClient`, which gives the store's own error classes: `commit`, `filePaths`, `log`, `diff`, `readCommit`, `branches`, `rewind`, `moveBranch` (a fork made at an older commit moves its `main` there) and `readToken`, and reads files with `readMany`, which streams their raw bytes. Rewind is reading by commit id and one call that keeps the old line as a branch and moves `main`, in one transaction; a fork is the actor's fork (`forkWorkspace`), so the workspace's history goes with it; git is grove's front door sending a clone to the workspace actor, which serves it with [`grove-git`](../../packages/git/src/index.ts)'s smart HTTP over the same repository, read-only, no export step.

## On an agent platform

A workspace per agent is an actor per agent, with its files and their history in the actor's own SQLite. Rewind is a ref move. Trying three approaches is three actor forks, cheap enough to do per decision. Any git client, a person's or a CI job's, can clone what an agent did.

## The test

`pnpm --dir demo/workspace test` starts the demo server with 1.1 s steps and drives it over HTTP, without a browser: the six commits, the files and diff of an older commit, a fork and a rewind sent at once, the same fork sent twice, keeping a fork while its agents run, state read while a keep runs, a fork named at an older commit, actions naming another workspace, another server run or an inexact version, a rewind sent against an earlier session, and the same rewind sent twice, and actions refused for what they ask, which leave the version where it was. After each, it checks that every workspace actor whose name begins with the run's prefix, as the engine's list of actors (`GET /actors?name=workspace`, [`engine-actors.ts`](../../packages/rivet/scripts/engine-actors.ts)) gives them, is one the page lists (no actor stranded), that each timeline equals `git log` of a fresh clone, and that `git fsck --strict` passes on a clone of every workspace. A second file, `fork-failure.test.ts`, starts grove in its own process and makes a fork go wrong after its actor exists (the fork's read token fails, or its move back to an older commit does), and forks and keeps a session 16 times until the 17th fork is refused at Rivet's fork depth; each time it checks that the session lists every workspace the engine holds under the run's prefix. Together they take about a minute; they then destroy the workspace actors they made and stop grove, which stops the engine. The files run one at a time, since each starts an engine on 6420, and with `--test-force-exit`, since a RivetKit process can stay alive after its registry shut down ([notes](../../docs/rivet-notes.md#shutdown-can-leave-the-process-running)). It is not part of the root `pnpm test`, since it starts RivetKit's engine and needs ports 6420, 8787 and 8791 free (stop the demo first) and git on the `PATH`.

## Good to know

- Ctrl-C stops the demo, grove's front door and RivetKit's engine and services. The workspaces stay in `~/.rivetkit`.
- The session (which workspace is the session, the forks, the agents' progress) lives in the demo server's memory. A restart starts a new session whose workspaces' names begin with a new prefix (`ws-<id>-`); the earlier workspaces stay, and their clone URLs keep working, but the new page does not list them.
- RivetKit's engine locks its storage (`~/.rivetkit/var/engine`). If another project's engine already runs on it, this one fails its health check; give it storage of its own with `RIVETKIT_STORAGE_PATH`.
- RivetKit's services process listens on `PORT` if it is set, so the demo's own port is `DEMO_PORT`.
- The server has no authentication beyond the read tokens in the clone URLs and listens on 127.0.0.1 only.
- The fork plans write their files on top of wherever the build had got to: forked early, the tests may test a function that is not there yet.
