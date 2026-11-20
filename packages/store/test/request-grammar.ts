// What a client sends, as a grammar: requests git sends (the bases), and every change to one that
// request-differences.test.ts's differential reads through both implementations. Each change says
// where it is (the section, the kind of the line it changes and that line as it was) and what it
// is, so that a difference it makes is named by a row of the table of differences from the change
// alone, never from the answers (`rowOf`), and each row says what it lets differ (`ROWS`).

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

/** A request with one change: where it is (and the line it changes as it was, in latin1: `F` a flush, `D` a delim, empty for the framing) and what it is, the request's bytes, and its lines if they are still lines. */
export interface Changed {
  kind: Kind;
  base: string;
  section: Section | "pkt";
  line: string;
  text: string;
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

/** A create's command, with the capabilities git sends. */
const CREATE = `${Z} ${C} refs/heads/x\0report-status agent=git/2.50.1\n`;

/** A shallow clone's line, as it comes first in its push. */
export const SHALLOW = `shallow ${H}\n`;

/**
 * The requests git sends, one of each shape: a push of a create, of a create and a delete, from a
 * shallow clone (the create's command after its shallow line); an ls-refs and a fetch as a clone
 * sends them, a fetch still negotiating and a flush alone; a v0 clone, fetch and negotiation.
 */
export const BASES: Request[] = [
  { kind: "push", base: "a create", lines: [data(CREATE, "command", "push"), flush("push")] },
  { kind: "push", base: "a create and a delete", lines: [data(`${Z} ${C} refs/heads/x\0report-status ofs-delta\n`, "command", "push"), data(`${C} ${Z} refs/heads/y\n`, "next command", "push"), flush("push")] },
  { kind: "push", base: "a shallow push", lines: [data(SHALLOW, "shallow", "push"), data(CREATE, "command", "push"), flush("push")] },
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

/**
 * The kind of line `v` is where a change puts it, in `section`, as its text makes it: so that a
 * second change to it is named as the same change to a line of that kind. Among a v0 fetch's
 * wants a want is a later one; a v2 request's head line, a capability unless it is a command or an
 * object format; a negotiation's line, a have unless it is done.
 */
function kindOfPut(v: string, section: Section): string {
  const starts = (prefix: string) => v.startsWith(prefix);

  if (section === "push") return starts("shallow ") ? "shallow" : "command";

  if (section === "head") return starts("command=") ? "command" : starts("object-format") ? "object-format" : "capability";

  if (section === "wants") return "want";

  if (section === "negotiation") return starts("done") ? "done" : "have";

  if (starts("want ")) return "want";

  if (starts("have ")) return "have";

  return starts("ref-prefix ") ? "ref-prefix" : "argument";
}

/** `request` as it is, then every change to its lines that the differential reads: to each line, then to its pkt-lines' framing. */
export function* changes(request: Request): Generator<Changed> {
  const { kind, base, lines } = request;
  const at = (line: string, section: Section | "pkt", change: string, changed: Line[], text = ""): Changed => ({ kind, base, section, line, text, change, body: encoded(changed), lines: changed });
  const raw = (change: string, body: Buffer): Changed => ({ kind, base, section: "pkt", line: "pkt", text: "", change, body, lines: undefined });
  const textOf = (l: Line) => (l.bytes === "F" || l.bytes === "D" ? l.bytes : l.bytes.toString("latin1"));

  yield at("none", "pkt", "none", lines);

  for (const [i, line] of lines.entries()) {
    const one = (change: string, ...replacing: Line[]) => at(line.kind, line.section, change, [...lines.slice(0, i), ...replacing, ...lines.slice(i + 1)], textOf(line));
    const same = (bytes: Buffer): Line => ({ ...line, bytes });
    const put = (v: string): Line => ({ bytes: utf8(v), kind: kindOfPut(v, line.section), section: line.section });

    yield one("deleted");
    yield one("twice", line, line);
    yield one("a delim before it", delim(line.section), line);
    yield one("a flush before it", flush(line.section), line);

    const next = lines[i + 1];

    if (next !== undefined) yield at(line.kind, line.section, "swapped with the next", [...lines.slice(0, i), next, line, ...lines.slice(i + 2)], textOf(line));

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

      if (second && (line.kind === "command" || line.kind === "next command")) {
        const j = id.index + 40 + second.index;

        for (const [name, made] of IDS.slice(0, 3)) yield one(`its second id ${name}`, same(Buffer.from(`${text.slice(0, j)}${made(second[0])}${text.slice(j + 40)}`, "latin1")));
      }
    }

    if (line.kind === "first want" || line.kind === "want") for (const c of WANT_CAPABILITIES) yield one(`capabilities ${JSON.stringify(c)}`, same(utf8(`${text.slice(0, 45)}${c}\n`)));

    if ((line.kind === "command" || line.kind === "next command") && line.section === "push") {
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

// The rows of the table of differences, as request-differences.test.ts names them, and what each
// lets differ.

/**
 * What a row lets differ between the TypeScript's reading and the Rust's: their outcomes, as
 * `<the TypeScript's>/<the Rust's>`, each `read`, `refused` (for the input) or `limit`; the fields
 * of what both read (a push's `commands` and `end`; a v2 request's `command`, a fetch's `wants`,
 * `haves`, `done`, `ofs-delta`, `thin-pack` and `include-tag`, an ls-refs' `peel`, `symrefs`,
 * `unborn` and `prefixes`, the refs it lists; a v0 fetch's `wants`, `negotiation`, `ofs-delta`
 * and `framing`); whether they may charge differently (`charges`); and, where a row's one
 * difference is known to the letter, what the differing fields must be (`caseAlone`).
 */
export interface Allowed {
  outcomes?: string[];
  fields?: string[];
  charges?: true;
  /** The fields differ in the case of their ids alone: the Rust's are the TypeScript's in lowercase. */
  caseAlone?: true;
}

const TS_REFUSES = ["refused/read"];
const RUST_REFUSES = ["read/refused"];

// Rows of a push.
const SHALLOW_PUSH = "a push from a shallow clone, its shallow line first";
const IDS_UPPER = "a push whose ids are in uppercase";
const NAME_SPACE = "a push naming a ref with a space";
const NAME_UNICODE = "a push naming a ref with a Unicode space";
const PUSH_FORMAT = "a push naming another object format";
const PUSH_UNFLUSHED = "a push whose commands end without a flush";
const NAME_NOT_UTF8 = "a push naming a ref that is not UTF-8";
const PUSH_DELIM = "a push whose commands end at a delim";
const PKT_TOO_LONG = "a pkt-line of 65,530 bytes, over the 65,523 git reads";

// Rows of protocol v2.
const CAPABILITY = "a capability grove does not advertise";
const LS_UNKNOWN = "an argument ls-refs does not take";
const FETCH_UNKNOWN = "an argument grove does not take: deepen";
const TWO_COMMANDS = "two commands";
const FLUSH_ALONE = "a flush alone";
const V2_FORMAT = "another object format";
const SECOND_DELIM = "a second delim";
const V2_UNFLUSHED = "a request that ends without its flush";
const LS_SPACE = "an argument with a space at its end";
const FETCH_SPACE = "a fetch argument with a space at its start or end";
const COMMAND_SPACE = "a command with a space at its start or end";
const PREFIX_SPACE = "a ref-prefix with a space at its end";
const EMPTY_PREFIX = "an empty ref-prefix beside another";
const PREFIX_FF = "a ref-prefix that is not UTF-8, beside a ref named U+FFFD";
const FETCH_NUL = "a line with a NUL in it";
const LS_NUL = "an ls-refs argument with a NUL in it";
const COMMAND_NUL = "a command with a NUL in it";
const WANT_UPPER = "a want in uppercase";
const WANT_AFTER = "a want of 60,000 hex digits, a commit's id first";
const WANT_NOT_ID = "a want that is not an id";
const HAVE_UPPER = "a have in uppercase";
const HAVE_AFTER = "a have with bytes after its id";
const HAVE_NOT_ID = "a have that is not an id";
const RESPONSE_END = "a response end in the head";

// Rows of protocol v0.
const V0_SHALLOW = "v0: a shallow line among the wants";
const LATER_WANT = "v0: side-band asked for on a later want";
const NO_WANT = "v0: no want";
const V0_WANT_UPPER = "v0: a want in uppercase";
const V0_WANT_AFTER = "v0: a want with bytes after its id";
const V0_WANT_NOT_ID = "v0: a want that is not an id";
const WANTS_UNFLUSHED = "v0: wants that end without their flush";
const JS_TRIMS = "v0: a want line JavaScript trims and git does not";
const V0_WANT_NUL = "v0: a want line with a NUL in it";
const CAPABILITY_VALUE = "v0: a capability with a value, or after a tab";
const HAVES_UNFLUSHED = "v0: haves that end without a flush or done";
const NO_HAVE = "v0: a negotiation line that is no have";
const DONE_SPACE = "v0: done with a space at its start or end";
const DONE_NUL = "v0: done with a NUL in it";
const V0_HAVE_NOT_ID = "v0: a have that is not an id";
const V0_DELIM = "v0: a delim, which git reads as a flush";
const NOTHING_AFTER = "v0: wants and their flush, then nothing";
const AFTER_DONE = "v0: lines after done";

/**
 * Each row a reading of a request can reach, and what it lets differ, as its line of the table
 * says. Where the TypeScript reads a line the Rust stops before (a pkt-line too long, a push's
 * lines after a delim, a v0 negotiation's after done or after no want), they also charge
 * differently.
 */
export const ROWS = new Map<string, Allowed>([
  [SHALLOW_PUSH, { outcomes: TS_REFUSES }],
  [IDS_UPPER, { outcomes: TS_REFUSES }],
  [NAME_SPACE, { outcomes: TS_REFUSES }],
  [NAME_UNICODE, { outcomes: TS_REFUSES }],
  [PUSH_FORMAT, { outcomes: RUST_REFUSES }],
  [PUSH_UNFLUSHED, { outcomes: RUST_REFUSES }],
  // The TypeScript decodes 0xff as U+FFFD: another name, as bytes and as text.
  [NAME_NOT_UTF8, { fields: ["commands"] }],
  // The TypeScript reads the delim as a line, and the lines after it, to its flush.
  [PUSH_DELIM, { outcomes: TS_REFUSES, charges: true }],
  // The TypeScript reads and charges the long line; the Rust refuses it before counting it.
  [PKT_TOO_LONG, { outcomes: RUST_REFUSES, charges: true }],
  [CAPABILITY, { outcomes: RUST_REFUSES }],
  [LS_UNKNOWN, { outcomes: RUST_REFUSES }],
  [FETCH_UNKNOWN, { outcomes: RUST_REFUSES }],
  [TWO_COMMANDS, { outcomes: RUST_REFUSES }],
  [FLUSH_ALONE, { outcomes: TS_REFUSES }],
  [V2_FORMAT, { outcomes: RUST_REFUSES }],
  [SECOND_DELIM, { outcomes: RUST_REFUSES }],
  [V2_UNFLUSHED, { outcomes: RUST_REFUSES }],
  [LS_SPACE, { outcomes: RUST_REFUSES }],
  [FETCH_SPACE, { outcomes: RUST_REFUSES }],
  [COMMAND_SPACE, { outcomes: RUST_REFUSES }],
  [PREFIX_SPACE, { fields: ["prefixes"] }],
  [EMPTY_PREFIX, { fields: ["prefixes"] }],
  [PREFIX_FF, { fields: ["prefixes"] }],
  [FETCH_NUL, { fields: ["done", "thin-pack", "ofs-delta", "include-tag"] }],
  [LS_NUL, { fields: ["peel", "symrefs", "unborn", "prefixes"] }],
  [COMMAND_NUL, { outcomes: TS_REFUSES }],
  [WANT_UPPER, { fields: ["wants"], caseAlone: true }],
  [WANT_AFTER, { fields: ["wants"] }],
  [WANT_NOT_ID, { outcomes: RUST_REFUSES }],
  [HAVE_UPPER, { fields: ["haves"], caseAlone: true }],
  [HAVE_AFTER, { fields: ["haves"] }],
  [HAVE_NOT_ID, { outcomes: RUST_REFUSES }],
  [RESPONSE_END, { outcomes: RUST_REFUSES }],
  [V0_SHALLOW, { outcomes: RUST_REFUSES }],
  [LATER_WANT, { fields: ["ofs-delta", "framing"] }],
  // The TypeScript reads the negotiation after no want, and finds done there.
  [NO_WANT, { fields: ["negotiation"], charges: true }],
  [V0_WANT_UPPER, { fields: ["wants"], caseAlone: true }],
  [V0_WANT_AFTER, { fields: ["wants", "ofs-delta", "framing"] }],
  [V0_WANT_NOT_ID, { outcomes: RUST_REFUSES }],
  [WANTS_UNFLUSHED, { outcomes: RUST_REFUSES }],
  [JS_TRIMS, { outcomes: RUST_REFUSES, fields: ["ofs-delta", "framing"] }],
  [V0_WANT_NUL, { fields: ["wants", "ofs-delta", "framing"] }],
  [CAPABILITY_VALUE, { fields: ["ofs-delta", "framing"] }],
  [HAVES_UNFLUSHED, { outcomes: RUST_REFUSES }],
  [NO_HAVE, { outcomes: RUST_REFUSES }],
  [DONE_SPACE, { outcomes: RUST_REFUSES }],
  [DONE_NUL, { fields: ["negotiation"] }],
  [V0_HAVE_NOT_ID, { outcomes: RUST_REFUSES }],
  // The TypeScript reads the delim as a line among the wants, or the negotiation's, and reads on
  // to the next flush: other wants, no done, and other charges.
  // The Rust, as git, reads what follows it as the negotiation, and refuses a want there.
  [V0_DELIM, { outcomes: RUST_REFUSES, fields: ["wants", "negotiation"], charges: true }],
  // The TypeScript answers NAK, and refuses a packet cut short there.
  [NOTHING_AFTER, { outcomes: TS_REFUSES, fields: ["negotiation"] }],
  // The TypeScript reads the lines after done, to the next flush, and refuses what is no pkt-line.
  [AFTER_DONE, { outcomes: TS_REFUSES, charges: true }],
]);

/** The bytes JavaScript's trim takes off a line, of ODD's: git takes off one newline, and nothing else. */
const TRIMMED = new Set(["space", "tab", "CR", "newline", "vertical tab", "form feed", "U+00A0", "U+2028", "U+FEFF"]);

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

/** What a change made of a line's id, and whether it was the line's first id or its second. */
function id(change: string): { made: "case" | "after" | "space after" | "not" | "zero"; second: boolean } | undefined {
  const m = /^its (second )?id (.+)$/.exec(change);

  if (!m) return undefined;

  const how = m[2] ?? "";
  const made = how === "uppercase" || how === "half uppercase" ? "case" : how === "the zero id" ? "zero" : how === "a space and x after it" ? "space after" : ["a 41st digit", "an x after it", "a NUL after it", "0xff after it"].includes(how) ? "after" : "not";

  return { made, second: m[1] !== undefined };
}

const nul = (what: string) => what === "NUL" || what === "NUL and y";

/** The capabilities a change gave a line, if it did. */
function capabilities(change: string): string | undefined {
  const m = /^capabilities (".*")$/.exec(change);

  return m ? JSON.parse(m[1] ?? '""') : undefined;
}

/** A push's line both read as a command, and a shallow line the Rust reads and the TypeScript refuses. */
const PUSH_COMMANDS = [`${Z} ${C} refs/heads/z\n`, `${Z} ${C} refs/heads/z\0report-status\n`];
const SHALLOW_LINES = [`shallow ${C}\n`, `shallow ${C}junk\n`];

/** What follows a push's NUL that names another object format, as git's parse_feature_value finds it (PUSH_CAPABILITIES' others name sha1 first, none, or none at a word's start). */
const OTHER_FORMAT = new Set(["report-status object-format=sha256", "object-format=sha256", "object-format", " object-format=sha256", "\tobject-format=sha256", "object-format=sha256x", "object-format=SHA1"]);

/** The rows of a push. A change to the shallow push that leaves its shallow line first is judged against the push without it (`withoutShallowLine`), not named here. */
function pushRow(c: Changed): string | undefined {
  const o = odd(c.change);
  const p = put(c.change);
  const ids = id(c.change);
  const command = c.line === "command" || c.line === "next command";

  if (c.section === "pkt") {
    // The flush cut to 3 bytes or fewer: no flush. Cut further, a line cut short, which both refuse.
    if (c.change === "the last line dropped" || /^its last [1-4] bytes cut$/.test(c.change)) return PUSH_UNFLUSHED;

    if (/^line \d+, a flush, as 0002$/.test(c.change)) return PUSH_DELIM;

    // A line made long: the TypeScript reads it (a shallow line, and then refuses it), and charges it.
    if (/^line \d+ of 65,524 bytes$/.test(c.change)) return PKT_TOO_LONG;

    // Anything after the flush is the pack's; a length in uppercase both read.
    return undefined;
  }

  if (c.change === "a delim before it") return PUSH_DELIM;

  if (c.line === "shallow") {
    if (c.change === "swapped with the next" || c.change === "no newline") return SHALLOW_PUSH;

    if (p) return SHALLOW_LINES.includes(p.line) || (!p.place && PUSH_COMMANDS.includes(p.line)) ? SHALLOW_PUSH : undefined;

    // After its id the Rust reads nothing; before it, or inside it, the line is no shallow line.
    if (o) return o.where === "end" ? SHALLOW_PUSH : undefined;

    if (ids) return ids.made === "not" ? undefined : SHALLOW_PUSH;

    return undefined;
  }

  if (c.line === "flush") {
    if (c.change === "deleted") return PUSH_UNFLUSHED;

    if (p?.place) return PUSH_COMMANDS.includes(p.line) ? PUSH_UNFLUSHED : undefined;

    return p && SHALLOW_LINES.includes(p.line) ? SHALLOW_PUSH : undefined;
  }

  if (!command) return undefined;

  if (p) return SHALLOW_LINES.includes(p.line) ? SHALLOW_PUSH : undefined;

  if (c.change === "in uppercase") return IDS_UPPER;

  // Ids of either case; the zero id is the same in both.
  if (ids) return ids.made === "case" && (ids.second ? c.line === "command" : c.line === "next command") ? IDS_UPPER : undefined;

  const caps = capabilities(c.change);

  if (caps !== undefined) return OTHER_FORMAT.has(caps) ? PUSH_FORMAT : undefined;

  if (c.change === "named with 0xff") return NAME_NOT_UTF8;

  if (c.change.startsWith("named ")) {
    const name: string = JSON.parse(c.change.slice(6));

    if (/[\u00a0\u2028\u3000\ufeff]/u.test(name)) return NAME_UNICODE;

    return name === "" || /[ \t\r\n\v\f]/.test(name) ? NAME_SPACE : undefined;
  }

  // At the end of a line with no capabilities, a byte goes into the name; with them, into them.
  if (o?.where === "end" && !c.text.includes("\0")) {
    if (UNICODE_SPACE.has(o.what)) return NAME_UNICODE;

    if (TRIMMED.has(o.what)) return NAME_SPACE;

    return o.what === "0xff" ? NAME_NOT_UTF8 : undefined;
  }

  return undefined;
}

/** A v2 line put among a request's head, before its command or after it, before its object format or after it: how the head reads it. */
function inHead(line: string, beforeCommand: boolean, beforeSha1: boolean): string | undefined {
  if (line === "command=fetch\n" || line === "command=ls-refs\n") return TWO_COMMANDS;

  // Another command after the request's: the TypeScript reads the first. Before it, an unknown
  // command both refuse.
  if (line.startsWith("command=")) return beforeCommand ? undefined : TWO_COMMANDS;

  // git keeps the last object format named: sha256 before the head's sha1 is read.
  if (line === "object-format=sha256\n") return beforeSha1 ? undefined : V2_FORMAT;

  if (line === "object-format\n") return V2_FORMAT;

  if (line === "agent=x\n" || line === "agent\n" || line === "object-format=sha1\n") return undefined;

  return CAPABILITY;
}

/** A line put among an ls-refs' or a fetch's arguments: how the arguments read it. */
function inArguments(line: string, command: "ls-refs" | "fetch"): string | undefined {
  const taken = command === "ls-refs" ? ["peel\n", "symrefs\n", "unborn\n", "ref-prefix refs/heads/\n"] : ["done\n", "done", "thin-pack\n", "ofs-delta\n", "include-tag\n", "no-progress\n", `want ${C}\n`, `have ${H}\n`];

  if (taken.includes(line)) return undefined;

  if (command === "ls-refs" && line === "ref-prefix \n") return EMPTY_PREFIX;

  if (command === "fetch" && line.startsWith("want  ")) return WANT_NOT_ID;

  // A flush as a line's bytes, 0000, ends neither; 0001 is a line too.
  return command === "ls-refs" ? LS_UNKNOWN : FETCH_UNKNOWN;
}

/** The rows of protocol v2. */
function v2Row(c: Changed): string | undefined {
  const o = odd(c.change);
  const p = put(c.change);
  const ids = id(c.change);
  const command = c.base === "an ls-refs" ? "ls-refs" : "fetch";
  const unknown = command === "ls-refs" ? LS_UNKNOWN : FETCH_UNKNOWN;
  // The ls-refs and the done fetch name sha1 in their heads, at line 2.
  const sha1 = c.base !== "a fetch negotiating";

  if (c.change.endsWith("of 65,524 bytes")) return PKT_TOO_LONG;

  // A flush alone, which the Rust answers with nothing, as no request at all; the TypeScript refuses both.
  if (c.base === "the end") {
    if (c.section === "pkt") return /^line \d+, a flush, as 0002$/.test(c.change) ? undefined : FLUSH_ALONE;

    if (p) return p.place && (p.line === "command=fetch\n" || p.line === "command=ls-refs\n") ? V2_UNFLUSHED : undefined;

    return ["deleted", "twice", "a flush before it"].includes(c.change) ? FLUSH_ALONE : undefined;
  }

  if (c.section === "pkt") {
    if (/^(the last line dropped|its last [1-4] bytes cut|line \d+, a flush, as 0002)$/.test(c.change)) return V2_UNFLUSHED;

    if (/^line \d+, a delim, as 0002$/.test(c.change)) return RESPONSE_END;

    return undefined;
  }

  if (c.section === "head") {
    if (c.line === "command") {
      if (o && TRIMMED.has(o.what) && (o.where === "start" || o.where === "end")) return COMMAND_SPACE;

      if (o && nul(o.what) && o.where === "end") return COMMAND_NUL;

      if (c.change === "twice") return TWO_COMMANDS;

      if (c.change === "a flush before it") return FLUSH_ALONE;

      if (p?.place && p.line === "command=fetch\n" && command === "ls-refs") return FETCH_UNKNOWN;

      if (p?.place && p.line === "command=ls-refs\n" && command === "fetch") return LS_UNKNOWN;

      if (p && !p.place) return inHead(p.line, true, sha1);

      return undefined;
    }

    if (c.line === "capability" || c.line === "object-format") {
      const format = c.line === "object-format";

      if (o?.where === "start" || c.change === "in uppercase") return CAPABILITY;

      if (format && o && !(nul(o.what) && o.where === "end")) return V2_FORMAT;

      if (c.change === "a delim before it" || (format && c.change === "swapped with the next")) return unknown;

      // In the capability's place, before sha1; in the object format's, sha1 itself is gone.
      if (p) return inHead(p.line, false, !(format && p.place));

      return undefined;
    }

    // The delim between the head and the arguments, after the head's sha1.
    if (c.change === "deleted" || c.change === "swapped with the next") return CAPABILITY;

    if (c.change === "twice" || c.change === "a delim before it") return SECOND_DELIM;

    if (p?.place) return inHead(p.line, false, false) ?? CAPABILITY;

    if (p) return inHead(p.line, false, false);

    return undefined;
  }

  // An argument, or the flush that ends them.
  if (c.line === "flush") {
    if (c.change === "deleted" || p?.place) return V2_UNFLUSHED;

    if (c.change === "a delim before it") return SECOND_DELIM;

    if (p) return inArguments(p.line, command);

    return undefined;
  }

  if (c.change === "a delim before it") return SECOND_DELIM;

  if (p) return inArguments(p.line, command);

  if (c.change === "in uppercase") return unknown;

  const prefix = c.text.slice("ref-prefix ".length, -1);

  // A prefix of refs/heads/ and 0xff, which the TypeScript reads as the U+FFFD branch's.
  if (c.change === "a prefix with 0xff") return prefix === "refs/heads/" ? PREFIX_FF : undefined;

  if (c.change === "a prefix of U+FFFD" || c.change === "a prefix after two spaces") return undefined;

  if (c.change === "an empty prefix") return EMPTY_PREFIX;

  const want = c.line === "want";
  const have = c.line === "have";

  if (ids?.made === "case") return want ? WANT_UPPER : have ? HAVE_UPPER : undefined;

  if (ids?.made === "after" || ids?.made === "space after") return want ? WANT_AFTER : have ? HAVE_AFTER : undefined;

  if (ids?.made === "not") return want ? WANT_NOT_ID : have ? HAVE_NOT_ID : undefined;

  if (ids?.made === "zero") return undefined;

  const caps = capabilities(c.change);

  // What a v0 want's id may be followed by, after a v2 want's: the TypeScript reads it into the id.
  if (want && caps !== undefined) return caps === "" ? undefined : WANT_AFTER;

  if (o === undefined) return undefined;

  if (want || have) {
    if (o.where === "space") return want ? WANT_NOT_ID : HAVE_NOT_ID;

    if (o.where === "end" && !TRIMMED.has(o.what)) return want ? WANT_AFTER : HAVE_AFTER;

    if (o.where === "start") return TRIMMED.has(o.what) ? (command === "fetch" ? FETCH_SPACE : undefined) : unknown;

    return undefined;
  }

  if (c.line === "ref-prefix") {
    if (o.where === "end" && TRIMMED.has(o.what)) return PREFIX_SPACE;

    if (o.where === "end" && o.what === "0xff") return prefix === "refs/heads/" ? PREFIX_FF : undefined;

    if (nul(o.what) && o.where !== "start") return LS_NUL;

    if (o.where === "space" || (o.where === "end" && o.what === "x")) return undefined;
  }

  // git holds a line as a C string; the TypeScript, and the fetch's flags it reads, do not.
  if (nul(o.what) && o.where === "end") return command === "ls-refs" ? LS_NUL : c.text === "no-progress\n" ? undefined : FETCH_NUL;

  if (TRIMMED.has(o.what) && (o.where === "end" || o.where === "start")) return command === "ls-refs" ? LS_SPACE : FETCH_SPACE;

  return unknown;
}

/** What follows a v0 want's id that is read differently, on the first want (whose capabilities the TypeScript reads) and on a later one (whose, it does not). */
const FIRST_WANT_CAPABILITIES = new Map([
  [" side-band-64k=1", CAPABILITY_VALUE],
  [" side-band-64k\tofs-delta", CAPABILITY_VALUE],
  [" ofs-delta=x", CAPABILITY_VALUE],
  [" side-band-64k\0", V0_WANT_NUL],
]);

/** On a later want, after a first that asks for side-band-64k and ofs-delta: side-band alone the Rust reads as asked last. */
const LATER_WANT_CAPABILITIES = new Map([[" side-band", LATER_WANT]]);

/** A v0 want line's last word, if it is one of the capabilities both read. */
const lastCapability = (text: string) => ["side-band", "side-band-64k", "ofs-delta"].includes(text.replace(/\n$/, "").split(" ").at(-1) ?? "");

/** The rows of protocol v0. */
function v0Row(c: Changed): string | undefined {
  const o = odd(c.change);
  const p = put(c.change);
  const ids = id(c.change);
  // A fetch's done comes after its negotiation's flush: neither reads it, nor anything after it.
  const unread = c.base === "a fetch" && (c.line === "done" || c.line === "end" || (c.section === "pkt" && !/^line [0-4]\b/.test(c.change)));
  // The first want's capabilities: a clone's ask for side-band-64k and ofs-delta, a fetch's for side-band and ofs-delta.
  const firstAsks = c.base !== "a negotiation";

  if (unread) return undefined;

  if (c.change.endsWith("of 65,524 bytes")) return PKT_TOO_LONG;

  // A flush or a delim after a clone's done.
  if (c.line === "end" && c.change !== "the last line dropped") return c.base === "a clone" ? AFTER_DONE : undefined;

  if (c.section === "pkt") {
    // A flush as 0002 ends the section as the flush did; the TypeScript reads it as a line, and
    // reads on, to a done (a clone's, a fetch's) it would not have read. A negotiation has none.
    if (/^line \d+, a flush, as 0002$/.test(c.change)) return c.base === "a negotiation" ? undefined : V0_DELIM;

    // A clone's done cut short, or dropped: a negotiation of nothing.
    if (c.base === "a clone") return /^(the last line dropped|its last \d bytes cut)$/.test(c.change) ? NOTHING_AFTER : c.change === "a length of 3 after it" ? AFTER_DONE : undefined;

    // A negotiation's flush cut short or dropped; cut further, its one have cut short, which is no
    // negotiation to git and the Rust.
    if (/^(the last line dropped|its last [1-4] bytes cut)$/.test(c.change)) return HAVES_UNFLUSHED;

    return /^its last [5-6] bytes cut$/.test(c.change) ? NOTHING_AFTER : undefined;
  }

  if (c.change === "a delim before it") return V0_DELIM;

  if (c.section === "wants") {
    const first = c.line === "first want";

    if (c.line === "flush") {
      if (c.change === "deleted" || p?.place) return c.base === "a clone" ? WANTS_UNFLUSHED : V0_SHALLOW;

      if (c.change === "swapped with the next") return V0_SHALLOW;

      if (p) return p.line.startsWith("want ") && !p.line.startsWith("want  ") ? undefined : p.line.startsWith("want  ") ? V0_WANT_NOT_ID : V0_SHALLOW;

      return undefined;
    }

    if (c.change === "deleted" || c.change === "swapped with the next") {
      if (!first) return c.change === "swapped with the next" ? NO_HAVE : undefined;

      return c.base === "a clone" ? (c.change === "swapped with the next" ? LATER_WANT : undefined) : NO_WANT;
    }

    if (c.change === "a flush before it") return first ? NO_WANT : NO_HAVE;

    if (c.change === "in uppercase") return V0_SHALLOW;

    if (p) {
      if (p.line.startsWith("want  ")) return V0_WANT_NOT_ID;

      if (!p.line.startsWith("want ")) return V0_SHALLOW;

      // A want before the first, whose capabilities the TypeScript then does not read.
      return first && !p.place && firstAsks ? LATER_WANT : undefined;
    }

    if (ids?.made === "case") return V0_WANT_UPPER;

    if (ids?.made === "not") return V0_WANT_NOT_ID;

    if (ids?.made === "after") return c.change.endsWith("a NUL after it") ? V0_WANT_NUL : V0_WANT_AFTER;

    if (ids !== undefined) return undefined;

    const caps = capabilities(c.change);

    if (caps !== undefined) {
      if (caps !== "" && !caps.startsWith(" ")) return V0_WANT_AFTER;

      return (first ? FIRST_WANT_CAPABILITIES : LATER_WANT_CAPABILITIES).get(caps);
    }

    if (o === undefined) return undefined;

    if (o.where === "start") return TRIMMED.has(o.what) ? JS_TRIMS : V0_SHALLOW;

    if (o.where === "space") return V0_WANT_NOT_ID;

    if (o.where !== "end") return undefined;

    // At the end of a want of no capabilities, a byte after its id; of some, after the last.
    const bare = !c.text.includes(" ", 5);

    if (nul(o.what)) return bare || lastCapability(c.text) ? V0_WANT_NUL : undefined;

    if (TRIMMED.has(o.what) && !["space", "tab", "CR", "newline"].includes(o.what)) return !bare && lastCapability(c.text) ? JS_TRIMS : undefined;

    return bare && !TRIMMED.has(o.what) ? V0_WANT_AFTER : undefined;
  }

  // The negotiation: done ends it, and what follows done only the TypeScript reads.
  const done = p !== undefined && (p.line === "done\n" || p.line === "done");

  if (c.line === "flush") {
    if (c.change === "swapped with the next") return c.base === "a fetch" ? AFTER_DONE : undefined;

    if (c.change === "deleted") return c.base === "a negotiation" ? HAVES_UNFLUSHED : undefined;

    // In the flush's place: done, then a fetch's own done; or a have, and the end of a negotiation.
    if (p?.place && done) return c.base === "a fetch" ? AFTER_DONE : undefined;

    if (p?.place) return p.line.startsWith("have ") ? (c.base === "a negotiation" ? HAVES_UNFLUSHED : undefined) : NO_HAVE;

    if (p) return done ? AFTER_DONE : p.line.startsWith("have ") ? undefined : NO_HAVE;

    return undefined;
  }

  if (c.line === "done") {
    if (c.change === "deleted") return NOTHING_AFTER;

    if (c.change === "twice") return AFTER_DONE;

    if (p) {
      if (done) return p.place ? undefined : AFTER_DONE;

      // In done's place a have: haves, then the end.
      return p.line.startsWith("have ") ? (p.place ? HAVES_UNFLUSHED : undefined) : NO_HAVE;
    }

    if (c.change === "in uppercase") return NO_HAVE;

    if (o === undefined) return undefined;

    if (TRIMMED.has(o.what) && (o.where === "end" || o.where === "start")) return DONE_SPACE;

    if (nul(o.what) && o.where === "end") return DONE_NUL;

    return NO_HAVE;
  }

  // A have.
  if (c.change === "deleted" || c.change === "twice" || c.change === "swapped with the next" || c.change === "a flush before it") return undefined;

  if (p) return done ? AFTER_DONE : p.line.startsWith("have ") ? undefined : NO_HAVE;

  if (c.change === "in uppercase") return NO_HAVE;

  if (ids?.made === "not") return V0_HAVE_NOT_ID;

  if (ids !== undefined || o === undefined) return undefined;

  return o.where === "space" ? V0_HAVE_NOT_ID : o.where === "start" ? NO_HAVE : undefined;
}

/** The row of the table of differences a request the two read differently belongs to, by the change made to it; undefined if none does. */
export function rowOf(c: Changed): string | undefined {
  if (c.kind === "push") return pushRow(c);

  return c.kind === "v2" ? v2Row(c) : v0Row(c);
}

/** The shallow push's shallow line, as a pkt-line. */
const SHALLOW_PKT = encoded([data(SHALLOW, "shallow", "push")]);

/**
 * A change to the shallow push that leaves its shallow line first, as the push without that line:
 * the Rust checks the line and skips it, and must read the rest as it reads it alone, the line
 * counted beside it; the TypeScript refuses it. Undefined for any other request.
 */
export function withoutShallowLine(c: Changed): Buffer | undefined {
  return c.kind === "push" && c.base === "a shallow push" && c.body.subarray(0, SHALLOW_PKT.length).equals(SHALLOW_PKT) ? c.body.subarray(SHALLOW_PKT.length) : undefined;
}
