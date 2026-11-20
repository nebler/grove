// What a client asks for and what the server says it can do, in the TypeScript: a push's
// commands, a fetch's request under protocol v2 and v0/v1, and the advertisement. Moved here from
// git-http.ts as they were, so that the switch runs them beside the Rust's (crates/format's
// request.rs); git-http.ts acts on what either returns. Each reads the request's pkt-lines with
// pktline.ts, charging the request's meter as it reads.
import { InputError } from "../errors.js";
import type { Meter } from "../meter.js";
import { ZERO } from "./objects.js";
import { DELIM, FLUSH, pkt, readPktLines } from "./pktline.js";

/** One command of a push: move the ref from `old` to `new` (null: no ref). `text` is the name as the store keys it, null if it is not UTF-8. */
export interface PushCommand {
  old: string | null;
  new: string | null;
  name: Uint8Array;
  text: string | null;
}

/** A push's commands, what follows the first one's NUL, and where the pack begins. */
export interface Push {
  commands: PushCommand[];
  capabilities: Uint8Array;
  end: number;
}

/** Which refs an ls-refs asks for: one answer for each of `names`, in their order. */
export interface RefPrefixes {
  wanted(names: string[]): boolean[];
}

/** A protocol v2 request. */
export type FetchV2 =
  | { command: "ls-refs"; peel: boolean; symrefs: boolean; unborn: boolean; prefixes: RefPrefixes }
  | { command: "fetch"; wants: string[]; haves: string[]; done: boolean; ofsDelta: boolean; thinPack: boolean; includeTag: boolean }
  | { command: "end" };

/** How the pack travels: in side-band packets of at most `packet` bytes (band 1), or raw for a v0/v1 client that asked for no side-band. */
export type Framing = { packet: number } | "raw";

/**
 * A protocol v0/v1 fetch: its wants, how its negotiation ended, and how it wants the pack. The
 * negotiation is `done`, answered with the pack; `pending`, answered with a NAK; or `absent`, none
 * at all, answered with nothing, as git answers it (the Rust's reading alone finds none).
 */
export interface FetchV1 {
  wants: string[];
  negotiation: "done" | "pending" | "absent";
  ofsDelta: boolean;
  framing: Framing;
}

/** A ref as the server advertises it: an annotated tag's `peeled` is the object its chain of tags ends at. */
export interface AdvertisedRef {
  name: string;
  id: string;
  peeled: string | null;
}

/** HEAD: the full name of the ref it points to, and that ref's object if it exists. */
export interface Head {
  target: string;
  id: string | null;
}

export type Service = "git-upload-pack" | "git-receive-pack";

/** git's "0000…" for a missing ref, as null. */
const oidOrNull = (oid: string) => (oid === ZERO ? null : oid);

/** A push's commands, `old new name`; anything else is git's "protocol error". */
export function readPush(body: Buffer, meter: Meter, maxRefBytes: number): Push {
  const { lines, end } = readPktLines(body, 0, meter, maxRefBytes);
  let capabilities: Uint8Array = Buffer.alloc(0);

  const commands = lines.map((l, i): PushCommand => {
    // The first command carries the client's capabilities after a NUL.
    const [command = "", caps = ""] = l.toString("utf8").replace(/\n$/, "").split("\0");
    const m = /^([0-9a-f]{40}) ([0-9a-f]{40}) (\S+)$/.exec(command);

    if (!m) throw new InputError(`protocol error: expected old/new/ref, got ${JSON.stringify(command.slice(0, 100))}`);

    if (i === 0) capabilities = Buffer.from(caps);

    const name = m[3] ?? "";

    return { old: oidOrNull(m[1] ?? ZERO), new: oidOrNull(m[2] ?? ZERO), name: Buffer.from(name), text: name };
  });

  return { commands, capabilities, end };
}

/** The values of the lines that start with `prefix`. */
const prefixed = (lines: string[], prefix: string) => lines.flatMap((l) => (l.startsWith(prefix) ? [l.slice(prefix.length)] : []));

/**
 * Protocol v2: `command=ls-refs` or `command=fetch`. Any other command, or none, is an InputError
 * with the code `request.unknown_command`, which git-http.ts answers with a 400.
 */
