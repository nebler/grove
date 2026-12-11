import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { WorkspaceRegistry } from "grove-rivet";
import { type Grove, startWorkspaces } from "grove-rivet/start";
import { createClient } from "rivetkit/client";
import { destroyActor, workspacesOfRun } from "grove-rivet/testing";
import { type Actors, Session, actorsOf } from "./session.js";

const FAILING = "try1-tests";
const NO_TOKEN = `injected: no token for ${FAILING}`;
const NO_MOVE = "injected: no branch move";
const RIVET_FORK_DEPTH = 16;

let grove: Grove;
let client: ReturnType<typeof createClient<WorkspaceRegistry>>;
const sessions: Session[] = [];

function failing(actors: Actors, action: string, error: string, which: (key: string) => boolean): Actors {
  return {
    fork: actors.fork,
    workspace: (key) => {
      const workspace = actors.workspace(key);

      return new Proxy(workspace, {
        get: (target, prop) => {
          if (prop === action && which(key)) return () => Promise.reject(new Error(error));

          // SAFETY: every other property is read from the actor handle unchanged.
          return target[prop as keyof typeof target];
        },
      });
    },
  };
}

async function started(actors: Actors, commits: number) {
  const session = new Session(actors, 50);

  sessions.push(session);
  await session.start();

  let s = await session.state();

  for (let i = 0; i < 100 && s.session.commits.length < commits; i++, s = await session.state()) await sleep(50);

  return { session, s };
}

async function listed(session: Session) {
  return (await workspacesOfRun(grove.engine, session.run)).map((w) => w.key.slice(session.run.length + 1)).sort();
}

const sentOf = (s: Awaited<ReturnType<Session["state"]>>) => ({ run: s.run, session: s.session.name, version: s.version });

before(async () => {
  grove = await startWorkspaces(undefined, 0, "127.0.0.1");
  client = createClient<WorkspaceRegistry>(grove.engine);
});

after(async () => {
  for (const session of sessions) {
    await session.close();

    for (const w of await workspacesOfRun(grove.engine, session.run)) await destroyActor(grove.engine, w.id);
  }

  await client.dispose();
  await grove.close();
});

it("a fork whose read token fails after its actor exists stays listed, with its error and no clone URL", async () => {
  const { session, s } = await started(failing(actorsOf(client), "readToken", NO_TOKEN, (key) => key.endsWith(`-${FAILING}`)), 2);

  await assert.rejects(session.act(sentOf(s), { kind: "fork", at: s.session.commits[0]?.oid ?? "" }), { message: `the fork failed: ${NO_TOKEN}` });

  const shown = await session.state();

  assert.deepEqual(shown.workspaces.map((w) => w.name).sort(), await listed(session));
  assert.deepEqual(shown.forks, []);
  assert.deepEqual(shown.workspaces.map((r) => [r.name, r.role, r.error, r.cloneUrl === null]), [
    ["workspace", "session", null, false],
    ["try1-tests", "fork not kept", NO_TOKEN, true],
    ["try1-cli", "fork not kept", null, false],
    ["try1-speed", "fork not kept", null, false],
  ]);
});

it("forks whose branch move back to an older commit fails stay listed, each with its error and its clone URL", async () => {
  const { session, s } = await started(failing(actorsOf(client), "moveBranch", NO_MOVE, () => true), 3);

  await assert.rejects(session.act(sentOf(s), { kind: "fork", at: s.session.commits[1]?.oid ?? "" }), { message: `the fork failed: ${[NO_MOVE, NO_MOVE, NO_MOVE].join("; ")}` });

  const shown = await session.state();

  assert.deepEqual(shown.workspaces.map((w) => w.name).sort(), await listed(session));
  assert.deepEqual(shown.forks, []);
  assert.deepEqual(shown.workspaces.map((r) => [r.name, r.role, r.error, r.cloneUrl === null]), [
    ["workspace", "session", null, false],
    ["try1-tests", "fork not kept", NO_MOVE, false],
    ["try1-cli", "fork not kept", NO_MOVE, false],
    ["try1-speed", "fork not kept", NO_MOVE, false],
  ]);
});

it("a session forked and kept 16 times is refused a 17th fork at Rivet's fork depth, with its version as it was and every workspace listed", { timeout: 120_000 }, async () => {
  const { session } = await started(actorsOf(client), 1);

  for (let round = 1; round <= RIVET_FORK_DEPTH; round++) {
    const s = await session.state();

    await session.act(sentOf(s), { kind: "fork", at: s.session.commits[0]?.oid ?? "" });

    const forked = await session.state();

    await session.act(sentOf(forked), { kind: "keep", name: `try${round}-cli` });
  }

  const deepest = await session.state();
  const key = `${session.run}-try${RIVET_FORK_DEPTH}-cli`;

  await assert.rejects(session.act(sentOf(deepest), { kind: "fork", at: deepest.session.commits[0]?.oid ?? "" }), {
    message: `refused: try${RIVET_FORK_DEPTH}-cli can't be forked: workspace ${key} is ${RIVET_FORK_DEPTH} forks deep, Rivet's fork depth: it can't be forked`,
  });

  const shown = await session.state();

  assert.deepEqual([shown.version, shown.session.name, shown.forks], [deepest.version, `try${RIVET_FORK_DEPTH}-cli`, []]);
  assert.deepEqual(shown.workspaces.map((w) => w.name).sort(), await listed(session));
  assert.equal(shown.workspaces.length, 1 + 3 * RIVET_FORK_DEPTH);
});
