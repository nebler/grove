// Whether a commit, tree or tag is well formed, by the rules `git fsck --strict` and
// `git index-pack --strict` (as `receive.fsckObjects` runs it) apply: git's fsck.c errors, and
// the warnings --strict makes errors. What a .gitmodules or .gitattributes says is
// gitmodules.ts's, checked once the walk (connected.ts) knows which blobs have those names. An
// object git refuses is refused; in a few corners this is stricter than git: an uppercase oid, a
// date with a leading space, a file mode git only notes (it reads 100645 as 100644; here only
// 100664, which old git wrote, passes), and a .gitattributes that is a symlink (git notes it).
// https://github.com/git/git/blob/v2.50.0/fsck.c
import { isDotGit, isDotGitattributes, isDotGitmodules } from "./dotnames.js";
import type { SpecialFile } from "./gitmodules.js";
import { type ObjectType, type RawEntry, SUBMODULE_MODE, TREE_MODE, ZERO, isObjectType, rawEntries, sortKey } from "./objects.js";

const OID_LINE = /^[0-9a-f]{40}$/;

/** Why `data` isn't a well-formed object of `type`, or null if it is. Blobs are any bytes. */
export function fsckObject(type: ObjectType, data: Buffer): string | null {
  if (type === "blob") return null;

  if (type === "tree") return fsckTree(data);

  const s = data.toString("latin1");

  return headersEnd(s) ?? (type === "commit" ? fsckCommit(s) : fsckTag(s));
}

/** fsck.c's verify_headers: no NUL before the blank line, and the header ends in a newline. */
function headersEnd(s: string): string | null {
  const end = s.indexOf("\n\n");

  if ((end < 0 ? s : s.slice(0, end)).includes("\0")) return "NUL in the header";

  return end < 0 && !s.endsWith("\n") ? "unterminated header" : null;
}

/** Reads header lines in order: each `take` must find the next line starting with its key. */
class Lines {
  #p = 0;

  constructor(readonly s: string) {}

  /** The rest of the next line if it starts with `key` (and moves past it), else null. */
  take(key: string): string | null {
    if (!this.s.startsWith(key, this.#p)) return null;

    const nl = this.s.indexOf("\n", this.#p);
    const line = this.s.slice(this.#p + key.length, nl < 0 ? this.s.length : nl);

    this.#p = nl < 0 ? this.s.length : nl + 1;

    return line;
  }
}

function fsckCommit(s: string): string | null {
  const lines = new Lines(s);
  const tree = lines.take("tree ");

  if (tree === null) return "missing tree line first";

  if (!OID_LINE.test(tree)) return "bad tree line";

  for (let parent = lines.take("parent "); parent !== null; parent = lines.take("parent ")) {
    if (!OID_LINE.test(parent)) return "bad parent line";
  }

  const author = lines.take("author ");

  if (author === null) return "missing author line";

  if (lines.take("author ") !== null) return "multiple author lines";

  const committer = lines.take("committer ");

  if (committer === null) return "missing committer line";

  // nulInCommit is a warning, so an error under --strict.
  return ident(author) ?? ident(committer) ?? (s.includes("\0") ? "NUL in the commit" : null);
}

function fsckTag(s: string): string | null {
  const lines = new Lines(s);
  const object = lines.take("object ");

  if (object === null || !OID_LINE.test(object)) return "missing or bad object line";

  const type = lines.take("type ");

  if (type === null || !isObjectType(type)) return "missing or bad type line";

  if (lines.take("tag ") === null) return "missing tag line";

  // Early tags have no tagger: git only notes that.
  const tagger = lines.take("tagger ");

  return tagger === null ? null : ident(tagger);
}

/** fsck.c's fsck_ident: `Name <email> <seconds> <+hhmm>`. */
function ident(v: string): string | null {
  if (v.startsWith("<")) return "missing name before the email";

  const lt = v.search(/[<>]/);

  if (lt < 0 || v[lt] !== "<") return "bad name or missing email";

  if (v[lt - 1] !== " ") return "missing space before the email";

  const gt = v.slice(lt + 1).search(/[<>]/) + lt + 1;

  if (gt <= lt || v[gt] !== ">") return "bad email";

  const when = /^ (\d+) [+-]\d{4}$/.exec(v.slice(gt + 1));

  if (!when?.[1]) return "bad date or time zone";

  if (when[1].length > 1 && when[1].startsWith("0")) return "zero-padded date";

  // git's date_overflows: 2^63 - 1 has 19 digits, so a longer date is out of range uncounted.
  return when[1].length > 19 || BigInt(when[1]) >= 2n ** 63n - 1n ? "date out of range" : null;
}

// The modes git writes, and 100664, which early git wrote.
const MODES = new Set(["100644", "100755", "100664", "120000", TREE_MODE, SUBMODULE_MODE]);

const LINK_MODE = "120000";

// fsck.c's max_tree_entry_len: a longer name is git's largePathname.
const MAX_NAME = 4096;

/** The special file an entry's name makes it, if any. */
function specialOf(e: RawEntry): SpecialFile | null {
  if (isDotGitmodules(e.name)) return "gitmodules";

  return isDotGitattributes(e.name) ? "gitattributes" : null;
}

/** .gitmodules and .gitattributes: git reads them, so each must be a file, and not a symlink. */
function specialFile(e: RawEntry): string | null {
  const kind = specialOf(e);

  if (kind === null) return null;

  if (e.mode === LINK_MODE) return `.${kind} is a symbolic link`;

  return e.mode === TREE_MODE || e.mode === SUBMODULE_MODE ? `.${kind} is not a file` : null;
}

function entryProblem(e: RawEntry): string | null {
  const name = e.name.toString("latin1");

  if (!/^[0-7]+$/.test(e.mode)) return "malformed mode";

  if (e.mode.startsWith("0")) return "zero-padded mode";

  if (!MODES.has(e.mode)) return `bad mode ${e.mode}`;

  if (name === "" || name === "." || name === ".." || name.includes("/")) return `bad name "${name}"`;

  if (e.name.length > MAX_NAME) return `a name over ${MAX_NAME} bytes`;

  if (isDotGit(e.name)) return "an entry named .git";

  if (e.oid === ZERO) return "a null oid";

  return specialFile(e);
}

/** The blobs a well-formed tree names .gitmodules or .gitattributes (as files), whose content git checks too. */
export function* specialFiles(tree: Buffer): Generator<{ oid: string; kind: SpecialFile }> {
  for (const e of rawEntries(tree)) {
    const kind = specialOf(e);

    if (kind && e.mode !== LINK_MODE) yield { oid: e.oid, kind };
  }
}

/** fsck.c's fsck_tree: entries parse, have git's modes and plain names, are sorted, and no name repeats. */
function fsckTree(data: Buffer): string | null {
  try {
    return entriesProblem(rawEntries(data));
  } catch {
    return "truncated tree";
  }
}

function entriesProblem(entries: Iterable<RawEntry>): string | null {
  const names = new Set<string>();
  let previous: Buffer | null = null;

  for (const e of entries) {
    const problem = entryProblem(e);

    if (problem !== null) return problem;

    const key = sortKey(e);
    const name = e.name.toString("latin1");

    if (names.has(name)) return `duplicate entry "${name}"`;

    if (previous !== null && Buffer.compare(previous, key) >= 0) return "entries not sorted";

    names.add(name);
    previous = key;
  }

  return null;
}
