// Git's smart HTTP protocol, for any host: fetch over protocol v2 (and v1 for old clients), push
// over v1 (all git uses for push). Built on Repository's public methods, each given the request's
// one meter.
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { ZERO } from "./format/objects.js";
import { InputError, LimitError } from "./errors.js";
import { FLUSH, pkt, readPktLines } from "./format/pktline.js";
import { fetchMeter, pushMeter } from "./meter.js";
import { type ReceiveResult, refused, tooLargePush } from "./receive.js";
import { type RefMove, oidOrNull } from "./refs.js";
import type { Repository } from "./repository.js";
import { RECEIVE_RESULT, bytes, text } from "./responses.js";
import { fullRef } from "./storage.js";
import { uploadPack } from "./upload-pack.js";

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
