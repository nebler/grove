import { setTimeout as sleep } from "node:timers/promises";
import type { Registry } from "grove-rivet";
import type { Change, CommitInfo } from "grove-store";
import { RivetError } from "rivetkit";
import type { createClient } from "rivetkit/client";
import { FORK_PLANS, GOALS, PLANS, type PlanName } from "./agent.js";

const GIT_URL = process.env.GROVE_PUBLIC_URL ?? "http://127.0.0.1:8787";
const MAIN = "refs/heads/main";
const DIRECTORY = "40000";
const ALL = { limit: 1000 };

type Client = ReturnType<typeof createClient<Registry>>;

type Repo = ReturnType<Client["repo"]["get"]>;

export type NamespaceActor = Pick<ReturnType<Client["namespace"]["getOrCreate"]>, "create" | "fork" | "createToken">;

export interface Actors {
  namespace(name: string): NamespaceActor;
  repo(namespace: string, id: string): Repo;
}

export function actorsOf(client: Client): Actors {
  return { namespace: (name) => client.namespace.getOrCreate([name]), repo: (namespace, id) => client.repo.get([namespace, id]) };
}

export class DemoError extends Error {}

class Refused extends DemoError {}

export type Action = { kind: "fork"; at: string } | { kind: "continue"; oid: string } | { kind: "keep"; name: string };

export interface Sent {
  namespace: string;
  session: string;
  version: number;
}

export interface Done {
  message: string;
}

interface Fork {
  from: string;
  at: string;
  forkMs: number;
  callMs: number;
  mode: "fork" | "clone";
}

type Role = "session" | "fork" | "earlier session" | "fork not kept";

interface Line {
  name: string;
  role: Role;
  repo: Repo;
  cloneUrl: string | null;
  plan: PlanName;
  next: number;
  tip: string | null;
  fork: Fork | null;
  stop: AbortController;
  run: Promise<void> | null;
  error: string | null;
}

const text = (base64: string | null) => (base64 === null ? "" : Buffer.from(base64, "base64").toString("utf8"));

const commitTime = (c: CommitInfo) => Number(/ (\d+) [+-]\d{4}$/.exec(c.committer)?.[1] ?? 0);

export class Session {
  readonly namespace: string;
  readonly lines: Line[] = [];
  current: Line | null = null;
  forks: Line[] = [];
  readonly #actors: Actors;
  readonly #stepMs: number;
  readonly #made = new Map<string, { plan: PlanName; step: number }>();
  #rewinds = 0;
  #rounds = 0;
  #version = 0;
  #queue: Promise<void> = Promise.resolve();
  #last: { key: string; outcome: Promise<Done> } | null = null;
  #closed = false;

  constructor(actors: Actors, stepMs: number) {
    this.#actors = actors;
    this.#stepMs = stepMs;
    this.namespace = `ws-${Date.now().toString(36)}`;
  }

  async start(): Promise<void> {
    const created = await this.#ns().create("workspace");
    const line = this.#line(created.name, created.id, "build", null, "session");

    this.lines.push(line);
    await this.#issueCloneUrl(line);
    this.current = line;
    this.#work(line, 0);
  }

  act(sent: Sent, action: Action): Promise<Done> {
    const key = JSON.stringify([sent, action]);

    if (this.#last?.key === key) return this.#last.outcome;

    const outcome = this.#serial(() => this.#run(sent, action));

    this.#last = { key, outcome };

    return outcome;
  }

  state() {
    return this.#serial(() => this.#snapshot());
  }

  #serial<T>(step: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new DemoError("the session is closed"));

    const done = this.#queue.then(step);

    this.#queue = done.then(() => undefined, () => undefined);

    return done;
  }

  async #run(sent: Sent, action: Action): Promise<Done> {
    const session = this.#session();

    if (sent.namespace !== this.namespace) throw new DemoError(`refused: this was sent to ${sent.namespace}, a session of another run of the demo server; this run's is ${this.namespace}`);

    if (sent.version !== this.#version) throw new DemoError(`refused: the session has changed since this was sent (it was sent at version ${sent.version}, the session is at ${this.#version}); look again and retry`);

    if (sent.session !== session.name) throw new DemoError(`refused: ${sent.session} is not the session's repository; ${session.name} is`);

    try {
      const done = await this.#perform(action);

      this.#version += 1;

      return done;
    } catch (e) {
      if (!(e instanceof Refused)) this.#version += 1;

      throw e;
    }
  }

