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
import { MAX_STATUS_BYTES, NEGOTIATION_BYTES, SIDEBAND_BATCH_BYTES, STATUS_REASON_CHARS, UPLOAD_ERROR_CHARS } from "./limits.js";
import { type Release, worstCase } from "./admission.js";
import { InputError, LimitError } from "./errors.js";
import { type AdvertisedRef, DELIM, FLUSH, type FetchV2, type PushCommand, advertisement, pkt, readFetchV1, readFetchV2, readPush, sideband } from "./format/requests.js";
import { type BodyDeadline, BodyTimeoutError, discardBody, readBody } from "./http-body.js";
import { type Meter, fetchMeter, pushMeter } from "./meter.js";
import { type ReceiveResult, refused, tooLargePush } from "./receive.js";
import type { RefMove } from "./refs.js";
import type { Repository } from "./repository.js";
import type { PackStream, SendOptions } from "./send.js";
import { fullRef } from "./storage.js";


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

interface GitHttpRepository extends Pick<Repository, "admission" | "limits" | "settings"> {
  refs(meter: Meter): ReturnType<Repository["refs"]>;
  peelMany(oids: string[], meter: Meter): ReturnType<Repository["peelMany"]>;
  have(haves: string[], meter: Meter): ReturnType<Repository["have"]>;
  send(wants: string[], common: string[], options: SendOptions, meter: Meter, admitted?: Release): Promise<PackStream>;
  receive(pack: Buffer, moves: RefMove[], meter: Meter): Promise<ReceiveResult>;
}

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
async function advertisementOf(repo: GitHttpRepository, service: Service, defaultBranch: string, v2: boolean): Promise<Response> {
  const meter = fetchMeter();
  const refs = v2 && service === "git-upload-pack" ? new Map<string, string>() : await repo.refs(meter);
  const listed: AdvertisedRef[] = [];

  const peeled = service === "git-upload-pack" && refs.size ? await repo.peelMany(
    [...refs].flatMap(([name, id]) => name.startsWith("refs/tags/") ? [id] : []), meter) : undefined;

  for (const [name, id] of refs) listed.push({ name, id, peeled: name.startsWith("refs/tags/") ? peeled?.get(id) ?? null : null });

  const target = fullRef(defaultBranch);

  return new Response(new Uint8Array(advertisement(service, listed, { target, id: refs.get(target) ?? null }, v2)), {
    headers: { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" },
  });
}

// Fetch.

async function fetchPack(repo: GitHttpRepository, request: Request, defaultBranch: string, v2: boolean): Promise<GitHttpResult> {
  const admission = repo.admission;

  if (!admission) {
    const { body, tooLarge } = await readBody(request, { maxBytes: NEGOTIATION_BYTES, plainOverflow: "cancel" });

    if (tooLarge) return { response: text(`request is over ${NEGOTIATION_BYTES / 2 ** 20} MiB`, 413) };

    return { response: await uploadPack(repo, body, defaultBranch, v2, fetchMeter()) };
  }

  const admit = await admission.enter(worstCase("fetch", repo.limits), admission.requestWaitMs);

  if (admit === null) {
    await discardBody(request, 2 * NEGOTIATION_BYTES, admission.drainMs);

    return { response: bytes(pkt(`ERR upload-pack: ${BUSY_MESSAGE}\n`), UPLOAD_RESULT) };
  }

  let handedOff = false;

  try {
    const { body, tooLarge } = await readBody(request, { maxBytes: NEGOTIATION_BYTES, plainOverflow: "cancel", deadline: { totalMs: admission.fetchBodyMs } });

    if (tooLarge) return { response: text(`request is over ${NEGOTIATION_BYTES / 2 ** 20} MiB`, 413) };

    const takeAdmit = () => {
      handedOff = true;

      return admit;
    };

    return { response: await uploadPack(repo, body, defaultBranch, v2, fetchMeter(), takeAdmit) };
  } catch (e) {
    if (e instanceof BodyTimeoutError) return { response: text(e.message, 408) };

    throw e;
  } finally {
    if (!handedOff) admit();
  }
}

/** A fetch: protocol v2's `ls-refs` or `fetch`, or v0/v1's wants and done. A want no ref reaches gets git's ERR line. */
export async function uploadPack(
  repo: GitHttpRepository,
  body: Buffer,
  defaultBranch: string,
  v2: boolean,
  meter: Meter,
  takeAdmit?: () => Release,
): Promise<Response> {
  try {
    return await (v2 ? uploadPackV2(repo, body, defaultBranch, meter, takeAdmit) : uploadPackV1(repo, body, meter, takeAdmit));
  } catch (e) {
    // A command we don't serve, or none: answered with HTTP 400.
    if (e instanceof InputError && "code" in e && (e.code === "request.unknown_command" || e.code === "request.no_command")) return text(e.message, 400);

    // The message may echo what the client sent: a short prefix of it is enough.
    if (e instanceof InputError || e instanceof LimitError) return bytes(pkt(`ERR upload-pack: ${e.message.slice(0, UPLOAD_ERROR_CHARS)}\n`), UPLOAD_RESULT);

    throw e;
  }
}

/** Protocol v2: `command=ls-refs` or `command=fetch`, or a flush alone, which is answered with nothing. */
async function uploadPackV2(
  repo: GitHttpRepository,
  body: Buffer,
  defaultBranch: string,
  meter: Meter,
  takeAdmit?: () => Release,
): Promise<Response> {
  const request = readFetchV2(body, meter);

  if (request.command === "end") return bytes(Buffer.alloc(0), UPLOAD_RESULT);

  if (request.command === "ls-refs") return lsRefs(repo, request, defaultBranch, meter);

  const { wants } = request;
  const common = await repo.have(request.haves, meter);

  // The client is done negotiating: the pack follows at once.
  if (request.done) return streamResponse(pkt("packfile\n"), await repo.send(wants, common, sendOptions(request), meter, takeAdmit?.()), SIDE_BAND_64K);

  const acks = [pkt("acknowledgments\n"), ...(common.length ? common.map((o) => pkt(`ACK ${o}\n`)) : [pkt("NAK\n")])];

  // Nothing in common yet: the client sends more haves in its next request.
  if (common.length === 0) return bytes(Buffer.concat([...acks, FLUSH]), UPLOAD_RESULT);

  const before = Buffer.concat([...acks, pkt("ready\n"), DELIM, pkt("packfile\n")]);
  const pack = await repo.send(wants, common, sendOptions(request), meter, takeAdmit?.());

  return streamResponse(before, pack, SIDE_BAND_64K);
}

type Fetch = Extract<FetchV2, { command: "fetch" }>;

const sendOptions = (request: Fetch): SendOptions => ({
  ofs: request.ofsDelta,
  thin: request.thinPack,
  includeTag: request.includeTag,
});

/** `ls-refs`: the refs, HEAD as a symref, and peeled tags if asked. Which refs it asks for is answered for all of them at once. */
async function lsRefs(repo: GitHttpRepository, request: Extract<FetchV2, { command: "ls-refs" }>, defaultBranch: string, meter: Meter): Promise<Response> {
  const refs = await repo.refs(meter);
  const names = [...refs.keys()];
  const [head, ...wanted] = request.prefixes.wanted(["HEAD", ...names]);
  const target = fullRef(defaultBranch);
  const out: string[] = [];

  if (head) {
    const h = refs.get(target);
    const sym = request.symrefs ? ` symref-target:${target}` : "";

    if (h) out.push(`${h} HEAD${sym}`);
    else if (request.unborn) out.push(`unborn HEAD symref-target:${target}`);
  }

  const selected = names.flatMap((name, i) => {
    const id = refs.get(name);

    return wanted[i] && id !== undefined ? [{ name, id }] : [];
  });

  const peels = request.peel ? await repo.peelMany(selected.flatMap(({ name, id }) => name.startsWith("refs/tags/") ? [id] : []), meter) : undefined;

  for (const { name, id } of selected) {
    const peeled = name.startsWith("refs/tags/") ? peels?.get(id) : undefined;

    out.push(`${id} ${name}${peeled ? ` peeled:${peeled}` : ""}`);
  }

  return bytes(Buffer.concat([...out.map((l) => pkt(`${l}\n`)), FLUSH]), UPLOAD_RESULT);
}

/** Protocol v0/v1 (old clients): no negotiation, so the whole history the wants reach is sent. None at all is answered with nothing, as git answers it. */
async function uploadPackV1(repo: GitHttpRepository, body: Buffer, meter: Meter, takeAdmit?: () => Release): Promise<Response> {
  const { wants, negotiation, ofsDelta, framing } = readFetchV1(body, meter);

  if (negotiation === "absent") return bytes(Buffer.alloc(0), UPLOAD_RESULT);

  if (negotiation === "pending") return bytes(pkt("NAK\n"), UPLOAD_RESULT);

  return streamResponse(pkt("NAK\n"), await repo.send(wants, [], { ofs: ofsDelta, thin: false }, meter, takeAdmit?.()), framing);
}

/** How the pack travels: in side-band packets of at most `packet` bytes (band 1), or raw for a v0/v1 client that asked for no side-band. */
type Framing = { packet: number } | "raw";

const SIDE_BAND_64K = { packet: 65520 };

/** The pack in side-band packets, gathered 1 MiB at a time, then a flush. */
async function* sidebandPack(pack: PackStream, packet: number): AsyncGenerator<Buffer> {
  let buf: Buffer[] = [];
  let size = 0;

  for await (const chunk of pack.chunks) {
    buf.push(chunk);
    size += chunk.length;

    if (size >= SIDEBAND_BATCH_BYTES) {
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
      // A generator that was never started ends without running, so the side-band's would leave
      // the pack's open, and with it its share of the lock.
      await pack.chunks.return(undefined);
    },
  });

  return new Response(body, { headers: { "content-type": UPLOAD_RESULT } });
}

