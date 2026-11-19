// What a client sends, as a grammar: requests git sends (the bases), and every change to one that
// request-differences.test.ts's differential reads through both implementations. Each change says
// where it is (the section and the kind of the line it changes) and what it is, so that a
// difference it makes is named by a row of the table of differences from the change alone,
// never from the answers (`rowOf`).

const C = "1234567890abcdef1234567890abcdef12345678";
const H = "abcdef1234567890abcdef1234567890abcdef12";
const Z = "0".repeat(40);

export type Kind = "push" | "v2" | "v0";

/** Where a line is: a push's commands, a v2 request's head or its command's arguments, v0's wants or negotiation. */
export type Section = "push" | "head" | "ls-refs" | "fetch" | "wants" | "negotiation";

/** A line of a request: its bytes, a flush or a delim, the kind of line it is, and where it is. */
export interface Line {
  bytes: Buffer | "F" | "D";
  kind: string;
  section: Section;
}

/** A request: which service reads it, the base it is made from, and its lines. */
export interface Request {
  kind: Kind;
  base: string;
  lines: Line[];
}

/** A request with one change: where it is and what it is, the request's bytes, and its lines if they are still lines. */
export interface Changed {
  kind: Kind;
  base: string;
  section: Section | "pkt";
  line: string;
  change: string;
  body: Buffer;
  lines: Line[] | undefined;
}

const utf8 = (s: string) => Buffer.from(s, "utf8");

/** `lines` as pkt-lines. */
export const encoded = (lines: Line[]) =>
  Buffer.concat(lines.map(({ bytes: l }) => (l === "F" ? utf8("0000") : l === "D" ? utf8("0001") : Buffer.concat([utf8((l.length + 4).toString(16).padStart(4, "0")), l]))));

const data = (s: string, kind: string, section: Section): Line => ({ bytes: utf8(s), kind, section });

const flush = (section: Section): Line => ({ bytes: "F", kind: "flush", section });

const delim = (section: Section): Line => ({ bytes: "D", kind: "delim", section });

/** The requests git sends, one of each shape: a push of a create, of a create and a delete, from a shallow clone; an ls-refs and a fetch as a clone sends them, a fetch still negotiating and a flush alone; a v0 clone, fetch and negotiation. */
export const BASES: Request[] = [
  { kind: "push", base: "a create", lines: [data(`${Z} ${C} refs/heads/x\0report-status agent=git/2.50.1\n`, "command", "push"), flush("push")] },
  { kind: "push", base: "a create and a delete", lines: [data(`${Z} ${C} refs/heads/x\0report-status ofs-delta\n`, "command", "push"), data(`${C} ${Z} refs/heads/y\n`, "command", "push"), flush("push")] },
  { kind: "push", base: "a shallow push", lines: [data(`shallow ${H}\n`, "shallow", "push"), data(`${Z} ${C} refs/heads/x\0report-status\n`, "command", "push"), flush("push")] },
  {
    kind: "v2",
    base: "an ls-refs",
    lines: [
      data("command=ls-refs\n", "command", "head"), data("agent=git/2.50.1\n", "capability", "head"), data("object-format=sha1\n", "object-format", "head"), delim("head"),
      data("peel\n", "argument", "ls-refs"), data("symrefs\n", "argument", "ls-refs"), data("unborn\n", "argument", "ls-refs"), data("ref-prefix refs/heads/\n", "ref-prefix", "ls-refs"), data("ref-prefix HEAD\n", "ref-prefix", "ls-refs"), flush("ls-refs"),
    ],
  },
  {
    kind: "v2",
    base: "a fetch that is done",
    lines: [
      data("command=fetch\n", "command", "head"), data("agent=git/2.50.1\n", "capability", "head"), data("object-format=sha1\n", "object-format", "head"), delim("head"),
      data("thin-pack\n", "argument", "fetch"), data("no-progress\n", "argument", "fetch"), data("ofs-delta\n", "argument", "fetch"), data("include-tag\n", "argument", "fetch"), data(`want ${C}\n`, "want", "fetch"), data(`have ${H}\n`, "have", "fetch"), data("done\n", "argument", "fetch"), flush("fetch"),
    ],
  },
  { kind: "v2", base: "a fetch negotiating", lines: [data("command=fetch\n", "command", "head"), delim("head"), data(`want ${C}\n`, "want", "fetch"), data(`have ${H}\n`, "have", "fetch"), flush("fetch")] },
  { kind: "v2", base: "the end", lines: [flush("head")] },
  {
    kind: "v0",
    base: "a clone",
    lines: [data(`want ${C} multi_ack_detailed no-done side-band-64k thin-pack ofs-delta deepen-since deepen-not agent=git/2.50.1\n`, "first want", "wants"), data(`want ${H}\n`, "want", "wants"), flush("wants"), data("done\n", "done", "negotiation")],
  },
  { kind: "v0", base: "a fetch", lines: [data(`want ${C} side-band ofs-delta\n`, "first want", "wants"), flush("wants"), data(`have ${H}\n`, "have", "negotiation"), data(`have ${C}\n`, "have", "negotiation"), flush("negotiation"), data("done\n", "done", "negotiation")] },
  { kind: "v0", base: "a negotiation", lines: [data(`want ${C}\n`, "first want", "wants"), flush("wants"), data(`have ${H}\n`, "have", "negotiation"), flush("negotiation")] },
];

