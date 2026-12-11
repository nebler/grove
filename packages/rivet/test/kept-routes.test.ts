import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { it } from "node:test";
import type { RepoRoute } from "../src/front-door.js";
import { RivetError } from "rivetkit";
import { type NamespaceLink, keptRoutes, linkState } from "../src/kept-routes.js";

const IDLE_MS = 60_000;
const ANSWER_MS = 60_000;

interface FakeLink extends NamespaceLink {
  now: "open" | "opening" | "closed";
  disposed: number;
}

function fakeNamespace(access: () => RepoRoute["access"]) {
  const calls: string[] = [];
  const links: FakeLink[] = [];

  const ask = async (ns: string, repo: string, token: string | null): Promise<RepoRoute> => {
    calls.push(`call ${ns}/${repo} ${token}`);

    return { id: "id-1", access: access() };
  };

  const open = (ns: string): FakeLink => {
    const link: FakeLink = {
      now: "opening",
      disposed: 0,
      state: () => link.now,
      gitRoute: async (repo, token) => {
        calls.push(`link ${ns}/${repo} ${token}`);

        return { id: "id-1", access: access() };
      },
      dispose: async () => {
        link.disposed += 1;
        link.now = "closed";
      },
    };

    links.push(link);

    return link;
  };

  return { calls, links, ask, open };
}

it("a request is answered by a call of its own until the namespace's connection is open, and over the connection from then on", async () => {
  const ns = fakeNamespace(() => "write");
  const routes = keptRoutes(ns.ask, ns.open, 4, IDLE_MS, ANSWER_MS);

  const first = await routes.route("team", "app", "t");
  const second = await routes.route("team", "app", "t");

  ns.links[0]!.now = "open";

  const third = await routes.route("team", "app", "t");

  await routes.close();

  assert.deepEqual(
    { first, second, third, calls: ns.calls, links: ns.links.length },
    {
      first: { id: "id-1", access: "write" },
      second: { id: "id-1", access: "write" },
      third: { id: "id-1", access: "write" },
      calls: ["call team/app t", "call team/app t", "link team/app t"],
      links: 1,
    },
  );
});

it("every request over a kept connection asks the namespace again, so a token revoked between two requests has no access on the second", async () => {
  let access: RepoRoute["access"] = "write";
  const ns = fakeNamespace(() => access);
  const routes = keptRoutes(ns.ask, ns.open, 4, IDLE_MS, ANSWER_MS);

  await routes.route("team", "app", "t");
  ns.links[0]!.now = "open";

  const before = await routes.route("team", "app", "t");

  access = null;

  const after = await routes.route("team", "app", "t");

  await routes.close();

  assert.deepEqual(
    { before, after, calls: ns.calls },
    { before: { id: "id-1", access: "write" }, after: { id: "id-1", access: null }, calls: ["call team/app t", "link team/app t", "link team/app t"] },
  );
});

it("a request whose connection is lost while it waits is asked again by a call of its own, the connection is disposed, and the namespace gets a new one", async () => {
  const ns = fakeNamespace(() => "read");
  const routes = keptRoutes(ns.ask, ns.open, 4, IDLE_MS, ANSWER_MS);

  await routes.route("team", "app", "t");

  const link = ns.links[0]!;

  link.now = "open";
  link.gitRoute = async () => {
    link.now = "opening";

    throw new Error("Connection lost");
  };

  const duringLoss = await routes.route("team", "app", "t");

  ns.links[1]!.now = "open";

  const overTheNewOne = await routes.route("team", "app", "t");

  await routes.close();

  assert.deepEqual(
    { duringLoss, overTheNewOne, calls: ns.calls, disposed: ns.links.map((l) => l.disposed) },
    {
      duringLoss: { id: "id-1", access: "read" },
      overTheNewOne: { id: "id-1", access: "read" },
      calls: ["call team/app t", "call team/app t", "link team/app t"],
      disposed: [1, 1],
    },
  );
});

it("a rejection over a connection still open that is not the namespace's own answer is asked again by a call of its own, and the connection is replaced", async () => {
  const ns = fakeNamespace(() => "read");
  const routes = keptRoutes(ns.ask, ns.open, 4, IDLE_MS, ANSWER_MS);

  await routes.route("team", "app", "t");

  const link = ns.links[0]!;

  link.now = "open";
  link.gitRoute = async () => {
    throw new RivetError("actor", "restarting", "the actor is restarting");
  };

  const answered = await routes.route("team", "app", "t");

  await routes.close();

  assert.deepEqual(
    { answered, calls: ns.calls, disposed: ns.links.map((l) => l.disposed) },
    { answered: { id: "id-1", access: "read" }, calls: ["call team/app t", "call team/app t"], disposed: [1, 1] },
  );
});

