import { type CommitInput, ConflictError, type FileChange, InputError, LimitError, type Person, type Repository, fullRef } from "grove-store";

const AT_ONCE = 64;
const TRIES = 5;
const MOST_PATHS = 1_000;
const MOST_PATH_BYTES = 4_096;
const DEEPEST = 256;
const SHARED_BYTES = 16 << 20;
const REPO_BYTES = 4 << 20;
const TREE_COST = 100;
const TREE = "40000";
const UNREADABLE = "\uFFFD";
const FILES = new Map<string, FileChange["mode"]>([["100644", "100644"], ["100664", "100644"], ["100755", "100755"]]);

export interface Replacement {
  oid: string;
  content: Uint8Array | string;
  message: string;
  author?: Person;
}

export interface Replaced {
  name: string;
  commit: string;
  paths: string[];
}

export interface Failed {
  name: string;
  reason: string;
}

export interface ReplaceResult {
  replaced: Replaced[];
  failed: Failed[];
}

export interface ReplaceOptions {
  onReplaced?: (replaced: Replaced) => void;
}

interface Place {
  path: string;
  mode: FileChange["mode"];
}

type Lead = { name: string; mode: FileChange["mode"] } | { name: string; into: string };

class LeadMap {
  readonly #of = new Map<string, Lead[]>();
  #left: number;

  constructor(bytes: number) {
    this.#left = bytes;
  }

  get(tree: string): Lead[] | undefined {
    return this.#of.get(tree);
  }

  add(tree: string, leads: Lead[]): boolean {
    const cost = leads.reduce((n, { name }) => n + name.length + TREE_COST, TREE_COST);

    if (cost > this.#left) {
      this.#left = 0;

      return false;
    }

    this.#left -= cost;
    this.#of.set(tree, leads);

    return true;
  }
}

class Places {
  readonly #oid: string;
  readonly #shared = new LeadMap(SHARED_BYTES);

  constructor(oid: string) {
    this.#oid = oid;
  }

  async in(repo: Repository, root: string): Promise<Place[]> {
    const own = new LeadMap(REPO_BYTES);
    const places: Place[] = [];

    await this.#leads(repo, own, root, 0);
    this.#collect(own, root, "", places);

    return places;
  }

  #known(own: LeadMap, tree: string): Lead[] | undefined {
    return this.#shared.get(tree) ?? own.get(tree);
  }

  async #leads(repo: Repository, own: LeadMap, tree: string, depth: number): Promise<Lead[]> {
    const known = this.#known(own, tree);

    if (known) return known;

    if (depth > DEEPEST) throw new LimitError(`its folders are more than ${DEEPEST} deep`);

    const entries = await repo.readTree(tree);

    if (!entries) throw new ConflictError("a folder", tree, null);

    const leads: Lead[] = [];

    for (const { name, mode, oid } of entries) {
      const file = FILES.get(mode);

      if (oid === this.#oid && file) leads.push({ name, mode: file });
      else if (mode === TREE && (await this.#leads(repo, own, oid, depth + 1)).length > 0) leads.push({ name, into: oid });
    }

    if (!this.#shared.add(tree, leads) && !own.add(tree, leads)) throw new LimitError("it has too many folders to search");

    return leads;
  }

  #collect(own: LeadMap, tree: string, prefix: string, places: Place[]): void {
    for (const lead of this.#known(own, tree) ?? []) {
      const path = prefix + lead.name;

      if (Buffer.byteLength(path) > MOST_PATH_BYTES) throw new LimitError(`a path to the file is over ${MOST_PATH_BYTES} bytes`);

      if ("into" in lead) this.#collect(own, lead.into, `${path}/`, places);
      else if (places.push({ path, mode: lead.mode }) > MOST_PATHS) throw new LimitError(`it holds the file at more than ${MOST_PATHS} paths`);
    }
  }
}

interface Found {
  repo: Repository;
  name: string;
  branch: string;
  tip: string;
  places: Place[];
}

async function findIn(repo: Repository, name: string, places: Places): Promise<Found | null> {
  const branch = fullRef((await repo.settings()).defaultBranch);
  const tip = await repo.resolve(branch);
  const commit = tip === null ? null : await repo.readCommit(tip);
  const found = commit ? await places.in(repo, commit.tree) : [];

  if (tip === null || found.length === 0) return null;

  if (found.some(({ path }) => path.includes(UNREADABLE))) throw new InputError("a path to the file is not UTF-8");

  return { repo, name, branch, tip, places: found };
}

async function whileItMoves<T>(step: (tried: number) => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried++) {
    try {
      return await step(tried);
    } catch (e) {
      if (!(e instanceof ConflictError) || tried === TRIES) throw e;
    }
  }
}

const foundIn = (repo: Repository, name: string, places: Places) => whileItMoves(() => findIn(repo, name, places));

const replacedIn = (first: Found, places: Places, { content, message, author }: Replacement): Promise<Replaced | null> => whileItMoves(async (tried) => {
  const found = tried === 1 ? first : await findIn(first.repo, first.name, places);

  if (!found) return null;

  const { repo, name, branch, tip } = found;
  const changes = Object.fromEntries(found.places.map(({ path, mode }) => [path, { mode, content }]));
  const input: CommitInput = { branch, expect: tip, message, changes };

  if (author) input.author = author;

  const { commit } = await repo.commit(input);

  return { name, commit, paths: found.places.map((p) => p.path) };
});

function tell(onReplaced: ReplaceOptions["onReplaced"], replaced: Replaced): void {
  try {
    onReplaced?.(replaced);
  } catch {
    return;
  }
}

export async function replaceEverywhere(names: string[], open: (name: string) => Promise<Repository>, replacement: Replacement, { onReplaced }: ReplaceOptions = {}): Promise<ReplaceResult> {
  const places = new Places(replacement.oid);
  const result: ReplaceResult = { replaced: [], failed: [] };

  const each = async <T, R>(items: T[], nameOf: (item: T) => string, step: (item: T) => Promise<R | null>): Promise<R[]> => {
    const done = await Promise.allSettled(items.map(step));

    return done.flatMap((answer, i) => {
      if (answer.status === "fulfilled") return answer.value === null ? [] : [answer.value];

      result.failed.push(...items.slice(i, i + 1).map((item) => ({ name: nameOf(item), reason: answer.reason instanceof Error ? answer.reason.message : String(answer.reason) })));

      return [];
    });
  };

  for (let start = 0; start < names.length; start += AT_ONCE) {
    const found = await each(names.slice(start, start + AT_ONCE), (name) => name, async (name) => foundIn(await open(name), name, places));

    result.replaced.push(...await each(found, (f) => f.name, async (f) => {
      const replaced = await replacedIn(f, places, replacement);

      if (replaced) tell(onReplaced, replaced);

      return replaced;
    }));
  }

  return result;
}