/** Bytes put before, after or inside a line: the spaces git, JavaScript and Unicode count, a NUL, and bytes that are none of them. */
export const ODD: [string, Buffer][] = [
  ["space", utf8(" ")], ["tab", utf8("\t")], ["CR", utf8("\r")], ["newline", utf8("\n")], ["vertical tab", utf8("\v")], ["form feed", utf8("\f")],
  ["U+00A0", utf8(" ")], ["U+2028", utf8(" ")], ["U+FEFF", utf8("﻿")], ["NUL", Buffer.from([0])], ["NUL and y", utf8("\0y")], ["x", utf8("x")], ["0xff", Buffer.from([0xff])],
];

/** Lines put among a request's, or in place of one: what git sends in some section, and what it never sends. */
const VOCABULARY = [
  "", "\n", "bogus\n", "done\n", "done", "Done\n", `want ${C}\n`, `want  ${C}\n`, `WANT ${C}\n`, "want\n", `have ${H}\n`, "have\n", `shallow ${C}\n`, `shallow ${C}junk\n`, "shallow x\n",
  "deepen 1\n", "deepen-since 1\n", "filter blob:none\n", "wait-for-done\n", "sideband-all\n", "want-ref refs/heads/main\n", "command=fetch\n", "command=ls-refs\n", "command=bogus\n", "command=\n", "COMMAND=fetch\n",
  "agent=x\n", "agent\n", "object-format=sha1\n", "object-format=sha256\n", "object-format\n", "server-option=x\n", "session-id=x\n", "peel\n", "PEEL\n", "symrefs\n", "unborn\n", "ref-prefix refs/heads/\n",
  "ref-prefix \n", "ref-prefix\n", "thin-pack\n", "ofs-delta\n", "include-tag\n", "no-progress\n", "0001", "0000", "push-cert\0report-status\n", `${Z} ${C} refs/heads/z\n`, `${Z} ${C} refs/heads/z\0report-status\n`,
];

/** What may follow a want's id: capabilities as git sends them, and as it does not. */
const WANT_CAPABILITIES = [
  "", " side-band-64k=1", " side-band-64k\tofs-delta", "\tside-band-64k", " side-band", " side-band side-band-64k", " side-band-64k side-band", " ofs-delta=x", " object-format=sha256", " no-progress", " thin-pack",
  " multi_ack", " shallow", " filter", " side-band-64kx", " xside-band-64k", "side-band-64k", "  side-band-64k", " side-band-64k\r", " side-band-64k\0", " SIDE-BAND-64K", " include-tag", " no-done", " session-id=x",
];

/** What may follow a push's first NUL. */
const PUSH_CAPABILITIES = [
  "", "report-status", "report-status object-format=sha256", "object-format=sha256", "object-format", "object-format=sha1", "report-status\0object-format=sha256", " object-format=sha256", "\tobject-format=sha256",
  "object-format=sha256x", "xobject-format=sha256", "report-status-v2", "atomic", "push-options", "side-band-64k", "quiet", "agent=x", "object-format=SHA1", "object-format=sha1 object-format=sha256",
];

