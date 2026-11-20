// What a .gitmodules or .gitattributes file may say, by git's fsck (fsck_blob): a .gitmodules is
// git config, and each submodule's name, url, path and update setting is checked against the
// options injection and path escapes git has had CVEs for; a .gitattributes line must fit git's
// parser. A port of git v2.50.0, reading the config as git does (config.c's git_parse_source):
// https://github.com/git/git/blob/v2.50.0/fsck.c (fsck_gitmodules_fn, fsck_blob)
// https://github.com/git/git/blob/v2.50.0/submodule-config.c (check_submodule_name; URLs: urls.ts)
import { goodUrl } from "./urls.js";

// attr.h's ATTR_MAX_LINE_LENGTH and ATTR_MAX_FILE_SIZE.
const ATTR_LINE = 2048;
const ATTR_FILE = 100 << 20;

const isSpace = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d);
const isAlpha = (c: number) => (c | 0x20) >= 0x61 && (c | 0x20) <= 0x7a;
const isKeyChar = (c: number) => isAlpha(c) || (c >= 0x30 && c <= 0x39) || c === 0x2d;
const lower = (c: number) => String.fromCharCode(c >= 0x41 && c <= 0x5a ? c + 32 : c);

/** git's config_source: bytes one at a time, CRLF read as LF, the end as an endless LF. */
class Source {
  #p = 0;
  eof = false;

  constructor(readonly b: Buffer) {}

