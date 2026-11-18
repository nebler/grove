// Git's smart HTTP protocol, for any host: fetch over protocol v2 (and v0/v1 for old clients),
// push over v1, which is all git uses for push. Every step calls a public Repository method,
// passing the request's one meter, so a request is metered as one however many methods it calls.
// Each method holds its own share of the lock, so a gc can run between two of them (`have` and
// `send`, `refs` and a tag's `peel`). That is safe: `send` refuses a want no ref reaches under its
// own share, a common commit gc deleted meanwhile only makes the pack larger, and a tag deleted
// meanwhile only drops its peeled line.
//
// A fetch (`git clone`, `git fetch`):
//   1. GET info/refs?service=git-upload-pack: the advertisement. Under v2 it lists capabilities
//      only; under v0/v1 every ref too.
//   2. POST git-upload-pack. Under v2, `command=ls-refs` lists the refs; `command=fetch` names
//      the wants and haves. `repo.have` finds the haves we share, `repo.send` plans the pack
//      (select.ts chooses the objects, send.ts writes the pack) and the pack streams back.
//      Under v0/v1 there is no negotiation: the whole history the wants reach is sent.
// A push (`git push`):
//   1. GET info/refs?service=git-receive-pack: every ref, and our capabilities.
//   2. POST git-receive-pack: the ref commands, then the pack. `repo.receive` stores the pack
//      and moves the refs (receive.ts); the answer is git's report-status.
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { ZERO } from "./format/objects.js";
import { InputError, LimitError } from "./errors.js";
import { DELIM, FLUSH, pkt, readPktLines, sideband } from "./format/pktline.js";
import { type Meter, fetchMeter, pushMeter } from "./meter.js";
import { type ReceiveResult, refused, tooLargePush } from "./receive.js";
import { type RefMove, oidOrNull } from "./refs.js";
import type { Repository } from "./repository.js";
import type { PackStream, SendOptions } from "./send.js";
import { fullRef } from "./storage.js";

const AGENT = "agent=grove/0.1";

/** The most a fetch's body may hold: its wants and haves, a few MiB even for a repository with many refs. */
export const NEGOTIATION_BYTES = 8 << 20;

/** What the caller's token allows; the host checked it. */
export interface Access {
  read: boolean;
  write: boolean;
}

export interface GitHttpResult {
  response: Response;
  /** Set for a push: what it stored and moved, for the host to broadcast and to gc after. */
  push?: ReceiveResult;
}

type Service = "git-upload-pack" | "git-receive-pack";

function serviceOf(url: URL): { service: Service; advertisement: boolean } | null {
  const advertisement = url.pathname.endsWith("/info/refs");
  const name = advertisement ? url.searchParams.get("service") : url.pathname.slice(url.pathname.lastIndexOf("/") + 1);

  if (name !== "git-upload-pack" && name !== "git-receive-pack") return null;

  return { service: name, advertisement };
}

/** Answers one git request: `…/info/refs?service=…`, `…/git-upload-pack` or `…/git-receive-pack`. */
export async function gitHttp(repo: Repository, request: Request, access: Access): Promise<GitHttpResult> {
  const found = serviceOf(new URL(request.url));

  if (!found) return { response: text("not found", 404) };

  const { service, advertisement } = found;

  if (request.method !== (advertisement ? "GET" : "POST")) return { response: text("method not allowed", 405) };

  if (!access.read) return { response: text("authentication required", 401, { "www-authenticate": 'Basic realm="grove"' }) };

  const { readOnly, defaultBranch } = await repo.settings();

  if (service === "git-receive-pack" && (readOnly || !access.write)) {
    return { response: text(readOnly ? "repository is read-only" : "token is read-only", 403) };
  }

  const v2 = (request.headers.get("git-protocol") ?? "").includes("version=2");

  try {
    if (advertisement) return { response: await advertisementOf(repo, service, defaultBranch, v2) };

    return service === "git-receive-pack" ? await receivePack(repo, request) : await fetchPack(repo, request, defaultBranch, v2);
  } catch (e) {
    // A body that isn't gzip, or a malformed pkt-line in a push's commands: the caller's fault.
    if (e instanceof InputError) return { response: text(e.message, 400) };

    // More refs than one request may read: the advertisement reads them all before it sends a byte.
    if (e instanceof LimitError) return { response: text(e.message, 413) };

    throw e;
  }
}

// The advertisement.

/**
 * The refs, read with a fetch's allowance for either service. Protocol v2's lists none: ls-refs
 * does. A fetch's lists each annotated tag's peeled object too, as git's upload-pack does.
 */