/** Names a push may give a ref. */
const NAMES = [
  "refs/heads/a b", "refs/heads/a\tb", "refs/heads/a\rb", "refs/heads/a\nb", "refs/heads/a\vb", "", "refs/heads/a b", "refs/heads/a b", "refs/heads/﻿a", "refs/heads/a　b", "refs/heads/a\u0085b",
  "refs/x", "refs/heads/é", "HEAD", "refs/heads/�",
];

/** What an id may be made: its name, then what it becomes. */
const IDS: [string, (id: string) => string][] = [
  ["uppercase", (id) => id.toUpperCase()], ["half uppercase", (id) => id.slice(0, 20).toUpperCase() + id.slice(20)], ["a 41st digit", (id) => `${id}0`], ["39 digits", (id) => id.slice(0, 39)],
  ["an x after it", (id) => `${id}x`], ["a space and x after it", (id) => `${id} x`], ["a NUL after it", (id) => `${id}\0x`], ["0xff after it", (id) => `${id}\xff`], ["a g first", (id) => `g${id.slice(1)}`],
  ["x", () => "x"], ["nothing", () => ""], ["the zero id", () => Z],
];

/** `request` as it is, then every change to its lines that the differential reads: to each line, then to its pkt-lines' framing. */
export function* changes(request: Request): Generator<Changed> {
  const { kind, base, lines } = request;
  const at = (line: string, section: Section | "pkt", change: string, changed: Line[]): Changed => ({ kind, base, section, line, change, body: encoded(changed), lines: changed });
  const raw = (change: string, body: Buffer): Changed => ({ kind, base, section: "pkt", line: "pkt", change, body, lines: undefined });

  yield at("none", "pkt", "none", lines);

  for (const [i, line] of lines.entries()) {
    const one = (change: string, ...replacing: Line[]) => at(line.kind, line.section, change, [...lines.slice(0, i), ...replacing, ...lines.slice(i + 1)]);
    const same = (bytes: Buffer): Line => ({ ...line, bytes });
    const put = (v: string): Line => ({ bytes: utf8(v), kind: "put", section: line.section });

    yield one("deleted");
    yield one("twice", line, line);
    yield one("a delim before it", delim(line.section), line);
    yield one("a flush before it", flush(line.section), line);

    const next = lines[i + 1];

    if (next !== undefined) yield at(line.kind, line.section, "swapped with the next", [...lines.slice(0, i), next, line, ...lines.slice(i + 2)]);

    for (const v of VOCABULARY) {
      yield one(`${JSON.stringify(v)} before it`, put(v), line);
      yield one(`${JSON.stringify(v)} in its place`, put(v));
    }

    if (line.bytes === "F" || line.bytes === "D") continue;

    const text = line.bytes.toString("latin1");
    const newline = text.endsWith("\n");
    const body = newline ? line.bytes.subarray(0, -1) : line.bytes;
    const end = utf8(newline ? "\n" : "");
    const space = body.indexOf(0x20);
    const equals = body.indexOf(0x3d);

    for (const [name, odd] of ODD) {
      yield one(`${name} at its end`, same(Buffer.concat([body, odd, end])));
      yield one(`${name} at its start`, same(Buffer.concat([odd, line.bytes])));

      if (space > 0) yield one(`${name} after its first space`, same(Buffer.concat([body.subarray(0, space + 1), odd, body.subarray(space + 1), end])));

      if (equals > 0) yield one(`${name} after its =`, same(Buffer.concat([body.subarray(0, equals + 1), odd, body.subarray(equals + 1), end])));
    }

    if (newline) yield one("no newline", same(body));

    yield one("in uppercase", same(utf8(text.toUpperCase())));

    const id = /[0-9a-f]{40}/.exec(text);

    if (id) {
      for (const [name, made] of IDS) yield one(`its id ${name}`, same(Buffer.from(`${text.slice(0, id.index)}${made(id[0])}${text.slice(id.index + 40)}`, "latin1")));

      const second = /[0-9a-f]{40}/.exec(text.slice(id.index + 40));

      if (second && line.kind === "command") {
        const j = id.index + 40 + second.index;

        for (const [name, made] of IDS.slice(0, 3)) yield one(`its second id ${name}`, same(Buffer.from(`${text.slice(0, j)}${made(second[0])}${text.slice(j + 40)}`, "latin1")));
      }
    }

    if (line.kind === "first want" || line.kind === "want") for (const c of WANT_CAPABILITIES) yield one(`capabilities ${JSON.stringify(c)}`, same(utf8(`${text.slice(0, 45)}${c}\n`)));

    if (line.kind === "command" && line.section === "push") {
      const nul = text.indexOf("\0");
      const command = nul < 0 ? text.replace(/\n$/, "") : text.slice(0, nul);
      const after = Buffer.from(nul < 0 ? "\n" : text.slice(nul), "latin1");

      for (const c of PUSH_CAPABILITIES) yield one(`capabilities ${JSON.stringify(c)}`, same(Buffer.from(`${command}\0${c}\n`, "latin1")));

      for (const name of NAMES) yield one(`named ${JSON.stringify(name)}`, same(Buffer.concat([utf8(text.slice(0, 82)), utf8(name), after])));

      yield one("named with 0xff", same(Buffer.concat([utf8(text.slice(0, 82)), utf8("refs/heads/"), Buffer.from([0xff]), after])));
    }

    if (line.kind === "ref-prefix") {
      yield one("a prefix with 0xff", same(Buffer.concat([utf8("ref-prefix refs/heads/"), Buffer.from([0xff]), utf8("\n")])));
      yield one("a prefix of U+FFFD", same(utf8("ref-prefix refs/heads/�\n")));
      yield one("an empty prefix", same(utf8("ref-prefix \n")));
      yield one("a prefix after two spaces", same(utf8("ref-prefix  refs/heads/\n")));
    }
  }

  const bytes = encoded(lines);

  yield at("end", "pkt", "the last line dropped", lines.slice(0, -1));
  yield at("end", "pkt", "a flush after it", [...lines, flush("negotiation")]);
  yield at("end", "pkt", "a delim after it", [...lines, delim("negotiation")]);
  yield raw("bytes after it that are no pkt-line", Buffer.concat([bytes, utf8("zz")]));
  yield raw("three bytes after it", Buffer.concat([bytes, utf8("000")]));
  yield raw("a length of 3 after it", Buffer.concat([bytes, utf8("0003")]));

  for (let cut = 1; cut <= 6; cut++) yield raw(`its last ${cut} bytes cut`, bytes.subarray(0, bytes.length - cut));

  // Each line's length in uppercase hex, each flush and delim as 0002, each line made 65,524 bytes long.
  for (let p = 0, k = 0; p + 4 <= bytes.length; k++) {
    const head = bytes.subarray(p, p + 4).toString("latin1");
    const len = Number.parseInt(head, 16);
    const around = (middle: Buffer, from: number) => Buffer.concat([bytes.subarray(0, p), middle, bytes.subarray(from)]);

    if (/[a-f]/.test(head)) yield raw(`line ${k}'s length in uppercase`, around(utf8(head.toUpperCase()), p + 4));

    if (len === 0 || len === 1) yield raw(`line ${k}, a ${len === 0 ? "flush" : "delim"}, as 0002`, around(utf8("0002"), p + 4));

    if (len >= 5) yield raw(`line ${k} of 65,524 bytes`, around(Buffer.concat([utf8("fff4"), bytes.subarray(p + 4, p + len - 1), Buffer.alloc(65_524 - len, 0x61), bytes.subarray(p + len - 1, p + len)]), p + len));

    p += len < 4 ? 4 : len;
  }
}

