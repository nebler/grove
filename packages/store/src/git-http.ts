// Git's smart HTTP protocol, for any host: fetch over protocol v2 (and v0/v1 for old clients), push
// over v1 (all git uses for push). Built on Repository's public methods, each given the request's
// one meter.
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

export const UPLOAD_RESULT = "application/x-git-upload-pack-result";
export const RECEIVE_RESULT = "application/x-git-receive-pack-result";

/** A Response with a Buffer body (Response's types want an ArrayBuffer-backed view). */
export const bytes = (b: Buffer, type: string) => new Response(new Uint8Array(b), { headers: { "content-type": type } });

export const text = (body: string, status: number, headers: Record<string, string> = {}) => new Response(`${body}\n`, { status, headers });

const AGENT = "agent=grove/0.1";

/** A fetch's body: its wants and haves, a few MiB even for a repository with many refs. */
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

    // More refs than one request may read (the advertisement's are read before any byte is sent).
    if (e instanceof LimitError) return { response: text(e.message, 413) };

    throw e;
  }
}

/** The refs, read with a fetch's allowance for either service; protocol v2's lists none (ls-refs does). */
async function advertisementOf(repo: Repository, service: Service, defaultBranch: string, v2: boolean): Promise<Response> {
  const refs = v2 && service === "git-upload-pack" ? new Map<string, string>() : await repo.refs(fetchMeter());

  return new Response(new Uint8Array(advertise(service, refs, defaultBranch, v2)), {
    headers: { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" },
  });
}

async function fetchPack(repo: Repository, request: Request, defaultBranch: string, v2: boolean): Promise<GitHttpResult> {
  const { body, tooLarge } = await readBody(request, NEGOTIATION_BYTES, false);

  if (tooLarge) return { response: text(`request is over ${NEGOTIATION_BYTES >> 20} MiB`, 413) };

  return { response: await uploadPack(repo, body, defaultBranch, v2, fetchMeter()) };
}

function advertise(service: Service, refs: Map<string, string>, defaultBranch: string, v2: boolean): Buffer {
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

  for (const [n, o] of refs) all.push([n, o]);

  const lines = all.length === 0 ? [`${ZERO} capabilities^{}\0${caps}\n`] : all.map(([n, o], i) => (i === 0 ? `${o} ${n}\0${caps}\n` : `${o} ${n}\n`));

  return Buffer.concat([...head, ...lines.map((l) => pkt(l)), FLUSH]);
}

interface Body {
  body: Buffer;
  tooLarge: boolean;
}

/**
 * Reads a request body, holding at most `max` bytes of it, compressed and again as it gunzips.
 * Past that a push's plain body is read and dropped (`drain`) up to twice the limit, so git
 * still gets our answer and reports it rather than a broken connection; past that, or for any
 * other body, the rest is left unread and the host closes the connection.
 */
async function readBody(req: Request, max: number, drain: boolean): Promise<Body> {
  if (req.headers.get("content-encoding") === "gzip") return gunzipBody(req, max);

  const parts: Buffer[] = [];
  let n = 0;
  let tooLarge = false;

  for await (const chunk of req.body ?? []) {
    n += chunk.length;

    // A push's commands come first, so the head of one that is too large still names its refs.
    if (!tooLarge) {
      const fit = Math.min(chunk.length, max - (n - chunk.length));

      parts.push(Buffer.from(chunk.subarray(0, fit)));
      tooLarge = fit < chunk.length;
    }

    if (tooLarge && (!drain || n > 2 * max)) break;
  }

  return { body: Buffer.concat(parts), tooLarge };
}

/** A gzipped body, gunzipped as it streams: its compressed bytes and what they make each within `max`. */
async function gunzipBody(req: Request, max: number): Promise<Body> {
  const parts: Buffer[] = [];
  let wire = 0;
  let held = 0;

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
      async (out: AsyncIterable<Buffer>) => {
        for await (const c of out) {
          held += c.length;

          if (held > max) throw new LimitError("body over the limit");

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

/** A push's commands, `old new name`; anything else is git's "protocol error". */
function parseMoves(lines: Buffer[]): RefMove[] {
  return lines.map((l) => {
    const command = l.toString("utf8").replace(/\n$/, "").split("\0")[0] ?? "";
    const m = /^([0-9a-f]{40}) ([0-9a-f]{40}) (\S+)$/.exec(command);

    if (!m) throw new InputError(`protocol error: expected old/new/ref, got ${JSON.stringify(command.slice(0, 100))}`);

    return { name: m[3] ?? "", expect: oidOrNull(m[1] ?? ZERO), to: oidOrNull(m[2] ?? ZERO) };
  });
}

function report(r: ReceiveResult): Response {
  const status = [`unpack ${r.unpack}\n`, ...r.results.map((x) => (x.ok ? `ok ${x.name}\n` : `ng ${x.name} ${x.reason}\n`))];

  return bytes(Buffer.concat([...status.map((s) => pkt(s)), FLUSH]), RECEIVE_RESULT);
}

async function receivePack(repo: Repository, request: Request): Promise<GitHttpResult> {
  const meter = pushMeter();
  const { body, tooLarge } = await readBody(request, repo.limits.maxPushBytes, true);
  let commands;

  try {
    commands = readPktLines(body, 0, meter, repo.limits.maxRefBytes);
  } catch (e) {
    if (!(e instanceof LimitError)) throw e;

    // Refused with git's unpack line alone: no ref is named, so no line per ref either.
    return { response: report(refused([], e.message, e.message)), push: refused([], e.message, e.message) };
  }

  const moves = parseMoves(commands.lines);
  const push = tooLarge ? tooLargePush(moves, repo.limits.maxPushBytes) : await repo.receive(body.subarray(commands.end), moves, meter);

  return { response: report(push), push };
}

const prefixed = (lines: string[], prefix: string) => lines.flatMap((l) => (l.startsWith(prefix) ? [l.slice(prefix.length)] : []));

/**
 * How the pack travels after the negotiation: in side-band packets of at most `packet` bytes
 * (band 1), or raw, for a protocol v0/v1 client that asked for no side-band.
 */
type Framing = { packet: number } | "raw";

const SIDE_BAND_64K = { packet: 65520 };

/** v1's choice is the client's: side-band-64k, side-band (1000-byte packets), or neither. */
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

// ls-refs.c's TOO_MANY_PREFIXES: from this many on, git ignores them and sends every ref.
const TOO_MANY_PREFIXES = 65536;

/**
 * Whether a name starts with one of `prefixes`, in O(log n) per name. Once the prefixes that
 * start with another are left out, the only one that can start a name is the greatest one not
 * after it: any string between a prefix and a name it starts starts with that prefix too.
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

const sendOptions = (args: string[]): SendOptions => ({
  ofs: args.includes("ofs-delta"),
  thin: args.includes("thin-pack"),
  includeTag: args.includes("include-tag"),
});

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

  if (args.includes("done")) return streamResponse(pkt("packfile\n"), await repo.send(wants, common, sendOptions(args), meter), SIDE_BAND_64K);

  const acks = [pkt("acknowledgments\n"), ...(common.length ? common.map((o) => pkt(`ACK ${o}\n`)) : [pkt("NAK\n")])];

  if (common.length === 0) return bytes(Buffer.concat([...acks, FLUSH]), UPLOAD_RESULT);

  const pack = await repo.send(wants, common, sendOptions(args), meter);

  return streamResponse(Buffer.concat([...acks, pkt("ready\n"), DELIM, pkt("packfile\n")]), pack, SIDE_BAND_64K);
}

/** Protocol v1 (old clients): no negotiation, so the whole history is sent. */
async function uploadPackV1(repo: Repository, body: Buffer, meter: Meter): Promise<Response> {
  const first = readPktLines(body, 0, meter);
  const said = first.lines.map((l) => l.toString("utf8").trim());
  const wants = prefixed(said, "want ").flatMap((s) => s.split(" ").slice(0, 1));
  // The haves after the wants' flush are ignored: v1 gets the whole history.
  const rest = readPktLines(body, first.end, meter);

  if (!rest.lines.some((l) => l.toString("latin1").trim() === "done")) return bytes(pkt("NAK\n"), UPLOAD_RESULT);

  // v1 puts the client's capabilities after the first want; we don't advertise thin-pack there.
  const caps = said[0]?.split(" ").slice(2) ?? [];

  return streamResponse(pkt("NAK\n"), await repo.send(wants, [], { ofs: caps.includes("ofs-delta"), thin: false }, meter), framingOf(caps));
}

/** A fetch: protocol v2's `ls-refs` or `fetch`, or v0/v1's wants and done. A want no ref reaches gets git's ERR line. */
export async function uploadPack(repo: Repository, body: Buffer, defaultBranch: string, v2: boolean, meter: Meter): Promise<Response> {
  try {
    return await (v2 ? uploadPackV2(repo, body, defaultBranch, meter) : uploadPackV1(repo, body, meter));
  } catch (e) {
    // A message may echo what the client sent: a short prefix of it is enough.
    if (e instanceof InputError || e instanceof LimitError) return bytes(pkt(`ERR upload-pack: ${e.message.slice(0, 1000)}\n`), UPLOAD_RESULT);

    throw e;
  }
}