// Push.

const BUSY_MESSAGE = "server busy, try again";

async function receivePackBody(repo: GitHttpRepository, request: Request, deadline?: BodyDeadline): Promise<GitHttpResult> {
  const meter = pushMeter();
  const { body, tooLarge } = await readBody(request, { maxBytes: repo.limits.maxPushBytes, plainOverflow: "drain", deadline });
  let pushed;

  try {
    pushed = readPush(body, meter, repo.limits.maxRefBytes);
  } catch (e) {
    // Of a body over the limit, what was kept may end before its commands do: refused as too
    // large, naming no ref, not as a request git would not send.
    const push = e instanceof LimitError ? refused([], e.message, e.message) : tooLarge && e instanceof InputError ? tooLargePush([], repo.limits.maxPushBytes) : undefined;

    if (!push) throw e;

    // Refused with git's unpack line alone: the commands past the limit were never read, so no ref is named.
    return { response: report(push, []), push };
  }

  // A ref whose name is not UTF-8 cannot be keyed by the store: it is refused on its own, and
  // not decoded into another ref's name.
  const moves: RefMove[] = pushed.commands.flatMap((c) => (c.text === null ? [] : [{ name: c.text, expect: c.old, to: c.new }]));
  const push = tooLarge ? tooLargePush(moves, repo.limits.maxPushBytes) : await repo.receive(body.subarray(pushed.end), moves, meter);

  return { response: report(push, pushed.commands.filter((c) => c.text === null)), push };
}