// Which row of the table a difference belongs to, by the change that made it.


/** The bytes JavaScript's trim takes off a line, of ODD's: git takes off one newline, and nothing else. */
const TRIMMED = new Set(["space", "tab", "CR", "newline", "vertical tab", "form feed", "U+00A0", "U+2028", "U+FEFF"]);

/** Of those, the ones git's isspace counts, which ends a v0 capability as a space does. */
const GIT_SPACE = new Set(["space", "tab", "CR", "newline"]);

/** Of those, the ones JavaScript's \s counts and git does not: Unicode's. */
const UNICODE_SPACE = new Set(["U+00A0", "U+2028", "U+FEFF"]);

/** Which of ODD's bytes a change put where, if it did. */
function odd(change: string): { what: string; where: "end" | "start" | "space" | "equals" } | undefined {
  const m = /^(.+) (at its end|at its start|after its first space|after its =)$/.exec(change);

  if (!m) return undefined;

  const where = m[2] === "at its end" ? "end" : m[2] === "at its start" ? "start" : m[2] === "after its first space" ? "space" : "equals";

  return { what: m[1] ?? "", where };
}

/** The line a change put before a line, or in its place. */
function put(change: string): { line: string; place: boolean } | undefined {
  const m = /^(".*") (before it|in its place)$/.exec(change);

  return m ? { line: JSON.parse(m[1] ?? '""'), place: m[2] === "in its place" } : undefined;
}

