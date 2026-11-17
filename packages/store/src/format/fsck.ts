// Whether a commit, tree or tag is well formed, by the rules `git fsck --strict` and
// `git index-pack --strict` apply (git's fsck.c: its errors, and the warnings --strict makes
// errors). An object git would refuse is refused; in a few corners this is stricter than git: an
// uppercase oid, a date with a leading space, and a file mode git only notes (it reads 100645 as
// 100644; here only 100664, which old git wrote, passes). Not checked: what a .gitmodules or
// .gitattributes blob says (only that it is a file and not a symlink).
// https://github.com/git/git/blob/v2.47.0/fsck.c
import { type ObjectType, type RawEntry, SUBMODULE_MODE, TREE_MODE, ZERO, isObjectType, parseRawTree, sortKey } from "./objects.js";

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

  return BigInt(when[1]) >= 2n ** 63n - 1n ? "date out of range" : null;
}

// The modes git writes, and 100664, which early git wrote.
const MODES = new Set(["100644", "100755", "100664", "120000", TREE_MODE, SUBMODULE_MODE]);

const LINK_MODE = "120000";

// HFS+ ignores these code points in names, so ".g‌it" is .git there.
const HFS_IGNORED = /[‌-‏‪-‮⁪-⁯﻿]/g;

/**
 * Whether `name` is `.<base>` on some filesystem: case-insensitively, with HFS+'s ignored code
 * points or NTFS's trailing dots and spaces and stream suffix, or as NTFS's short name.
 */
function isDotName(name: Buffer, base: string, shorts: RegExp): boolean {
  const hfs = name.toString("utf8").replace(HFS_IGNORED, "").toLowerCase();

  if (hfs === `.${base}`) return true;

  return name.toString("latin1").split("\\").some((part) => {
    const ntfs = part.split(":")[0]?.toLowerCase().replace(/[. ]+$/, "") ?? "";

    return ntfs === `.${base}` || shorts.test(ntfs);
  });
}

/** Whether a name is .git on some filesystem (HFS+'s and NTFS's spellings included). */
export const isDotGit = (name: Buffer) => isDotName(name, "git", /^git~1$/);

/** .gitmodules and .gitattributes: git reads them, so each must be a file, and not a symlink. */
function specialFile(e: RawEntry): string | null {
  const gitmodules = isDotName(e.name, "gitmodules", /^(gitmod|gi7eba)~[1-9]$/);

  if (!gitmodules && !isDotName(e.name, "gitattributes", /^(gitatt|gi7d29)~[1-9]$/)) return null;

  const what = gitmodules ? ".gitmodules" : ".gitattributes";

  if (e.mode === LINK_MODE) return `${what} is a symbolic link`;

  return e.mode === TREE_MODE || e.mode === SUBMODULE_MODE ? `${what} is not a file` : null;
}

function entryProblem(e: RawEntry): string | null {
  if (!/^[0-7]+$/.test(e.mode)) return "malformed mode";

  if (!MODES.has(e.mode)) return e.mode.startsWith("0") ? "zero-padded mode" : `bad mode ${e.mode}`;

  const name = e.name.toString("latin1");

  if (name === "" || name === "." || name === ".." || name.includes("/")) return `bad name "${name}"`;

  if (isDotGit(e.name)) return "an entry named .git";

  return e.oid === ZERO ? "a null oid" : specialFile(e);
}

/** fsck.c's fsck_tree: entries parse, have git's modes and plain names, are sorted, and no name repeats. */
function fsckTree(data: Buffer): string | null {
  let entries: RawEntry[];

  try {
    entries = parseRawTree(data);
  } catch {
    return "truncated tree";
  }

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