async function receivePack(repo: GitHttpRepository, request: Request): Promise<GitHttpResult> {
  const admission = repo.admission;

  if (!admission) return receivePackBody(repo, request);

  const admit = await admission.enter(worstCase("push", repo.limits), admission.requestWaitMs);

  if (admit === null) {
    await discardBody(request, 2 * repo.limits.maxPushBytes, admission.drainMs);
    const push = refused([], BUSY_MESSAGE, BUSY_MESSAGE);

    return { response: report(push, []), push };
  }

  try {
    return await receivePackBody(repo, request, { totalMs: admission.pushBodyMs, idleMs: admission.pushIdleMs });
  } catch (e) {
    if (e instanceof BodyTimeoutError) return { response: text(e.message, 408) };

    throw e;
  } finally {
    admit();
  }
}

/** The reason a ref whose name is not UTF-8 is refused for. */
const NOT_UTF8 = "ref name is not UTF-8";


const statusReason = (text: string) => text.slice(0, STATUS_REASON_CHARS).replace(/[\r\n]/g, " ");

const CR = 0x0d;
const LF = 0x0a;
const QUESTION_MARK = 0x3f;
const UTF8_CONTINUATION_MASK = 0xc0;
const UTF8_CONTINUATION_BITS = 0x80;

const REF_OK = Buffer.from("ok ");
const REF_NG = Buffer.from("ng ");
const STATUS_SPACE = Buffer.from(" ");
const STATUS_EOL = Buffer.from("\n");
const REF_NG_FRAMING_BYTES = REF_NG.length + STATUS_SPACE.length + STATUS_EOL.length;

function safeStatusName(name: Uint8Array): Buffer {
  const safe = Buffer.from(name);

  for (const [offset, byte] of safe.entries()) if (byte === CR || byte === LF) safe[offset] = QUESTION_MARK;

  return safe;
}

function truncateUtf8(bytes: Buffer, maxBytes: number): Buffer {
  let end = Math.max(0, Math.min(bytes.length, maxBytes));

  while (end > 0 && ((bytes[end] ?? 0) & UTF8_CONTINUATION_MASK) === UTF8_CONTINUATION_BITS) end--;

  return bytes.subarray(0, end);
}

function refStatus(name: Uint8Array, reason?: string): Buffer {
  const safeName = safeStatusName(name);

  if (reason === undefined) return pkt(Buffer.concat([REF_OK, safeName, STATUS_EOL]));

  const reasonBytes = MAX_STATUS_BYTES - safeName.length - REF_NG_FRAMING_BYTES;
  const detail = truncateUtf8(Buffer.from(statusReason(reason)), reasonBytes);

  return pkt(Buffer.concat([REF_NG, safeName, STATUS_SPACE, detail, STATUS_EOL]));
}

/** Git's report-status uses one pkt-line for the unpack result and one for each ref. */
function report(r: ReceiveResult, unnamed: PushCommand[]): Response {
  const status = [pkt(`unpack ${statusReason(r.unpack)}\n`), ...r.results.map((x) => refStatus(Buffer.from(x.name), x.ok ? undefined : x.reason))];
  const refused = unnamed.map((c) => refStatus(c.name, NOT_UTF8));

  return bytes(Buffer.concat([...status, ...refused, FLUSH]), RECEIVE_RESULT);
}

// Responses.

const UPLOAD_RESULT = "application/x-git-upload-pack-result";
const RECEIVE_RESULT = "application/x-git-receive-pack-result";

/** A Response with a Buffer body (Response's types want an ArrayBuffer-backed view). */
const bytes = (b: Buffer, type: string) => new Response(new Uint8Array(b), { headers: { "content-type": type } });

const text = (body: string, status: number, headers: Record<string, string> = {}) => new Response(`${body}\n`, { status, headers });