  next(): number {
    let c = this.b[this.#p++];

    if (c === 0x0d && this.b[this.#p] === 0x0a) c = this.b[this.#p++];

    if (c !== undefined) return c;

    this.eof = true;

    return 0x0a;
  }
}

// What a backslash and the next character mean in a value: \t \b \n \\ \".
const ESCAPES = new Map([[0x74, "\t"], [0x62, "\b"], [0x6e, "\n"], [0x5c, "\\"], [0x22, '"']]);

/** parse_value: quotes, escapes, comments, and whitespace trimmed at the end. Null: git's parse error. */
function parseValue(s: Source): string | null {
  let quote = false;
  let comment = false;
  let v = "";
  let trim = 0;

  for (;;) {
    let c = s.next();

    if (c === 0x0a) return quote ? null : trim ? v.slice(0, trim) : v;

    if (comment) continue;

    if (isSpace(c) && !quote) {
      if (!trim) trim = v.length;

      if (v) v += String.fromCharCode(c);

      continue;
    }

    if (!quote && (c === 0x3b || c === 0x23)) {
      comment = true;
      continue;
    }

    trim = 0;

    if (c === 0x5c) {
      c = s.next();

      if (c === 0x0a) continue;

      const escaped = ESCAPES.get(c);

      if (escaped === undefined) return null;

      v += escaped;
    } else if (c === 0x22) {
      quote = !quote;
    } else {
      v += String.fromCharCode(c);
    }
  }
}

/** get_base_var and get_extended_base_var: `[section]`, `[section.sub]` (lowercased) or `[section "sub"]`. */
function sectionName(s: Source): string | null {
  let name = "";

  for (;;) {
    let c = s.next();

    if (s.eof) return null;

    if (c === 0x5d) return name;

    if (!isSpace(c)) {
      if (!isKeyChar(c) && c !== 0x2e) return null;

      name += lower(c);
      continue;
    }

    while (isSpace(c)) {
      if (c === 0x0a) return null;

      c = s.next();
    }

    if (c !== 0x22) return null;

    name += ".";

    for (c = s.next(); c !== 0x22; c = s.next()) {
      if (c === 0x5c) c = s.next();

      if (c === 0x0a) return null;

      name += String.fromCharCode(c);
    }

    return s.next() === 0x5d ? name : null;
  }
}

/**
 * git_parse_source: calls `entry` with each key's section (`section` or `section.sub`, as git
 * joins them), its key and its value (null for a key alone), in order, until the end or the first
 * line git can't parse, where git stops too (fsck notes that only at info level). The section is
 * passed as it is, never joined with each key: a long one costs once, however many keys follow.
 */
function readConfig(blob: Buffer, entry: (section: string, key: string, value: string | null) => void): void {
  const s = new Source(blob);
  let comment = false;
  let section = "";

  for (;;) {
    const c = s.next();

    if (c === 0x0a) {
      if (s.eof) return;

      comment = false;
    } else if (comment || isSpace(c)) {
      continue;
    } else if (c === 0x23 || c === 0x3b) {
      comment = true;
    } else if (c === 0x5b) {
      const name = sectionName(s);

      if (!name) return;

      section = name;
    } else if (!isAlpha(c) || !keyValue(s, lower(c), (key, value) => entry(section, key, value))) {
      return;
    }
  }
}

/** get_value: the rest of a key, then `= value` or the end of the line. False: git's parse error. */
function keyValue(s: Source, start: string, entry: (key: string, value: string | null) => void): boolean {
  let key = start;
  let c = s.next();

  for (; !s.eof && isKeyChar(c); c = s.next()) key += lower(c);

  while (c === 0x20 || c === 0x09) c = s.next();

  let value: string | null = null;

  if (c !== 0x0a) {
    if (c !== 0x3d) return false;

    value = parseValue(s);

    if (value === null) return false;
  }

  entry(key, value);

  return true;
}

/** check_submodule_name: not empty, and no `..` path component (either slash separates). */
const goodName = (name: string) => name !== "" && !name.split(/[/\\]/).includes("..");

/**
 * The largest .gitmodules grove reads. git refuses only one too large to load; real ones are a few
 * KiB, and this bounds what one costs to parse.
 */
const GITMODULES_BYTES = 1 << 20;

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** Why a .gitmodules says something git's fsck refuses, or null. */
function gitmodulesProblem(blob: Buffer): string | null {
  if (blob.length > GITMODULES_BYTES) return `.gitmodules over ${GITMODULES_BYTES >> 20} MiB`;

  // A NUL cuts git's strings short; grove refuses it rather than guess what git read.
  if (blob.includes(0)) return "NUL in .gitmodules";

  // git skips a BOM only where `char` is unsigned; elsewhere it reads nothing past it. Refused
  // everywhere, rather than pass what one git would refuse.
  if (blob.subarray(0, 3).equals(BOM)) return ".gitmodules starts with a BOM";

  let problem: string | null = null;
  // git's parse_config_key(var, "submodule", &name, &key): the name is everything after
  // "submodule." in the section. Checked once per section, not once per key.
  let section = "";
  let good = true;

  readConfig(blob, (at, key, value) => {
    if (problem !== null || !at.startsWith("submodule.")) return;

    // The same string while the section lasts, so this compares by reference.
    if (at !== section) {
      section = at;
      good = goodName(at.slice("submodule.".length));
    }

    if (!good) problem = `disallowed submodule name: ${at.slice("submodule.".length)}`;
    else if (key === "url" && value !== null && !goodUrl(value)) problem = `disallowed submodule url: ${value}`;
    else if (key === "path" && value?.startsWith("-")) problem = `disallowed submodule path: ${value}`;
    else if (key === "update" && value?.startsWith("!")) problem = `disallowed submodule update setting: ${value}`;
  });

  return problem;
}

/**
 * git reads .gitattributes lines of under 2,048 bytes, up to a NUL, from a file of at most 100 MiB
 * (which the per-file limit keeps it under). One pass over the bytes, holding nothing.
 */
function gitattributesProblem(blob: Buffer): string | null {
  if (blob.length > ATTR_FILE) return ".gitattributes too large to parse";

  const nul = blob.indexOf(0);
  const end = nul < 0 ? blob.length : nul;

  for (let start = 0; start <= end;) {
    const newline = blob.indexOf(0x0a, start);
    const stop = newline < 0 || newline > end ? end : newline;

    if (stop - start >= ATTR_LINE) return ".gitattributes has too long lines to parse";

    start = stop + 1;
  }

  return null;
}

/**
 * What a .gitmodules names, read as git reads it: each submodule's name (`name`), or each value
 * given to its `url`, `path` or `update`. switch/check.ts reads from it the input the TypeScript's words
 * for a problem name, where the Rust's stop before it.
 */
export function submoduleInputs(blob: Buffer, of: "name" | "url" | "path" | "update"): string[] {
  const out: string[] = [];

  readConfig(blob, (at, key, value) => {
    if (!at.startsWith("submodule.")) return;

    if (of === "name") out.push(at.slice("submodule.".length));
    else if (key === of && value !== null) out.push(value);
  });

  return out;
}

export type SpecialFile = "gitmodules" | "gitattributes";

/** Why a blob named as `kind` says what git refuses, or null. */
export const specialFileProblem = (kind: SpecialFile, blob: Buffer) => (kind === "gitmodules" ? gitmodulesProblem(blob) : gitattributesProblem(blob));