  #perform(action: Action): Promise<Done> {
    switch (action.kind) {
      case "fork": return this.#fork(action.at);
      case "continue": return this.#continueFrom(action.oid);
      case "keep": return this.#keep(action.name);
    }
  }

  async #continueFrom(oid: string): Promise<Done> {
    const line = this.#unforked();
    const made = this.#made.get(oid);

    if (!(await line.repo.log("main", ALL)).some((c) => c.oid === oid) || made === undefined) throw new Refused(`${oid} is not on the session's line`);

    const tip = line.tip;

    if (tip === null) throw new Refused("the session has no commit yet");

    if (oid === tip) throw new Refused(`${oid.slice(0, 7)} is already the session's newest commit`);

    await this.#halt(line);

    const saved = `before-rewind-${++this.#rewinds}`;

    try {
      await line.repo.rewind(MAIN, { expect: tip, to: oid, keepAs: saved });
    } catch (e) {
      this.#work(line, line.next);
      throw RivetError.isRivetError(e) && e.group === "user" ? new DemoError(e.message) : e;
    }

    line.tip = oid;
    line.plan = made.plan;
    this.#work(line, made.step + 1);

    return { message: `${line.name} goes on from ${oid.slice(0, 7)}; its newer line is kept as branch ${saved}` };
  }

  async #fork(at: string): Promise<Done> {
    const from = this.#unforked();

    if (!(await from.repo.log("main", ALL)).some((c) => c.oid === at)) throw new Refused(`${at} is not on the session's line`);

    await this.#halt(from);

    const tip = from.tip;
    const round = ++this.#rounds;

    const created: Line[] = [];

    const forks = await Promise.allSettled(FORK_PLANS.map(async (plan) => {
      const started = performance.now();
      const forked = await this.#ns().fork(from.name, `try${round}-${plan}`, { defaultBranchOnly: false });
      const callMs = Math.round(performance.now() - started);
      const line = this.#line(forked.name, forked.id, plan, at, "fork");

      created.push(line);
      line.fork = { from: from.name, at, forkMs: forked.forkMs, callMs, mode: forked.mode };

      try {
        await this.#issueCloneUrl(line);

        if (at !== tip) await this.#moveMain(line, tip, at);
      } catch (e) {
        line.error = e instanceof Error ? e.message : String(e);
        throw e;
      }
    }));

    const made = FORK_PLANS.flatMap((plan) => created.filter((l) => l.plan === plan));
    const failed = forks.flatMap((f) => (f.status === "rejected" ? [f.reason instanceof Error ? f.reason.message : String(f.reason)] : []));

    this.lines.push(...made);

    if (failed.length > 0) {
      for (const f of made) f.role = "fork not kept";

      this.#work(from, from.next);

      throw new DemoError(`the fork failed: ${failed.join("; ")}`);
    }

    this.forks = made;

    for (const f of made) this.#work(f, 0);

    return { message: `forked ${from.name} at ${at.slice(0, 7)} into ${made.map((f) => f.name).join(", ")}` };
  }

  async #keep(name: string): Promise<Done> {
    const kept = this.forks.find((f) => f.name === name);

    if (kept === undefined) throw new Refused(`${name} is not one of the forks`);

    await Promise.all(this.forks.map((f) => (f === kept ? Promise.resolve() : this.#halt(f))));

    for (const f of this.forks) f.role = "fork not kept";

    this.#session().role = "earlier session";
    kept.role = "session";
    this.current = kept;
    this.forks = [];

    return { message: `${name} is now the session` };
  }

  async #moveMain(line: Line, from: string | null, to: string): Promise<void> {
    const { results } = await line.repo.updateRefs([{ name: MAIN, expect: from, to }]);

    for (const r of results) if (!r.ok) throw new DemoError(`${line.name}: ${r.name}: ${r.reason}`);
  }

  async #snapshot() {
    const session = this.#session();
    const forks = this.forks;

    const agent = (line: Line) => ({
      name: line.name,
      cloneUrl: line.cloneUrl,
      goal: GOALS[line.plan],
      step: Math.min(line.next, PLANS[line.plan].length),
      steps: PLANS[line.plan].length,
      working: line.run !== null,
      error: line.error,
      fork: line.fork,
    });

    const commits = (log: CommitInfo[]) => log.map((c) => ({ oid: c.oid, message: c.message.trim(), time: commitTime(c), author: c.author.replace(/ <.*/, "") }));
    const sessionBeforeItsLog = agent(session);
    const forksBeforeTheirLogs = forks.map(agent);
    const [sessionLog, forkLogs, info] = await Promise.all([session.repo.log("main", ALL), Promise.all(forks.map((l) => l.repo.log("main", ALL))), session.repo.info()]);

    return {
      namespace: this.namespace,
      version: this.#version,
      session: { ...sessionBeforeItsLog, commits: commits(sessionLog) },
      forks: forksBeforeTheirLogs.map((f, i) => ({ ...f, commits: commits(forkLogs[i] ?? []) })),
      branches: Object.entries(info.refs).map(([ref, oid]) => ({ name: ref.replace("refs/heads/", ""), oid })),
      repositories: this.lines.map((l) => ({ name: l.name, cloneUrl: l.cloneUrl, role: l.role, error: l.error })),
    };
  }

  async commit(name: string, oid: string) {
    const repo = this.lines.find((l) => l.name === name)?.repo;

    if (repo === undefined) throw new DemoError(`no repository ${name} in this session`);

    const c = await repo.readCommit(oid);

    if (c === null) throw new DemoError(`no commit ${oid} in ${name}`);

    const parent = c.parents[0] ?? null;
    const paths = await this.#paths(repo, oid, "");
    const files = await Promise.all(paths.map(async (path) => ({ path, text: text(await repo.read(oid, path)) })));
    const changes: Change[] = parent === null ? paths.map((path) => ({ path, status: "added" })) : await repo.diff(parent, oid);
    const before = async (ch: Change) => (parent === null || ch.status === "added" ? "" : text(await repo.read(parent, ch.path)));

    return {
      oid,
      parent,
      message: c.message.trim(),
      files,
      changes: await Promise.all(changes.map(async (ch) => ({ ...ch, before: await before(ch), after: files.find((f) => f.path === ch.path)?.text ?? "" }))),
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#queue;
    await Promise.all(this.lines.map((l) => this.#halt(l)));
  }

  #ns() {
    return this.#actors.namespace(this.namespace);
  }

  #session(): Line {
    if (this.current === null) throw new DemoError("the session has not started");

    return this.current;
  }

  #unforked(): Line {
    if (this.forks.length > 0) throw new Refused("the workspace is forked: keep one fork first");

    return this.#session();
  }

  #line(name: string, id: string, plan: PlanName, tip: string | null, role: Role): Line {
    return { name, role, repo: this.#actors.repo(this.namespace, id), cloneUrl: null, plan, next: 0, tip, fork: null, stop: new AbortController(), run: null, error: null };
  }

  async #issueCloneUrl(line: Line): Promise<void> {
    const token = await this.#ns().createToken(line.name, "read");
    const url = new URL(`${GIT_URL}/${this.namespace}/${line.name}.git`);

    url.username = "x";
    url.password = token.plaintext;
    line.cloneUrl = url.href;
  }

  async #paths(repo: Repo, ref: string, dir: string): Promise<string[]> {
    const entries = await repo.list(ref, dir);

    const nested = await Promise.all(entries.map((e) => {
      const path = dir === "" ? e.name : `${dir}/${e.name}`;

      return e.mode === DIRECTORY ? this.#paths(repo, ref, path) : [path];
    }));

    return nested.flat();
  }

  #work(line: Line, from: number): void {
    line.next = from;
    line.stop = new AbortController();
    line.error = null;
    line.run = this.#steps(line, line.stop.signal)
      .catch((e: Error) => {
        if (!line.stop.signal.aborted) line.error = e.message;
      })
      .finally(() => {
        line.run = null;
      });
  }

  async #steps(line: Line, stop: AbortSignal): Promise<void> {
    for (let step = PLANS[line.plan][line.next]; step !== undefined; step = PLANS[line.plan][line.next]) {
      await sleep(this.#stepMs, undefined, { signal: stop });

      const { commit } = await line.repo.commit({ expect: line.tip, message: step.message, changes: step.changes, author: { name: line.plan, email: `${line.plan}@agents.local` } });

      this.#made.set(commit, { plan: line.plan, step: line.next });
      line.tip = commit;
      line.next += 1;
    }
  }

  async #halt(line: Line): Promise<void> {
    line.stop.abort();
    await line.run;
  }
}
