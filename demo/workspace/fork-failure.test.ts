import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Registry } from "grove-rivet";
import { type Grove, startGrove } from "grove-rivet/start";
import { createClient } from "rivetkit/client";
import { type Actors, Session, actorsOf } from "./session.js";

const FAILING = "try1-tests";

let grove: Grove;
let client: ReturnType<typeof createClient<Registry>>;
let session: Session;

function tokenFailsFor(repo: string, actors: Actors): Actors {
  return {
    repo: actors.repo,
    namespace: (name) => {
      const ns = actors.namespace(name);

      return {
        create: (...args) => ns.create(...args),
        fork: (...args) => ns.fork(...args),
        createToken: (...args) => (args[0] === repo ? Promise.reject(new Error(`injected: no token for ${repo}`)) : ns.createToken(...args)),
      };
    },
  };
}

before(async () => {
  grove = await startGrove(undefined, 0, "127.0.0.1");
  client = createClient<Registry>(grove.engine);
  session = new Session(tokenFailsFor(FAILING, actorsOf(client)), 50);
  await session.start();
});

after(async () => {
  for (const r of (await session.state()).repositories) await client.namespace.get([session.namespace]).delete(r.name);

  await session.close();
  await client.dispose();
  await grove.close();
});

it("a fork whose read token fails after its actor exists leaves that actor listed, never neither listed nor deleted", async () => {
  let s = await session.state();

  for (let i = 0; i < 100 && s.session.commits.length < 2; i++, s = await session.state()) await sleep(50);

  await assert.rejects(session.act({ namespace: s.namespace, session: s.session.name, version: s.version }, { kind: "fork", at: s.session.commits[0]?.oid ?? "" }), /injected: no token/);

  const listed = await client.namespace.get([session.namespace]).list({ limit: 100 });
  const shown = await session.state();

  assert.deepEqual(shown.repositories.map((r) => r.name).sort(), listed.repos.map((r) => r.name).sort());
  assert.deepEqual(shown.forks, []);
});