export function readFetchV2(body: Buffer, meter: Meter): FetchV2 {
  const { lines } = readPktLines(body, 0, meter);
  const i = lines.indexOf(DELIM);
  const head = (i < 0 ? lines : lines.slice(0, i)).map((l) => l.toString("utf8").trim());
  const args = (i < 0 ? [] : lines.slice(i + 1)).map((l) => l.toString("utf8").trim());
  const command = prefixed(head, "command=")[0];

  if (command === "ls-refs") {
    const wanted = prefixMatcher(prefixed(args, "ref-prefix "));

    return { command, peel: args.includes("peel"), symrefs: args.includes("symrefs"), unborn: args.includes("unborn"), prefixes: { wanted: (names) => names.map(wanted) } };
  }

  if (command !== "fetch") throw Object.assign(new InputError(`unknown command ${command?.slice(0, 100)}`), { code: "request.unknown_command" });

  return {
    command,
    wants: prefixed(args, "want "),
    haves: prefixed(args, "have "),
    done: args.includes("done"),
    ofsDelta: args.includes("ofs-delta"),
    thinPack: args.includes("thin-pack"),
    includeTag: args.includes("include-tag"),
  };
}

// From this many prefixes on, git ignores them and sends every ref (ls-refs.c's TOO_MANY_PREFIXES).
const TOO_MANY_PREFIXES = 65536;

/**
 * Whether a name starts with one of `prefixes`, in O(log n) a name. Keep only the prefixes no
 * other prefix starts; then the only one that can start a name is the greatest one not after it
 * in sort order, since any string that sorts between a prefix and a name it starts also starts
 * with that prefix.
 */
export function prefixMatcher(prefixes: string[]): (name: string) => boolean {
  if (prefixes.length === 0 || prefixes.length >= TOO_MANY_PREFIXES) return () => true;

  const kept: string[] = [];

  for (const p of prefixes.toSorted()) {
    const last = kept.at(-1);

    if (last === undefined || !p.startsWith(last)) kept.push(p);
  }

  return (name) => {
    let [lo, hi] = [0, kept.length];

    while (lo < hi) {
      const mid = (lo + hi) >> 1;

      if ((kept[mid] ?? "") <= name) lo = mid + 1;
      else hi = mid;
    }

    return lo > 0 && name.startsWith(kept[lo - 1] ?? "");
  };
}

/** Protocol v0/v1 (old clients): the wants, then whether the haves after the wants' flush say done; they are otherwise ignored. */
export function readFetchV1(body: Buffer, meter: Meter): FetchV1 {
  const first = readPktLines(body, 0, meter);
  const said = first.lines.map((l) => l.toString("utf8").trim());
  const wants = prefixed(said, "want ").flatMap((s) => s.split(" ").slice(0, 1));
  const rest = readPktLines(body, first.end, meter);
  const done = rest.lines.some((l) => l.toString("latin1").trim() === "done");
  // The client's capabilities follow its first want. We don't advertise thin-pack under v1.
  const caps = said[0]?.split(" ").slice(2) ?? [];

  return { wants, negotiation: done ? "done" : "pending", ofsDelta: caps.includes("ofs-delta"), framing: framingOf(caps) };
}

/** Under v0/v1 the client chooses: side-band-64k, side-band (packets of 1000 bytes), or neither. */
function framingOf(caps: string[]): Framing {
  if (caps.includes("side-band-64k")) return { packet: 65520 };

  return caps.includes("side-band") ? { packet: 1000 } : "raw";
}

const AGENT = "agent=grove/0.1";

/**
 * What the server answers `GET info/refs?service=…`. Protocol v2's fetch lists capabilities only:
 * ls-refs lists the refs. Otherwise every ref, a fetch's HEAD first and each tag's peeled object
 * after it.
 */
export function advertisement(service: Service, refs: AdvertisedRef[], head: Head, v2: boolean): Buffer {
  const start = [pkt(`# service=${service}\n`), FLUSH];

  if (v2 && service === "git-upload-pack") {
    const caps = ["version 2", AGENT, "ls-refs=unborn", "fetch", "object-format=sha1"];

    return Buffer.concat([...start, ...caps.map((c) => pkt(`${c}\n`)), FLUSH]);
  }

  const caps = service === "git-upload-pack"
    ? `side-band-64k ofs-delta no-progress symref=HEAD:${head.target} ${AGENT}`
    : `report-status delete-refs ofs-delta ${AGENT}`;

  const all: [string, string][] = [];

  if (service === "git-upload-pack" && head.id !== null) all.push(["HEAD", head.id]);

  for (const r of refs) {
    all.push([r.name, r.id]);

    if (service === "git-upload-pack" && r.peeled !== null) all.push([`${r.name}^{}`, r.peeled]);
  }

  // The capabilities ride on the first line; with no ref, on git's placeholder line.
  const lines = all.length === 0 ? [`${ZERO} capabilities^{}\0${caps}\n`] : all.map(([n, o], i) => (i === 0 ? `${o} ${n}\0${caps}\n` : `${o} ${n}\n`));

  return Buffer.concat([...start, ...lines.map((l) => pkt(l)), FLUSH]);
}
