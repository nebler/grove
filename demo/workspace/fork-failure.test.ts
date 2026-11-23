import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Registry } from "grove-rivet";
import { type Grove, startGrove } from "grove-rivet/start";
import { createClient } from "rivetkit/client";
import { type Actors, Session, actorsOf } from "./session.js";

const FAILING = "try1-tests";
const NO_TOKEN = `injected: no token for ${FAILING}`;
const NO_MOVE = "injected: no ref move";

let grove: Grove;
let client: ReturnType<typeof createClient<Registry>>;
const sessions: Session[] = [];

function tokenFailsFor(repo: string, actors: Actors): Actors {
  return {
    repo: actors.repo,
    namespace: (name) => {
      const ns = actors.namespace(name);

      return {
        create: (...args) => ns.create(...args),
        fork: (...args) => ns.fork(...args),
        createToken: (...args) => (args[0] === repo ? Promise.reject(new Error(NO_TOKEN)) : ns.createToken(...args)),
      };
    },
  };
}

function refMovesFail(actors: Actors): Actors {
  return {
    namespace: actors.namespace,
    repo: (namespace, id) => {
      const repo = actors.repo(namespace, id);

      return new Proxy(repo, {
        get: (target, prop) => {
          if (prop === "updateRefs") return () => Promise.reject(new Error(NO_MOVE));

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
  return (await client.namespace.get([session.namespace]).list({ limit: 100 })).repos.map((r) => r.name).sort();
}

before(async () => {
  grove = await startGrove(undefined, 0, "127.0.0.1");
  client = createClient<Registry>(grove.engine);
});

after(async () => {
  for (const session of sessions) {
    for (const r of (await session.state()).repositories) await client.namespace.get([session.namespace]).delete(r.name);

    await session.close();
  }

  await client.dispose();
  await grove.close();
});

it("a fork whose read token fails after its actor exists stays listed, with its error and no clone URL", async () => {
  const { session, s } = await started(tokenFailsFor(FAILING, actorsOf(client)), 2);

  await assert.rejects(session.act({ namespace: s.namespace, session: s.session.name, version: s.version }, { kind: "fork", at: s.session.commits[0]?.oid ?? "" }), { message: `the fork failed: ${NO_TOKEN}` });

  const shown = await session.state();

  assert.deepEqual(shown.repositories.map((r) => r.name).sort(), await listed(session));
  assert.deepEqual(shown.forks, []);
  assert.deepEqual(shown.repositories.map((r) => [r.name, r.role, r.error, r.cloneUrl === null]), [
    ["workspace", "session", null, false],
    ["try1-tests", "fork not kept", NO_TOKEN, true],
    ["try1-cli", "fork not kept", null, false],
    ["try1-speed", "fork not kept", null, false],
  ]);
});

it("forks whose move back to an older commit fails stay listed, each with its error and its clone URL", async () => {
  const { session, s } = await started(refMovesFail(actorsOf(client)), 3);

  await assert.rejects(session.act({ namespace: s.namespace, session: s.session.name, version: s.version }, { kind: "fork", at: s.session.commits[1]?.oid ?? "" }), { message: `the fork failed: ${[NO_MOVE, NO_MOVE, NO_MOVE].join("; ")}` });

  const shown = await session.state();

  assert.deepEqual(shown.repositories.map((r) => r.name).sort(), await listed(session));
  assert.deepEqual(shown.forks, []);
  assert.deepEqual(shown.repositories.map((r) => [r.name, r.role, r.error, r.cloneUrl === null]), [
    ["workspace", "session", null, false],
    ["try1-tests", "fork not kept", NO_MOVE, false],
    ["try1-cli", "fork not kept", NO_MOVE, false],
    ["try1-speed", "fork not kept", NO_MOVE, false],
  ]);
});
