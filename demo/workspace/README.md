# An agent's workspace you can rewind and fork

A scripted agent builds a small project in a grove workspace, one commit per step. You rewind it to any commit, fork it into three actors that go on with different plans, keep one, and clone any of them with git.

```sh
pnpm install && scripts/build-addon.sh      # once, from the checkout's root
pnpm --dir demo/workspace start             # then open http://127.0.0.1:8790
```

It needs Node 22.13 or later, pnpm, and Rust to build grove's addon. No container, no account, no key: RivetKit's npm package carries its engine for macOS and Linux and starts it on the laptop (`127.0.0.1:6420`), and grove's git front door listens on `127.0.0.1:8787`. The agent is a script (`agent.ts`), deterministic, a step every 2.5 s (`STEP_MS`); the page is on `DEMO_PORT`, 8790 by default.

## What you see

1. **A workspace being worked in.** The agent writes `wordfreq`, a word counter, in six steps. Each step is a `commit` to `main` that names the tip it built on (`expect`), so a writer that had not seen the tip would get a conflict, not overwrite it. The timeline grows as it commits.
2. **Rewind.** Click a commit: the page shows the files as they were then and the diff to the commit before, read from the store by commit id. *Continue from here* saves the current line as a branch (`before-rewind-1`), moves `main` back to that commit, and the agent goes on from there. The old line is listed under the session's branches.
3. **Fork into three.** One button forks the workspace's actor three times with Rivet's actor fork, which copies nothing at fork time. Three agents go on at once from the same commit, each with its own plan (tests, a command line, speed). Each column shows what its fork took (122 to 157 ms each in two tries of three at once on an Apple M4 Pro, measured inside the namespace actor; the page also shows the whole call), and the commits below its dashed line are the history the three share, with the same ids.
4. **Keep one.** *Keep this one* makes that fork's actor the session: its line is now the session's main line, and the others stay as they are, each still a repository with its history.
5. **git.** Every repository, the session and each fork, has a clone URL with a read token on the page. `git clone <url>` gives the timeline's commits, ids included, and the rewound line as `origin/before-rewind-1`:

   ```sh
   git clone http://x:<token>@127.0.0.1:8787/ws-<id>/try1-cli.git && git -C try1-cli log --oneline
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

## What it shows about grove

The workspace is a [`grove-store`](../../packages/store/README.md) repository inside a Rivet actor's SQLite database ([`grove-rivet`](../../packages/rivet/src/repo.ts)'s repository actor, created and forked through its namespace actor). The demo uses the store's file API as it is: `commit`, `read`, `list`, `log`, `diff`, `readCommit` and `updateRefs`. Rewind is reading by commit id and moving a ref; a fork is the actor's fork, so the workspace's history goes with it; git is the store's own smart HTTP, no export step.

## On an agent platform

A workspace per agent is an actor per agent, with its files and their history in the actor's own SQLite. Rewind is a ref move. Trying three approaches is three actor forks, cheap enough to do per decision. Any git client, a person's or a CI job's, can clone what an agent did.

## The test

`pnpm --dir demo/workspace test` starts the demo server with 1.1 s steps and drives it without a browser: the six commits, the files and diff of an older commit, continue from it, a fork into three, keep one, and a real `git clone` compared with the timeline (about 17 s). It is not part of the root `pnpm test`, since it starts RivetKit's engine and needs ports 6420, 8787 and 8791 free (stop the demo first) and git on the `PATH`.

## Good to know

- RivetKit's engine and its services process keep running after the demo stops, and keep their data in `~/.rivetkit`. Each start of the demo makes a new namespace (`ws-<id>`), so runs do not meet.
- RivetKit's services process listens on `PORT` if it is set, so the demo's own port is `DEMO_PORT`.
- The server has no authentication beyond the read tokens in the clone URLs and listens on 127.0.0.1 only.
- The fork plans write their files on top of wherever the build had got to: forked early, the tests may test a function that is not there yet.
