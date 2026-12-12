import { setTimeout as sleep } from "node:timers/promises";
import { type WorkspaceRegistry, type WorkspaceClient, forkWorkspace, workspaceClient, workspaceRemote } from "grove-rivet";
import { type Change, type CommitInfo, ConflictError, InputError, LimitError, NotFoundError, ReadOnlyError } from "grove-store";
import type { createClient } from "rivetkit/client";
import { FORK_PLANS, GOALS, PLANS, type PlanName } from "./agent.js";

const GIT_URL = process.env.GROVE_PUBLIC_URL ?? "http://127.0.0.1:8787";
const MAIN = "refs/heads/main";
const ALL = { limit: 1000 };

type Client = ReturnType<typeof createClient<WorkspaceRegistry>>;

export interface Actors {
  workspace(key: string): WorkspaceClient;
  fork(from: string, to: string): Promise<void>;
}

export function actorsOf(client: Client): Actors {
  return { workspace: (key) => workspaceClient(client.workspace.getOrCreate([key])), fork: (from, to) => forkWorkspace(client.workspace, from, to) };
}

export class DemoError extends Error {}

const storeRefusal = (e: unknown): e is Error => [ConflictError, InputError, LimitError, NotFoundError, ReadOnlyError].some((refusal) => e instanceof refusal);

class Refused extends DemoError {}

export type Action = { kind: "fork"; at: string } | { kind: "continue"; oid: string } | { kind: "keep"; name: string };

export interface Sent {
  run: string;
  session: string;
  version: number;
}

export interface Done {
  message: string;
}

interface Fork {
  from: string;
  at: string;
  ms: number;
}

type Role = "session" | "fork" | "earlier session" | "fork not kept";

interface Line {
  name: string;
  role: Role;
  key: string;
  workspace: WorkspaceClient;
  cloneUrl: string | null;
  plan: PlanName;
  next: number;
  tip: string | null;
  fork: Fork | null;
  stop: AbortController;
  run: Promise<void> | null;
  error: string | null;
}

const text = (bytes: Buffer | null | undefined) => bytes?.toString("utf8") ?? "";

const commitTime = (c: CommitInfo) => Number(/ (\d+) [+-]\d{4}$/.exec(c.committer)?.[1] ?? 0);

