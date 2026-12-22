import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MIB = 2 ** 20;
const EXPRESS = { url: "https://github.com/expressjs/express.git", tip: "43fca52d28a422c8be48fd489cbd4f2d6152bab6" };
const HOT_PATHS = 5;
const FETCH_BEHIND = 10;

export const MAIN = "refs/heads/main";

export const GIT_ENV = { PATH: process.env.PATH ?? "", HOME: "/nonexistent", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

export async function git(...args: string[]): Promise<string> {
  return (await exec("git", args, { env: GIT_ENV, maxBuffer: 2 ** 30 })).stdout;
}

export interface Push {
  ref: string;
  from: string | null;
  to: string;
  pack: string;
}

export interface FileAt {
  commit: string;
  path: string;
}

export interface Workload {
  kind: string;
  source: string;
  behind: string;
  measured: number;
  during: number;
  pushes: Push[];
  paths: string[];
  old: FileAt[];
  packMiB: number;
}

interface Step {
  ref: string;
  to: string;
}

interface Counts {
  measured: number;
  during: number;
  later: number;
}

class Random {
  #seed = 1;

  below(n: number): number {
    this.#seed = (this.#seed * 48271) % 2147483647;

    return this.#seed % n;
  }

  bytes(length: number): Buffer {
    const out = Buffer.alloc(length);

    for (let i = 0; i + 4 <= length; i += 4) out.writeUInt32LE(this.below(2147483646), i);

    return out;
  }
}

const SYLLABLES = "re qu est ro ute han dle par se con fig val ue ob ject get set up date in dex by te load er path tree node ref com mit pack read write".split(" ");
const WORDS = 1000;

class Source {
  readonly #random: Random;
  readonly #words: string[];

  constructor(random: Random) {
    this.#random = random;
    this.#words = Array.from({ length: WORDS }, () => {
      const [first = "", ...rest] = Array.from({ length: 2 + random.below(3) }, () => SYLLABLES[random.below(SYLLABLES.length)] ?? "");

      return first + rest.map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join("");
    });
  }

  #word(): string {
    const often = this.#random.below(WORDS) / WORDS;

    return this.#words[Math.floor(WORDS * often ** 5)] ?? "";
  }

  line(): string {
    const w = () => this.#word();

    switch (this.#random.below(9)) {
      case 0: return `  const ${w()} = await ${w()}.${w()}(${w()});`;
      case 1: return `  if (${w()}.${w()} === ${this.#random.below(1000)}) return ${w()};`;
      case 2: return `    ${w()}: ${w()}.${w()},`;
      case 3: return `  for (const ${w()} of ${w()}) ${w()}.push(${w()});`;
      case 4: return `// ${w()} ${w()} ${w()} ${w()} ${w()} ${w()}`;
      case 5: return `export function ${w()}(${w()}: ${w()}, ${w()}: ${w()}) {`;
      case 6: return `    throw new Error("${w()} ${w()} ${w()}");`;
      case 7: return "  }";
      default: return "";
    }
  }

  lines(count: number): string[] {
    return Array.from({ length: count }, () => this.line());
  }
}

type File = [path: string, content: string | Buffer];

class History {
  readonly random = new Random();
  readonly source = new Source(this.random);
  readonly #child: ChildProcess;
  readonly #input: NodeJS.WritableStream;
  readonly #marks: string;
  readonly #texts = new Map<string, string[]>();
  readonly #refs: string[] = [];