/** What a change made of a line's id. */
function id(change: string): "case" | "after" | "not" | "zero" | undefined {
  const m = /^its (?:second )?id (.+)$/.exec(change);

  if (!m) return undefined;

  if (m[1] === "uppercase" || m[1] === "half uppercase") return "case";

  if (m[1] === "the zero id") return "zero";

  return ["a 41st digit", "an x after it", "a space and x after it", "a NUL after it", "0xff after it"].includes(m[1] ?? "") ? "after" : "not";
}

const nul = (what: string) => what === "NUL" || what === "NUL and y";

// The rows of the table, as request-differences.test.ts names them.
const PKT_TOO_LONG = "a pkt-line of 65,530 bytes, over the 65,523 git reads";

/** A v2 line put among a request's head: how the head reads it. */
function inHead(line: string): string | undefined {
  if (line.startsWith("command=")) return "two commands";

  if (line === "object-format=sha256\n" || line === "object-format\n") return "another object format";

  if (line === "agent=x\n" || line === "agent\n" || line === "object-format=sha1\n") return undefined;

  return "a capability grove does not advertise";
}

/** A line put among an ls-refs' or a fetch's arguments: how the arguments read it. */
function inArguments(line: string, command: "ls-refs" | "fetch"): string | undefined {
  const taken = command === "ls-refs" ? ["peel\n", "symrefs\n", "unborn\n", "ref-prefix refs/heads/\n"] : ["done\n", "done", "thin-pack\n", "ofs-delta\n", "include-tag\n", "no-progress\n", `want 1234567890abcdef1234567890abcdef12345678\n`, `have abcdef1234567890abcdef1234567890abcdef12\n`];

  if (taken.includes(line)) return undefined;

  if (command === "ls-refs" && line === "ref-prefix \n") return "an empty ref-prefix beside another";

  if (command === "fetch" && line.startsWith("want  ")) return "a want that is not an id";

  return command === "ls-refs" ? "an argument ls-refs does not take" : "an argument grove does not take: deepen";
}