export class Session {
  readonly run: string;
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
    this.run = `ws-${Date.now().toString(36)}`;
  }

  async start(): Promise<void> {
    const line = this.#line("workspace", "build", null, "session");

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

    if (sent.run !== this.run) throw new DemoError(`refused: this was sent to ${sent.run}, a session of another run of the demo server; this run's is ${this.run}`);

    if (sent.version !== this.#version) throw new DemoError(`refused: the session has changed since this was sent (it was sent at version ${sent.version}, the session is at ${this.#version}); look again and retry`);

    if (sent.session !== session.name) throw new DemoError(`refused: ${sent.session} is not the session's workspace; ${session.name} is`);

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

    if (!(await line.workspace.log("main", ALL)).some((c) => c.oid === oid) || made === undefined) throw new Refused(`${oid} is not on the session's line`);

    const tip = line.tip;

    if (tip === null) throw new Refused("the session has no commit yet");

    if (oid === tip) throw new Refused(`${oid.slice(0, 7)} is already the session's newest commit`);

    await this.#halt(line);

    const saved = `before-rewind-${++this.#rewinds}`;

    try {
      await line.workspace.rewind(MAIN, { expect: tip, to: oid, keepAs: saved });
    } catch (e) {
      this.#work(line, line.next);
      throw storeRefusal(e) ? new DemoError(e.message) : e;
    }

    line.tip = oid;
    line.plan = made.plan;
    this.#work(line, made.step + 1);

    return { message: `${line.name} goes on from ${oid.slice(0, 7)}; its newer line is kept as branch ${saved}` };
  }

  async #fork(at: string): Promise<Done> {
    const from = this.#unforked();

    if (!(await from.workspace.log("main", ALL)).some((c) => c.oid === at)) throw new Refused(`${at} is not on the session's line`);

    await this.#halt(from);

    const tip = from.tip;
    const round = ++this.#rounds;

    const created: Line[] = [];

    const forks = await Promise.allSettled(FORK_PLANS.map(async (plan) => {
      const line = this.#line(`try${round}-${plan}`, plan, at, "fork");
      const started = performance.now();

      await this.#actors.fork(from.key, line.key);

      const ms = Math.round(performance.now() - started);

      created.push(line);
      line.fork = { from: from.name, at, ms };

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

    const limits = forks.flatMap((f) => (f.status === "rejected" && f.reason instanceof LimitError ? [f.reason.message] : []));

    if (limits.length === forks.length) {
      this.#work(from, from.next);

      throw new Refused(`refused: ${from.name} can't be forked: ${limits[0]}`);
    }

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
    if (from === null) throw new DemoError(`${line.name}: the session had no commit to fork from`);

    await line.workspace.moveBranch(MAIN, { expect: from, to });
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
    const [sessionLog, forkLogs, branches] = await Promise.all([session.workspace.log("main", ALL), Promise.all(forks.map((l) => l.workspace.log("main", ALL))), session.workspace.branches()]);

    return {
      run: this.run,
      version: this.#version,
      session: { ...sessionBeforeItsLog, commits: commits(sessionLog) },
      forks: forksBeforeTheirLogs.map((f, i) => ({ ...f, commits: commits(forkLogs[i] ?? []) })),
      branches: branches.map((b) => ({ name: b.name, oid: b.oid })),
      workspaces: this.lines.map((l) => ({ name: l.name, cloneUrl: l.cloneUrl, role: l.role, error: l.error })),
    };
  }

  async commit(name: string, oid: string) {
    const workspace = this.lines.find((l) => l.name === name)?.workspace;

    if (workspace === undefined) throw new DemoError(`no workspace ${name} in this session`);

    const c = await workspace.readCommit(oid);

    if (c === null) throw new DemoError(`no commit ${oid} in ${name}`);

    const parent = c.parents[0] ?? null;
    const paths = await workspace.filePaths(oid);
    const read = await workspace.readMany(oid, paths);
    const files = paths.map((path, i) => ({ path, text: text(read[i]) }));
    const changes: Change[] = parent === null ? paths.map((path) => ({ path, status: "added" })) : await workspace.diff(parent, oid);
    const earlier = changes.flatMap((ch) => (ch.status === "added" ? [] : [ch.path]));
    const before = parent === null ? [] : await workspace.readMany(parent, earlier);

    return {
      oid,
      parent,
      message: c.message.trim(),
      files,
      changes: changes.map((ch) => ({ ...ch, before: text(before[earlier.indexOf(ch.path)]), after: files.find((f) => f.path === ch.path)?.text ?? "" })),
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#queue;
    await Promise.all(this.lines.map((l) => this.#halt(l)));
  }

  #session(): Line {
    if (this.current === null) throw new DemoError("the session has not started");

    return this.current;
  }

  #unforked(): Line {
    if (this.forks.length > 0) throw new Refused("the workspace is forked: keep one fork first");

    return this.#session();
  }

  #line(name: string, plan: PlanName, tip: string | null, role: Role): Line {
    const key = `${this.run}-${name}`;

    return { name, role, key, workspace: this.#actors.workspace(key), cloneUrl: null, plan, next: 0, tip, fork: null, stop: new AbortController(), run: null, error: null };
  }

  async #issueCloneUrl(line: Line): Promise<void> {
    const url = new URL(workspaceRemote(GIT_URL, line.key));

    url.username = "x";
    url.password = await line.workspace.readToken();
    line.cloneUrl = url.href;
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

      const { commit } = await line.workspace.commit({ expect: line.tip, message: step.message, changes: step.changes, bytes: {}, author: { name: line.plan, email: `${line.plan}@agents.local` } });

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
