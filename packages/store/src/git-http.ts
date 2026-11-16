// Git's smart HTTP protocol, for any host: fetch over protocol v2 (and v1 for old clients), push
// over v1 (all git uses for push). Built on Repository's public methods only.
import { constants } from "node:buffer";
import { gunzipSync } from "node:zlib";
import { ZERO } from "./format/objects.js";
import { DELIM, FLUSH, pkt, readPktLines, sideband } from "./format/pktline.js";
import { type ReceiveResult, tooLargePush } from "./receive.js";
import { type RefMove, oidOrNull } from "./refs.js";
import type { Repository } from "./repository.js";
import type { PackStream, SendOptions } from "./send.js";
import { fullRef } from "./storage.js";

const AGENT = "agent=grove/0.1";

// A fetch's request is its wants and haves: a few MiB even for a repository with many refs.
const NEGOTIATION_BYTES = 8 << 20;
const UPLOAD_RESULT = "application/x-git-upload-pack-result";
const RECEIVE_RESULT = "application/x-git-receive-pack-result";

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

/** A Response with a Buffer body (Response's types want an ArrayBuffer-backed view). */
const bytes = (b: Buffer, type: string) => new Response(new Uint8Array(b), { headers: { "content-type": type } });
const text = (body: string, status: number, headers: Record<string, string> = {}) => new Response(`${body}\n`, { status, headers });
const prefixed = (lines: string[], prefix: string) => lines.flatMap((l) => (l.startsWith(prefix) ? [l.slice(prefix.length)] : []));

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

  if (advertisement) {
    const response = new Response(new Uint8Array(advertise(service, await repo.refs(), defaultBranch, v2)), {
      headers: { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" },
    });

    return { response };
  }

  if (service === "git-receive-pack") return receivePack(repo, request);

  const { body, tooLarge } = await readBody(request, NEGOTIATION_BYTES, false);

  if (tooLarge) return { response: text(`request is over ${NEGOTIATION_BYTES >> 20} MiB`, 413) };

  return { response: v2 ? await uploadPackV2(repo, body, defaultBranch) : await uploadPackV1(repo, body) };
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
 * Reads a request body, holding at most `max` bytes, compressed and again decompressed. Past
 * that a push's body is read and dropped (`drain`), so git still gets our answer and reports
 * it rather than a broken connection; any other body is left unread.
 */
async function readBody(req: Request, max: number, drain: boolean): Promise<Body> {
  const parts: Buffer[] = [];
  let n = 0;

  if (req.body) {
    for await (const chunk of req.body) {
      n += chunk.length;

      if (n <= max) parts.push(Buffer.from(chunk));
      else if (!drain) break;
    }
  }

  const b = Buffer.concat(parts);

  // A push's commands come first, so the head of one that is too large still names its refs.
  if (n > max) return { body: b, tooLarge: true };

  if (req.headers.get("content-encoding") !== "gzip") return { body: b, tooLarge: false };

  try {
    return { body: gunzipSync(b, { maxOutputLength: Math.min(max, constants.MAX_LENGTH) }), tooLarge: false };
  } catch (e) {
    if (e instanceof RangeError) return { body: Buffer.alloc(0), tooLarge: true };

    throw e;
  }
}

/** A side-band-64k stream (band 1) of the pack in 1 MiB packets, then a flush. */
async function* sidebandPack(pack: PackStream): AsyncGenerator<Buffer> {
  let buf: Buffer[] = [];
  let size = 0;

  for await (const chunk of pack.chunks) {
    buf.push(chunk);
    size += chunk.length;

    if (size >= 1 << 20) {
      yield* sideband(1, Buffer.concat(buf));
      buf = [];
      size = 0;
    }
  }

  if (size) yield* sideband(1, Buffer.concat(buf));

  yield FLUSH;
}

function streamResponse(before: Buffer, pack: PackStream): Response {
  const parts = sidebandPack(pack);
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

/** `ls-refs`: the refs, HEAD as a symref, and peeled tags if asked. */
async function lsRefs(repo: Repository, args: string[], defaultBranch: string): Promise<Response> {
  const refs = await repo.refs();
  const prefixes = prefixed(args, "ref-prefix ");
  const wanted = (n: string) => prefixes.length === 0 || prefixes.some((p) => n.startsWith(p));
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

    const peeled = peel && n.startsWith("refs/tags/") ? await repo.peel(o) : null;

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
async function uploadPackV2(repo: Repository, body: Buffer, defaultBranch: string): Promise<Response> {
  const { lines } = readPktLines(body);
  const i = lines.indexOf(DELIM);
  const head = (i < 0 ? lines : lines.slice(0, i)).map((l) => l.toString("utf8").trim());
  const args = (i < 0 ? [] : lines.slice(i + 1)).map((l) => l.toString("utf8").trim());
  const command = prefixed(head, "command=")[0];

  if (command === "ls-refs") return lsRefs(repo, args, defaultBranch);

  if (command !== "fetch") return text(`unknown command ${command}`, 400);

  const wants = prefixed(args, "want ");
  const common = await repo.have(prefixed(args, "have "));

  if (args.includes("done")) return streamResponse(pkt("packfile\n"), await repo.send(wants, common, sendOptions(args)));

  const acks = [pkt("acknowledgments\n"), ...(common.length ? common.map((o) => pkt(`ACK ${o}\n`)) : [pkt("NAK\n")])];

  if (common.length === 0) return bytes(Buffer.concat([...acks, FLUSH]), UPLOAD_RESULT);

  const pack = await repo.send(wants, common, sendOptions(args));

  return streamResponse(Buffer.concat([...acks, pkt("ready\n"), DELIM, pkt("packfile\n")]), pack);
}

/** Protocol v1 (old clients): no negotiation, so the whole history is sent. */
async function uploadPackV1(repo: Repository, body: Buffer): Promise<Response> {
  const { lines } = readPktLines(body);
  const said = lines.map((l) => l.toString("utf8").trim());
  const wants = prefixed(said, "want ").flatMap((s) => s.split(" ").slice(0, 1));

  if (!/0009done\n|0008done/.test(body.toString("latin1"))) return bytes(pkt("NAK\n"), UPLOAD_RESULT);

  // v1 puts the client's capabilities after the first want; we don't advertise thin-pack there.
  const caps = said[0]?.split(" ").slice(2) ?? [];

  return streamResponse(pkt("NAK\n"), await repo.send(wants, [], { ofs: caps.includes("ofs-delta"), thin: false }));
}

function parseMoves(lines: Buffer[]): RefMove[] {
  return lines.map((l) => {
    const [oldOid = ZERO, newOid = ZERO, name = ""] = (l.toString("utf8").replace(/\n$/, "").split("\0")[0] ?? "").split(" ");

    return { name, expect: oidOrNull(oldOid), to: oidOrNull(newOid) };
  });
}

function report(r: ReceiveResult): Response {
  const status = [`unpack ${r.unpack}\n`, ...r.results.map((x) => (x.ok ? `ok ${x.name}\n` : `ng ${x.name} ${x.reason}\n`))];

  return bytes(Buffer.concat([...status.map((s) => pkt(s)), FLUSH]), RECEIVE_RESULT);
}

async function receivePack(repo: Repository, request: Request): Promise<GitHttpResult> {
  const { body, tooLarge } = await readBody(request, repo.limits.maxPushBytes, true);
  const { lines, end } = readPktLines(body);
  const moves = parseMoves(lines);
  const push = tooLarge ? tooLargePush(moves, repo.limits.maxPushBytes) : await repo.receive(body.subarray(end), moves);

  return { response: report(push), push };
}