/** The row of the table of differences a request the two read differently belongs to, by the change made to it; undefined if none does. */
export function rowOf(c: Changed): string | undefined {
  const o = odd(c.change);
  const p = put(c.change);
  const ids = id(c.change);

  if (c.change.endsWith("of 65,524 bytes")) return PKT_TOO_LONG;

  if (c.kind === "push") {
    if (c.base === "a shallow push" || c.line === "shallow" || p?.line.startsWith("shallow ")) return "a push from a shallow clone, its shallow line first";

    if (ids === "case" || c.change === "in uppercase") return "a push whose ids are in uppercase";

    if (/^capabilities .*object-format/.test(c.change) || p?.line.includes("object-format")) return "a push naming another object format";

    if (c.change === "named with 0xff" || o?.what === "0xff") return "a push naming a ref that is not UTF-8";

    if (/^named ".*(\\u00a0|\\u2028|\\u3000|\\ufeff|\u00a0|\u2028|\u3000|\ufeff)/.test(c.change) || (o && UNICODE_SPACE.has(o.what))) return "a push naming a ref with a Unicode space";

    if (/^named "(refs\/heads\/a[ \\]|")/.test(c.change) || (o && TRIMMED.has(o.what))) return "a push naming a ref with a space";

    if (c.section === "pkt" || (c.line === "flush" && (c.change === "deleted" || p?.place))) return "a push whose commands end without a flush";

    return undefined;
  }

  if (c.kind === "v2") {
    const command = c.base === "an ls-refs" ? "ls-refs" : "fetch";
    const unknown = command === "ls-refs" ? "an argument ls-refs does not take" : "an argument grove does not take: deepen";

    if (c.base === "the end") return p?.place ? "a request that ends without its flush" : ["twice", "a flush before it"].includes(c.change) || c.section === "pkt" ? "a flush alone" : undefined;

    if (c.section === "pkt") {
      if (/^(the last line dropped|its last [1-4] bytes cut|line \d+, a flush, as 0002)$/.test(c.change)) return "a request that ends without its flush";

      return undefined;
    }

    if (c.section === "head") {
      if (c.line === "command") {
        if (o && TRIMMED.has(o.what) && (o.where === "start" || o.where === "end")) return "a command with a space at its start or end";

        if (o && nul(o.what) && o.where === "end") return "a command with a NUL in it";

        if (c.change === "twice") return "two commands";

        if (c.change === "a flush before it") return "a flush alone";

        if (p?.place && p.line === "command=fetch\n" && command === "ls-refs") return "an argument grove does not take: deepen";

        if (p?.place && p.line === "command=ls-refs\n" && command === "fetch") return "an argument ls-refs does not take";

        if (p && !p.place) return inHead(p.line);

        return undefined;
      }

      if (c.line === "capability" || c.line === "object-format") {
        if (o?.where === "start" || c.change === "in uppercase") return "a capability grove does not advertise";

        if (c.line === "object-format" && o && !(nul(o.what) && o.where === "end")) return "another object format";

        if (c.change === "a delim before it" || (c.line === "object-format" && c.change === "swapped with the next")) return unknown;

        if (p) return inHead(p.line);

        return undefined;
      }

      // The delim between the head and the arguments.
      if (c.change === "deleted" || c.change === "swapped with the next") return "a capability grove does not advertise";

      if (c.change === "twice" || c.change === "a delim before it") return "a second delim";

      if (p) return inHead(p.line) ?? "a capability grove does not advertise";

      return undefined;
    }

    // An argument, or the flush that ends them.
    if (c.line === "flush") {
      if (c.change === "deleted" || p?.place) return "a request that ends without its flush";

      if (c.change === "a delim before it") return "a second delim";

      if (p) return inArguments(p.line, command);

      return undefined;
    }

    if (c.change === "a delim before it") return "a second delim";

    if (p) return inArguments(p.line, command);

    if (c.change === "in uppercase") return unknown;

    if (c.change === "a prefix with 0xff") return "a ref-prefix that is not UTF-8, beside a ref named U+FFFD";

    if (c.change === "an empty prefix") return "an empty ref-prefix beside another";

    const want = c.line === "want";
    const have = c.line === "have";

    if (ids === "case") return want ? "a want in uppercase" : have ? "a have in uppercase" : undefined;

    if (ids === "after" || (want && c.change.startsWith("capabilities "))) return want ? "a want of 60,000 hex digits, a commit's id first" : have ? "a have with bytes after its id" : undefined;

    if (ids === "not") return want ? "a want that is not an id" : have ? "a have that is not an id" : undefined;

    if (o === undefined) return undefined;

    if (want || have) {
      if (o.where === "space") return want ? "a want that is not an id" : "a have that is not an id";

      if (o.where === "end" && !TRIMMED.has(o.what)) return want ? "a want of 60,000 hex digits, a commit's id first" : "a have with bytes after its id";

      if (o.where === "start") return TRIMMED.has(o.what) ? (command === "fetch" ? "a fetch argument with a space at its start or end" : undefined) : unknown;

      return undefined;
    }

    if (c.line === "ref-prefix") {
      if (o.where === "end" && TRIMMED.has(o.what)) return "a ref-prefix with a space at its end";

      if (o.where === "end" && o.what === "0xff") return "a ref-prefix that is not UTF-8, beside a ref named U+FFFD";

      if (nul(o.what)) return "an ls-refs argument with a NUL in it";
    }

    if (nul(o.what) && o.where === "end") return command === "ls-refs" ? "an ls-refs argument with a NUL in it" : "a line with a NUL in it";

    if (TRIMMED.has(o.what) && (o.where === "end" || o.where === "start")) return command === "ls-refs" ? "an argument with a space at its end" : "a fetch argument with a space at its start or end";

    return unknown;
  }

  // Protocol v0.
  const firstWantFlush = c.section === "wants" && c.line === "flush";

  if (c.section === "pkt") {
    if (/^line \d+, a flush, as 0002$/.test(c.change)) return "v0: a delim, which git reads as a flush";

    if (/^(the last line dropped|its last \d bytes cut)$/.test(c.change)) return "v0: haves that end without a flush or done";

    return undefined;
  }

  if (c.change === "a delim before it") return "v0: a delim, which git reads as a flush";

  if (c.section === "wants") {
    const unflushed = c.base === "a clone" ? "v0: wants that end without their flush" : "v0: a shallow line among the wants";

    if (firstWantFlush) {
      if (c.change === "deleted" || p?.place) return unflushed;

      if (c.change === "swapped with the next") return "v0: a shallow line among the wants";

      if (p) return p.line.startsWith("want ") && !p.line.startsWith("want  ") ? undefined : p.line.startsWith("want  ") ? "v0: a want that is not an id" : "v0: a shallow line among the wants";

      return undefined;
    }

    const first = c.line === "first want";

    if (c.change === "deleted" || c.change === "swapped with the next") return first && c.base !== "a clone" ? "v0: no want" : first ? "v0: side-band asked for on a later want" : c.change === "swapped with the next" ? "v0: a negotiation line that is no have" : undefined;

    if (c.change === "a flush before it") return first ? "v0: no want" : "v0: a negotiation line that is no have";

    if (c.change === "in uppercase") return "v0: a shallow line among the wants";

    if (p) return p.line.startsWith("want  ") ? "v0: a want that is not an id" : p.line.startsWith("want ") ? (first && !p.place ? "v0: side-band asked for on a later want" : undefined) : "v0: a shallow line among the wants";

    if (ids === "case") return "v0: a want in uppercase";

    if (ids === "not") return "v0: a want that is not an id";

    if (ids === "after") return c.change.endsWith("a NUL after it") ? "v0: a want line with a NUL in it" : "v0: a want with bytes after its id";

    const caps = /^capabilities (".*")$/.exec(c.change);

    if (caps) {
      const text: string = JSON.parse(caps[1] ?? '""');

      if (!text.startsWith(" ")) return "v0: a want with bytes after its id";

      if (!first) return "v0: side-band asked for on a later want";

      if (text.includes("\0")) return "v0: a want line with a NUL in it";

      if (text.includes("=") || text.includes("\t")) return "v0: a capability with a value, or after a tab";

      return undefined;
    }

    if (o === undefined) return undefined;

    if (o.where === "start") return TRIMMED.has(o.what) ? "v0: a want line JavaScript trims and git does not" : "v0: a shallow line among the wants";

    if (o.where === "space") return "v0: a want that is not an id";

    if (o.where === "end") {
      if (nul(o.what)) return "v0: a want line with a NUL in it";

      if (TRIMMED.has(o.what) && !GIT_SPACE.has(o.what)) return "v0: a want line JavaScript trims and git does not";

      // After a want's id, where nothing follows it.
      if (!TRIMMED.has(o.what)) return first && c.base !== "a negotiation" ? undefined : "v0: a want with bytes after its id";
    }

    return undefined;
  }

  // The negotiation.
  if (c.line === "flush" || c.change === "deleted") return c.change === "deleted" || p?.place ? (p && !p.line.startsWith("have ") && !p.line.startsWith("done") ? "v0: a negotiation line that is no have" : "v0: haves that end without a flush or done") : p ? "v0: a negotiation line that is no have" : undefined;

  // A have in place of the last line, done: the negotiation ends with neither.
  if (p?.place && p.line.startsWith("have ") && c.line === "done") return "v0: haves that end without a flush or done";

  if (p) return p.line.startsWith("have ") || p.line.startsWith("done") ? undefined : "v0: a negotiation line that is no have";

  if (c.change === "in uppercase") return "v0: a negotiation line that is no have";

  if (ids === "not") return "v0: a have that is not an id";

  if (o === undefined) return undefined;

  if (c.line === "have") return o.where === "space" ? "v0: a have that is not an id" : o.where === "start" ? "v0: a negotiation line that is no have" : undefined;

  if (TRIMMED.has(o.what) && (o.where === "end" || o.where === "start")) return "v0: done with a space at its start or end";

  if (nul(o.what) && o.where === "end") return "v0: done with a NUL in it";

  return "v0: a negotiation line that is no have";
}