it("a connection that does not answer within the deadline is disposed and its request is asked again by a call of its own", async () => {
  const ns = fakeNamespace(() => "read");
  const routes = keptRoutes(ns.ask, ns.open, 4, IDLE_MS, 50);

  await routes.route("team", "app", "t");

  const link = ns.links[0]!;

  link.now = "open";
  link.gitRoute = () => new Promise(() => {});

  const answered = await routes.route("team", "app", "t");
  const disposedAfterTheDeadline = link.disposed;

  await routes.close();

  assert.deepEqual(
    { answered, calls: ns.calls, disposedAfterTheDeadline, links: ns.links.length },
    { answered: { id: "id-1", access: "read" }, calls: ["call team/app t", "call team/app t"], disposedAfterTheDeadline: 1, links: 2 },
  );
});

it("an error with one of the namespace's own codes over an open connection is the request's error and is not asked again", async () => {
  const ns = fakeNamespace(() => "read");
  const routes = keptRoutes(ns.ask, ns.open, 4, IDLE_MS, ANSWER_MS);

  await routes.route("team", "app", "t");

  const link = ns.links[0]!;

  link.now = "open";
  link.gitRoute = async () => {
    throw new RivetError("user", "CREATE_IN_PROGRESS", "the repository is being created");
  };

  await assert.rejects(routes.route("team", "new", "t"), { code: "CREATE_IN_PROGRESS" });
  await routes.close();

  assert.deepEqual({ calls: ns.calls, disposed: ns.links.map((l) => l.disposed) }, { calls: ["call team/app t"], disposed: [1] });
});

it("a connection RivetKit reports lost or never started counts as closed, so its namespace gets a new one, and only one being opened is waited for", () => {
  assert.deepEqual(
    [linkState("connected"), linkState("connecting"), linkState("disconnected"), linkState("idle")],
    ["open", "opening", "closed", "closed"],
  );
});

it("an error the namespace answers over an open connection is the request's error and is not asked again", async () => {
  const ns = fakeNamespace(() => "read");
  const routes = keptRoutes(ns.ask, ns.open, 4, IDLE_MS, ANSWER_MS);

  await routes.route("team", "app", "t");

  const link = ns.links[0]!;

  link.now = "open";
  link.gitRoute = async () => {
    throw new RivetError("user", "NOT_FOUND", "repo gone not found");
  };

  await assert.rejects(routes.route("team", "gone", "t"), { message: "repo gone not found" });
  await routes.close();

  assert.deepEqual(ns.calls, ["call team/app t"]);
});

it("a connection that closed for good is disposed, and a later request opens another", async () => {
  const ns = fakeNamespace(() => "read");
  const routes = keptRoutes(ns.ask, ns.open, 4, IDLE_MS, ANSWER_MS);

  await routes.route("team", "app", "t");
  ns.links[0]!.now = "closed";
  await routes.route("team", "app", "t");
  await routes.close();

  assert.deepEqual(
    { calls: ns.calls, disposed: ns.links.map((l) => l.disposed) },
    { calls: ["call team/app t", "call team/app t"], disposed: [1, 1] },
  );
});

it("a namespace whose call fails gets no connection", async () => {
  const ns = fakeNamespace(() => "read");

  const routes = keptRoutes(async () => {
    throw new Error("actor not found");
  }, ns.open, 4, IDLE_MS, ANSWER_MS);

  await assert.rejects(routes.route("nobody", "app", null), { message: "actor not found" });
  await routes.close();

  assert.equal(ns.links.length, 0);
});

it("no more connections are kept than the limit: a namespace beyond it is answered by calls of its own", async () => {
  const ns = fakeNamespace(() => "read");
  const routes = keptRoutes(ns.ask, ns.open, 2, IDLE_MS, ANSWER_MS);

  for (const name of ["a", "b", "c", "c"]) await routes.route(name, "app", null);

  await routes.close();

  assert.deepEqual(
    { calls: ns.calls, links: ns.links.length },
    { calls: ["call a/app null", "call b/app null", "call c/app null", "call c/app null"], links: 2 },
  );
});

it("a connection no request used for the idle time is disposed, so its namespace's actor can sleep, and a request within it keeps it", async () => {
  const ns = fakeNamespace(() => "read");
  const routes = keptRoutes(ns.ask, ns.open, 4, 200, ANSWER_MS);

  await routes.route("used", "app", null);
  await routes.route("unused", "app", null);
  await sleep(120);
  await routes.route("used", "app", null);
  await sleep(120);

  const disposed = ns.links.map((l) => l.disposed);

  await routes.close();

  assert.deepEqual(disposed, [0, 1]);
});

it("closing disposes every kept connection", async () => {
  const ns = fakeNamespace(() => "read");
  const routes = keptRoutes(ns.ask, ns.open, 4, IDLE_MS, ANSWER_MS);

  await routes.route("a", "app", null);
  await routes.route("b", "app", null);
  await routes.close();

  assert.deepEqual(ns.links.map((l) => l.disposed), [1, 1]);
});