async function advertisementOf(repo: Repository, service: Service, defaultBranch: string, v2: boolean): Promise<Response> {
  const meter = fetchMeter();
  const refs = v2 && service === "git-upload-pack" ? new Map<string, string>() : await repo.refs(meter);
  const peeled = new Map<string, string>();

  if (service === "git-upload-pack") {
    for (const [n, o] of refs) {
      const p = n.startsWith("refs/tags/") ? await repo.peel(o, meter) : null;

      if (p !== null) peeled.set(n, p);
    }
  }

  return new Response(new Uint8Array(advertise(service, refs, peeled, defaultBranch, v2)), {
    headers: { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" },
  });
}

function advertise(service: Service, refs: Map<string, string>, peeled: Map<string, string>, defaultBranch: string, v2: boolean): Buffer {
  const head = [pkt(`# service=${service}\n`), FLUSH];

  if (v2 && service === "git-upload-pack") {
    const caps = ["version 2", AGENT, "ls-refs=unborn", "fetch", "object-format=sha1"];

    return Buffer.concat([...head, ...caps.map((c) => pkt(`${c}\n`)), FLUSH]);
  }

  const caps = service === "git-upload-pack"
    ? `side-band-64k ofs-delta no-progress symref=HEAD:${fullRef(defaultBranch)} ${AGENT}`
    : `report-status delete-refs ofs-delta ${AGENT}`;

  const all: [string, string][] = [];
  const h = refs.get(fullRef(defaultBranch));

  if (service === "git-upload-pack" && h) all.push(["HEAD", h]);

  for (const [n, o] of refs) {
    all.push([n, o]);

    const p = peeled.get(n);

    if (p !== undefined) all.push([`${n}^{}`, p]);
  }

  // The capabilities ride on the first line; with no ref, on git's placeholder line.
  const lines = all.length === 0 ? [`${ZERO} capabilities^{}\0${caps}\n`] : all.map(([n, o], i) => (i === 0 ? `${o} ${n}\0${caps}\n` : `${o} ${n}\n`));

  return Buffer.concat([...head, ...lines.map((l) => pkt(l)), FLUSH]);
}

// Reading a request's body.

interface Body {
  body: Buffer;
  tooLarge: boolean;
}

/**
 * Reads a request body, holding at most `max` bytes of it, compressed or gunzipped. A push's
 * plain body over `max` is read on and dropped (`drain`) up to twice the limit, so that git gets
 * our refusal and reports it instead of a broken connection. Past that, or for a fetch, the rest
 * is left unread and the host closes the connection.
 */
async function readBody(req: Request, max: number, drain: boolean): Promise<Body> {
  if (req.headers.get("content-encoding") === "gzip") return gunzipBody(req, max);

  const parts: Buffer[] = [];
  let n = 0;
  let tooLarge = false;

  for await (const chunk of req.body ?? []) {
    n += chunk.length;

    // What fits is kept even when the body is too large: a push's commands come first, so the
    // refusal can still name its refs.
    if (!tooLarge) {
      const fit = Math.min(chunk.length, max - (n - chunk.length));

      parts.push(Buffer.from(chunk.subarray(0, fit)));
      tooLarge = fit < chunk.length;
    }

    if (tooLarge && (!drain || n > 2 * max)) break;
  }

  return { body: Buffer.concat(parts), tooLarge };
}

/** A gzipped body, gunzipped as it streams: both its compressed bytes and what they make must stay within `max`. */
async function gunzipBody(req: Request, max: number): Promise<Body> {
  const parts: Buffer[] = [];
  let wire = 0;
  let out = 0;

  if (!req.body) throw new InputError("the body isn't gzip: it is empty");

  try {
    await pipeline(
      req.body,
      async function* (src: AsyncIterable<Uint8Array>) {
        for await (const c of src) {
          wire += c.length;

          if (wire > max) throw new LimitError("compressed body over the limit");

          yield c;
        }
      },
      createGunzip(),
      async (gunzipped: AsyncIterable<Buffer>) => {
        for await (const c of gunzipped) {
          out += c.length;

          if (out > max) throw new LimitError("body over the limit");

          parts.push(c);
        }
      },
    );
  } catch (e) {
    if (e instanceof LimitError) return { body: Buffer.alloc(0), tooLarge: true };

    throw new InputError(`the body isn't gzip: ${e instanceof Error ? e.message : String(e)}`);
  }

  return { body: Buffer.concat(parts), tooLarge: false };
}

// Fetch.

async function fetchPack(repo: Repository, request: Request, defaultBranch: string, v2: boolean): Promise<GitHttpResult> {
  const { body, tooLarge } = await readBody(request, NEGOTIATION_BYTES, false);

  if (tooLarge) return { response: text(`request is over ${NEGOTIATION_BYTES >> 20} MiB`, 413) };

  return { response: await uploadPack(repo, body, defaultBranch, v2, fetchMeter()) };
}

/** A fetch: protocol v2's `ls-refs` or `fetch`, or v0/v1's wants and done. A want no ref reaches gets git's ERR line. */
export async function uploadPack(repo: Repository, body: Buffer, defaultBranch: string, v2: boolean, meter: Meter): Promise<Response> {
  try {
    return await (v2 ? uploadPackV2(repo, body, defaultBranch, meter) : uploadPackV1(repo, body, meter));
  } catch (e) {
    // The message may echo what the client sent: a short prefix of it is enough.
    if (e instanceof InputError || e instanceof LimitError) return bytes(pkt(`ERR upload-pack: ${e.message.slice(0, 1000)}\n`), UPLOAD_RESULT);

    throw e;
  }
}

/** The values of the lines that start with `prefix`. */
const prefixed = (lines: string[], prefix: string) => lines.flatMap((l) => (l.startsWith(prefix) ? [l.slice(prefix.length)] : []));

/** Protocol v2: `command=ls-refs` or `command=fetch`. */
async function uploadPackV2(repo: Repository, body: Buffer, defaultBranch: string, meter: Meter): Promise<Response> {
  const { lines } = readPktLines(body, 0, meter);
  const i = lines.indexOf(DELIM);
  const head = (i < 0 ? lines : lines.slice(0, i)).map((l) => l.toString("utf8").trim());
  const args = (i < 0 ? [] : lines.slice(i + 1)).map((l) => l.toString("utf8").trim());
  const command = prefixed(head, "command=")[0];

  if (command === "ls-refs") return lsRefs(repo, args, defaultBranch, meter);

  if (command !== "fetch") return text(`unknown command ${command?.slice(0, 100)}`, 400);

  const wants = prefixed(args, "want ");
  const common = await repo.have(prefixed(args, "have "), meter);

  // The client is done negotiating: the pack follows at once.
  if (args.includes("done")) return streamResponse(pkt("packfile\n"), await repo.send(wants, common, sendOptions(args), meter), SIDE_BAND_64K);

  const acks = [pkt("acknowledgments\n"), ...(common.length ? common.map((o) => pkt(`ACK ${o}\n`)) : [pkt("NAK\n")])];

  // Nothing in common yet: the client sends more haves in its next request.
  if (common.length === 0) return bytes(Buffer.concat([...acks, FLUSH]), UPLOAD_RESULT);

  const pack = await repo.send(wants, common, sendOptions(args), meter);

  return streamResponse(Buffer.concat([...acks, pkt("ready\n"), DELIM, pkt("packfile\n")]), pack, SIDE_BAND_64K);
}

const sendOptions = (args: string[]): SendOptions => ({
  ofs: args.includes("ofs-delta"),
  thin: args.includes("thin-pack"),
  includeTag: args.includes("include-tag"),
});

/** `ls-refs`: the refs, HEAD as a symref, and peeled tags if asked. */
async function lsRefs(repo: Repository, args: string[], defaultBranch: string, meter: Meter): Promise<Response> {
  const refs = await repo.refs(meter);
  const wanted = prefixMatcher(prefixed(args, "ref-prefix "));
  const target = fullRef(defaultBranch);
  const out: string[] = [];

  if (wanted("HEAD")) {
    const h = refs.get(target);
    const sym = args.includes("symrefs") ? ` symref-target:${target}` : "";

    if (h) out.push(`${h} HEAD${sym}`);
    else if (args.includes("unborn")) out.push(`unborn HEAD symref-target:${target}`);
  }

  const peel = args.includes("peel");

  for (const [n, o] of refs) {
    if (!wanted(n)) continue;

    const peeled = peel && n.startsWith("refs/tags/") ? await repo.peel(o, meter) : null;

    out.push(`${o} ${n}${peeled ? ` peeled:${peeled}` : ""}`);
  }

  return bytes(Buffer.concat([...out.map((l) => pkt(`${l}\n`)), FLUSH]), UPLOAD_RESULT);
}

// From this many prefixes on, git ignores them and sends every ref (ls-refs.c's TOO_MANY_PREFIXES).
const TOO_MANY_PREFIXES = 65536;

/**
 * Whether a name starts with one of `prefixes`, in O(log n) a name. Keep only the prefixes no
 * other prefix starts; then the only one that can start a name is the greatest one not after it
 * in sort order, since any string that sorts between a prefix and a name it starts also starts
 * with that prefix.
 */
function prefixMatcher(prefixes: string[]): (name: string) => boolean {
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

/** Protocol v0/v1 (old clients): no negotiation, so the whole history the wants reach is sent. */
async function uploadPackV1(repo: Repository, body: Buffer, meter: Meter): Promise<Response> {
  const first = readPktLines(body, 0, meter);
  const said = first.lines.map((l) => l.toString("utf8").trim());
  const wants = prefixed(said, "want ").flatMap((s) => s.split(" ").slice(0, 1));
  // The haves after the wants' flush are read only to find "done", and otherwise ignored.
  const rest = readPktLines(body, first.end, meter);

  if (!rest.lines.some((l) => l.toString("latin1").trim() === "done")) return bytes(pkt("NAK\n"), UPLOAD_RESULT);

  // The client's capabilities follow its first want. We don't advertise thin-pack under v1.
  const caps = said[0]?.split(" ").slice(2) ?? [];

  return streamResponse(pkt("NAK\n"), await repo.send(wants, [], { ofs: caps.includes("ofs-delta"), thin: false }, meter), framingOf(caps));
}

/** How the pack travels: in side-band packets of at most `packet` bytes (band 1), or raw for a v0/v1 client that asked for no side-band. */
type Framing = { packet: number } | "raw";

const SIDE_BAND_64K = { packet: 65520 };

/** Under v0/v1 the client chooses: side-band-64k, side-band (packets of 1000 bytes), or neither. */
function framingOf(caps: string[]): Framing {
  if (caps.includes("side-band-64k")) return SIDE_BAND_64K;

  return caps.includes("side-band") ? { packet: 1000 } : "raw";
}

/** The pack in side-band packets, gathered 1 MiB at a time, then a flush. */
async function* sidebandPack(pack: PackStream, packet: number): AsyncGenerator<Buffer> {
  let buf: Buffer[] = [];
  let size = 0;

  for await (const chunk of pack.chunks) {
    buf.push(chunk);
    size += chunk.length;

    if (size >= 1 << 20) {
      yield* sideband(1, Buffer.concat(buf), packet);
      buf = [];
      size = 0;
    }
  }

  if (size) yield* sideband(1, Buffer.concat(buf), packet);

  yield FLUSH;
}

/** `before`, then the pack, read only as the client reads; a client that goes away ends the pack (and frees its share of the lock). */
function streamResponse(before: Buffer, pack: PackStream, framing: Framing): Response {
  const parts = framing === "raw" ? pack.chunks : sidebandPack(pack, framing.packet);
  let started = false;

  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (!started) {
        started = true;
        ctl.enqueue(before);

        return;
      }

      const { value, done } = await parts.next();

      if (done) ctl.close();
      else ctl.enqueue(value);
    },
    async cancel() {
      await parts.return(undefined);
    },
  });

  return new Response(body, { headers: { "content-type": UPLOAD_RESULT } });
}

