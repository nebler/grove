# An agent's workspace you can rewind and fork

A scripted agent builds a small project in a grove workspace, one commit per step. You rewind it to any commit, fork it into three actors that go on with different plans, keep one, and clone any of them with git.

```sh
pnpm install && scripts/build-addon.sh      # once, from the checkout's root
pnpm --dir demo/workspace start             # then open http://127.0.0.1:8790
```

It needs Node 22.13 or later, pnpm, and Rust to build grove's addon. No container, no account, no key: RivetKit's npm package carries its engine for macOS and Linux and starts it on the laptop (`127.0.0.1:6420`), and grove's git front door listens on `127.0.0.1:8787`. The agent is a script (`agent.ts`), deterministic, a step every 2.5 s (`STEP_MS`); the page is on `DEMO_PORT`, 8790 by default.

## What you see

1. **A workspace being worked in.** The agent writes `wordfreq`, a word counter, in six steps. Each step is a `commit` to `main` that names the tip it built on (`expect`), so a writer that had not seen the tip would get a conflict, not overwrite it. The timeline grows as it commits.
2. **Rewind.** Choose a commit (by mouse or keyboard): the page shows the files as they were then and the diff to the commit before, read from the store by commit id. *Continue from here* saves the current line as a branch (`before-rewind-1`) and moves `main` back to that commit in one call (`rewind`), both or neither, and the agent goes on from there. The old line is listed under the session's branches.
3. **Fork into three.** One button forks the workspace's actor three times with Rivet's copy-on-write actor fork (past Rivet's fork depth of 16, grove makes a full copy instead, and the page says so). Three agents go on at once from the same commit, each with its own plan (tests, a command line, speed). Each column shows what its fork took (103 to 349 ms each across four tries of three at once on a shared Apple M4 Pro, measured inside the namespace actor; the page also shows the whole call), and the commits below its dashed line are the history the three share, with the same ids.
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

Every action (fork, continue, keep) names what the page last saw, as a commit names `expect`: this run of the server (its namespace), the session's repository, the session's version, and for a fork the commit to fork at. The server runs actions and reads of the session one at a time, so a version always comes with the view it describes. An action that names anything else than what is current is refused, and the page shows the refusal and refreshes; the same action sent again before any other (a double click, or two tabs clicking the same thing) gets the first one's answer instead of running again. Only the latest action is remembered: a repeat sent after a different action is refused as stale, so it is never run twice either way. If the agent committed between the page's view and a fork, the forks start at the commit the page showed.

## What it shows about grove

The workspace is a [`grove-store`](../../packages/store/README.md) repository inside a Rivet actor's SQLite database ([`grove-rivet`](../../packages/rivet/src/repo.ts)'s repository actor, created and forked through its namespace actor). The demo uses the store's file API as it is: `commit`, `read`, `list`, `log`, `diff`, `readCommit`, `rewind` and `updateRefs` (a fork made at an older commit moves its `main` there). Rewind is reading by commit id and one call that keeps the old line as a branch and moves `main`, in one transaction; a fork is the actor's fork, so the workspace's history goes with it; git is [`grove-git`](../../packages/git/src/index.ts)'s smart HTTP over the same repository, no export step.

grove-rivet also has a `workspace` actor ([`workspace.ts`](../../packages/rivet/src/workspace.ts)): the same file API with no namespace or tokens, a workspace per actor, whose file reads stream the raw bytes as requests to the actor (`readWorkspaceFile`, `readWorkspaceFiles`, `exportWorkspaceFiles`) where the repository actor's `read` action returns base64. The demo does not use it, because every line it shows has a clone URL, and grove's git front door reaches an actor only through a namespace's names, that is a repository actor; a workspace actor has no git URL.

## On an agent platform

A workspace per agent is an actor per agent, with its files and their history in the actor's own SQLite. Rewind is a ref move. Trying three approaches is three actor forks, cheap enough to do per decision. Any git client, a person's or a CI job's, can clone what an agent did.

## The test

`pnpm --dir demo/workspace test` starts the demo server with 1.1 s steps and drives it over HTTP, without a browser: the six commits, the files and diff of an older commit, a fork and a rewind sent at once, the same fork sent twice, keeping a fork while its agents run, state read while a keep runs, a fork named at an older commit, actions naming another repository, another server run or an inexact version, a rewind sent against an earlier session, and the same rewind sent twice, and actions refused for what they ask, which leave the version where it was. After each, it checks that every repository the namespace holds is one the page lists (no actor stranded), that each timeline equals `git log` of a fresh clone, and that `git fsck --strict` passes on a clone of every repository. A second file, `fork-failure.test.ts`, starts grove in its own process, makes the read token of one fork fail after its actor exists, and checks that the session still lists every repository the namespace holds. Together they take about a minute; they then delete the repositories they made and stop grove, which stops the engine; the empty namespaces stay in `~/.rivetkit`. The files run one at a time, since each starts an engine on 6420, and with `--test-force-exit`, since a RivetKit process can stay alive after its registry shut down ([notes](../../docs/rivet-notes.md#shutdown-can-leave-the-process-running)). It is not part of the root `pnpm test`, since it starts RivetKit's engine and needs ports 6420, 8787 and 8791 free (stop the demo first) and git on the `PATH`.

## Good to know

- Ctrl-C stops the demo, grove's front door and RivetKit's engine and services. The repositories stay in `~/.rivetkit`.
- The session (which repository is the session, the forks, the agents' progress) lives in the demo server's memory. A restart starts a new session in a new namespace (`ws-<id>`); the earlier repositories stay, and their clone URLs keep working, but the new page does not list them.
- RivetKit's services process listens on `PORT` if it is set, so the demo's own port is `DEMO_PORT`.
- The server has no authentication beyond the read tokens in the clone URLs and listens on 127.0.0.1 only.
- The fork plans write their files on top of wherever the build had got to: forked early, the tests may test a function that is not there yet.