  constructor(repository: string) {
    this.#marks = join(repository, "marks");
    this.#child = spawn("git", ["-C", repository, "fast-import", "--quiet", `--export-marks=${this.#marks}`], { stdio: ["pipe", "inherit", "inherit"], env: GIT_ENV });

    if (this.#child.stdin === null) throw new Error("git fast-import has no input");

    this.#input = this.#child.stdin;
  }

  async #write(content: string | Buffer) {
    if (!this.#input.write(content)) await once(this.#input, "drain");
  }

  async commit(files: File[], ref = MAIN, parent?: number): Promise<number> {
    const mark = this.#refs.push(ref);

    await this.#write(`commit ${ref}\nmark :${mark}\ncommitter bench <bench@example.com> ${1_700_000_000 + mark} +0000\ndata 1\nc\n`);

    if (parent !== undefined) await this.#write(`from :${parent}\n`);

    for (const [path, content] of files) {
      const bytes = Buffer.from(content);

      await this.#write(`M 100644 inline ${path}\ndata ${bytes.length}\n`);
      await this.#write(bytes);
      await this.#write("\n");
    }

    return mark;
  }

  added(path: string, lines: number): File {
    const text = this.source.lines(lines);

    this.#texts.set(path, text);

    return [path, `${text.join("\n")}\n`];
  }

  edited(path: string): File {
    const text = this.#texts.get(path);

    if (text === undefined) throw new Error(`${path} was never added`);

    for (let i = 0; i < 3; i++) text[this.random.below(text.length)] = this.source.line();

    if (this.random.below(3) === 0) text.splice(this.random.below(text.length), 0, this.source.line());

    return [path, `${text.join("\n")}\n`];
  }

  async steps(): Promise<Step[]> {
    this.#input.end("done\n");

    const [code] = await once(this.#child, "exit");

    if (code !== 0) throw new Error(`git fast-import exited with ${String(code)}`);

    const made = new Map(readFileSync(this.#marks, "utf8").trim().split("\n").map((l) => {
      const [mark = "", oid = ""] = l.split(" ");

      return [Number(mark.slice(1)), oid];
    }));

    return this.#refs.map((ref, i) => ({ ref, to: made.get(i + 1) ?? "" }));
  }
}

interface Kind extends Counts {
  write(history: History, pushes: number): Promise<void>;
}

const module = (i: number) => `src/d${i % 20}/e${i % 7}/f${i}.ts`;

const modules = (history: History, count: number, lines: number) => Array.from({ length: count }, (_, i) => history.added(module(i), lines));

const KINDS = new Map<string, Kind>([
  ["agent", { measured: 300, during: 20, later: 20, async write(history, pushes) {
    await history.commit(modules(history, 300, 120));

    for (let i = 1; i < pushes; i++) {
      const changed = Array.from({ length: 1 + history.random.below(3) }, () => module(history.random.below(history.random.below(3) ? 12 : 300)));

      await history.commit([...new Set(changed)].map((path) => history.edited(path)));
    }
  } }],
  ["bigtext", { measured: 80, during: 10, later: 20, async write(history, pushes) {
    await history.commit([history.added("data.txt", 80_000), ["README.md", "one large text\n"]]);

    for (let i = 1; i < pushes; i++) await history.commit([history.edited("data.txt")]);
  } }],
  ["manyfiles", { measured: 120, during: 20, later: 20, async write(history, pushes) {
    const path = (i: number) => `p${i % 60}/d${i % 11}/f${i}.ts`;

    await history.commit(Array.from({ length: 30_000 }, (_, i) => history.added(path(i), 12)));

    for (let i = 1; i < pushes; i++) await history.commit([history.edited(path(1 + 660 * history.random.below(40)))]);
  } }],
  ["binaries", { measured: 40, during: 4, later: 4, async write(history, pushes) {
    for (let i = 0; i < pushes; i++) await history.commit([[`assets/a${i % 10}.bin`, history.random.bytes(2 * MIB)]]);
  } }],
  ["branches", { measured: 300, during: 20, later: 20, async write(history, pushes) {
    let main = await history.commit(modules(history, 200, 100));

    for (let i = 1; i < pushes; i++) {
      if (i % 10 === 0) main = await history.commit([history.edited(module(0))], MAIN, main);
      else await history.commit([history.edited(module(history.random.below(200)))], `refs/heads/agent-${i}`, main);
    }
  } }],
]);

const REPOSITORY: Counts = { measured: 200, during: 20, later: 20 };

export const DEFAULT_KINDS = [...KINDS.keys(), "express"];

export const isKind = (name: string) => DEFAULT_KINDS.includes(name) || existsSync(join(name, "HEAD")) || existsSync(join(name, ".git"));

async function sampled(repository: string, tip: string, pushes: number): Promise<Step[]> {
  const chain = (await git("-C", repository, "rev-list", "--first-parent", "--reverse", tip)).trim().split("\n");
  const count = Math.min(pushes, chain.length);

  return Array.from({ length: count }, (_, i) => ({ ref: MAIN, to: chain[Math.ceil(((i + 1) * chain.length) / count) - 1] ?? "" }));
}

async function expressIn(dir: string): Promise<string> {
  const to = join(dir, "express.git");

  if (!existsSync(to)) {
    await git("clone", "-q", "--bare", "--single-branch", EXPRESS.url, `${to}.part`);
    renameSync(`${to}.part`, to);
  }

  return to;
}

async function piped(args: string[], input: string | Buffer): Promise<Buffer> {
  const child = spawn("git", args, { stdio: ["pipe", "pipe", "inherit"], env: GIT_ENV });
  const exited = once(child, "exit");
  const parts: Buffer[] = [];

  child.stdin.end(input);

  for await (const part of child.stdout) parts.push(Buffer.from(part));

  const [code] = await exited;

  if (code !== 0) throw new Error(`git ${args.join(" ")} exited with ${String(code)}`);

  return Buffer.concat(parts);
}

export function tipsAfter(pushes: readonly Pick<Push, "ref" | "to">[], count: number): Map<string, string> {
  return new Map(pushes.slice(0, count).map((p) => [p.ref, p.to]));
}

async function writePacks(repository: string, dir: string, steps: Step[]): Promise<{ pushes: Push[]; bytes: number }> {
  const tips = new Map<string, string>();
  const pushes: Push[] = [];
  let bytes = 0;

  mkdirSync(dir);

  for (const [i, { ref, to }] of steps.entries()) {
    const from = tips.get(ref) ?? null;
    const has = [...new Set([from, tips.get(MAIN) ?? null])].flatMap((oid) => (oid === null ? [] : [`^${oid}\n`]));
    const body = await piped(["-C", repository, "-c", "pack.threads=1", "pack-objects", "--revs", "--thin", "--stdout", "-q", "--delta-base-offset"], `${to}\n${has.join("")}`);
    const pack = join(dir, `${i}.pack`);

    writeFileSync(pack, body);
    tips.set(ref, to);
    bytes += body.length;
    pushes.push({ ref, from, to, pack });
  }

  return { pushes, bytes };
}

async function writeBehind(repository: string, to: string, tips: Map<string, string>) {
  await git("init", "-q", "--bare", "-b", "main", to);

  const pack = await piped(["-C", repository, "pack-objects", "--revs", "--stdout", "-q"], [...tips.values(), ""].join("\n"));

  await piped(["-C", to, "index-pack", "--stdin"], pack);
  await piped(["-C", to, "update-ref", "--stdin"], [...tips].map(([ref, oid]) => `create ${ref} ${oid}\n`).join(""));
}

async function hotPaths(repository: string, tip: string): Promise<string[]> {
  const changed = (await git("-C", repository, "log", "--format=", "--name-only", "-z", tip)).split(/[\0\n]/).filter(Boolean);
  const present = new Set((await git("-C", repository, "ls-tree", "-r", "-z", "--name-only", tip)).split("\0").filter(Boolean));
  const times = new Map<string, number>();

  for (const path of changed) if (present.has(path)) times.set(path, (times.get(path) ?? 0) + 1);

  return [...times].filter(([, n]) => n > 1).sort(([a, n], [b, m]) => m - n || (a < b ? -1 : 1)).map(([path]) => path);
}

async function oldFiles(repository: string, commits: string[], paths: string[]): Promise<FileAt[]> {
  const out: FileAt[] = [];

  for (let i = 1; i <= HOT_PATHS; i++) {
    const commit = commits[Math.floor((i * commits.length) / (HOT_PATHS + 1))] ?? "";
    const present = new Set((await git("-C", repository, "ls-tree", "-r", "-z", "--name-only", commit)).split("\0"));
    const path = paths.find((p) => present.has(p));

    if (path !== undefined) out.push({ commit, path });
  }

  return out;
}

async function build(name: string, sources: string, dir: string, size: number): Promise<Workload> {
  const synthetic = KINDS.get(name);
  const counts = synthetic ?? REPOSITORY;
  const wanted = Math.ceil(counts.measured * size) + counts.during + counts.later;
  let source = name;
  let steps: Step[];

  if (synthetic) {
    source = join(dir, "source.git");
    await git("init", "-q", "--bare", "-b", "main", source);

    const history = new History(source);

    await synthetic.write(history, wanted);
    steps = await history.steps();
  } else {
    if (name === "express") source = await expressIn(sources);

    steps = await sampled(source, name === "express" ? EXPRESS.tip : "HEAD", wanted);
  }

  const measured = steps.length - counts.during - counts.later;
  const { pushes, bytes } = await writePacks(source, join(dir, "packs"), steps);
  const behind = join(dir, "behind.git");

  await writeBehind(source, behind, tipsAfter(pushes, Math.max(1, measured - FETCH_BEHIND)));

  const mains = pushes.slice(0, measured).flatMap((p) => (p.ref === MAIN ? [p.to] : []));
  const commit = mains.at(-1) ?? "";
  const paths = await hotPaths(source, commit);

  return {
    kind: basename(name, ".git"), source, behind, measured, during: counts.during, pushes, packMiB: bytes / MIB,
    paths: paths.slice(0, HOT_PATHS), old: await oldFiles(source, mains, paths),
  };
}

export async function workloadOf(name: string, dir: string, size: number): Promise<Workload> {
  const made = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).update(`${name} ${size} ${await git("version")}`).digest("hex").slice(0, 12);
  const at = join(dir, "workloads", `${basename(name, ".git")}-${made}`);
  const saved = join(at, "workload.json");

  if (existsSync(saved)) {
    // SAFETY: this function wrote the file, and its name holds a hash of this module.
    return JSON.parse(readFileSync(saved, "utf8")) as Workload;
  }

  rmSync(at, { recursive: true, force: true });
  mkdirSync(at, { recursive: true });

  const workload = await build(name, dir, at, size);

  writeFileSync(saved, JSON.stringify(workload));

  return workload;
}