// Push.

async function receivePack(repo: Repository, request: Request): Promise<GitHttpResult> {
  const meter = pushMeter();
  const { body, tooLarge } = await readBody(request, repo.limits.maxPushBytes, true);
  let commands;

  try {
    commands = readPktLines(body, 0, meter, repo.limits.maxRefBytes);
  } catch (e) {
    if (!(e instanceof LimitError)) throw e;

    // Refused with git's unpack line alone: the commands past the limit were never read, so no ref is named.
    return { response: report(refused([], e.message, e.message)), push: refused([], e.message, e.message) };
  }

  const moves = parseMoves(commands.lines);
  const push = tooLarge ? tooLargePush(moves, repo.limits.maxPushBytes) : await repo.receive(body.subarray(commands.end), moves, meter);

  return { response: report(push), push };
}

/** A push's commands, `old new name`; anything else is git's "protocol error". */
function parseMoves(lines: Buffer[]): RefMove[] {
  return lines.map((l) => {
    // The first command carries the client's capabilities after a NUL.
    const command = l.toString("utf8").replace(/\n$/, "").split("\0")[0] ?? "";
    const m = /^([0-9a-f]{40}) ([0-9a-f]{40}) (\S+)$/.exec(command);

    if (!m) throw new InputError(`protocol error: expected old/new/ref, got ${JSON.stringify(command.slice(0, 100))}`);

    return { name: m[3] ?? "", expect: oidOrNull(m[1] ?? ZERO), to: oidOrNull(m[2] ?? ZERO) };
  });
}

/** git's report-status: the unpack line, then `ok` or `ng` for each ref. */
function report(r: ReceiveResult): Response {
  const status = [`unpack ${r.unpack}\n`, ...r.results.map((x) => (x.ok ? `ok ${x.name}\n` : `ng ${x.name} ${x.reason}\n`))];

  return bytes(Buffer.concat([...status.map((s) => pkt(s)), FLUSH]), RECEIVE_RESULT);
}

// Responses.

const UPLOAD_RESULT = "application/x-git-upload-pack-result";
const RECEIVE_RESULT = "application/x-git-receive-pack-result";

/** A Response with a Buffer body (Response's types want an ArrayBuffer-backed view). */
const bytes = (b: Buffer, type: string) => new Response(new Uint8Array(b), { headers: { "content-type": type } });

const text = (body: string, status: number, headers: Record<string, string> = {}) => new Response(`${body}\n`, { status, headers });
