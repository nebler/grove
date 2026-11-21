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
import { MAX_STATUS_BYTES, NEGOTIATION_BYTES } from "./limits.js";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { type Release, worstCase } from "./admission.js";
import { BodyBytes } from "./body.js";
import { InputError, LimitError } from "./errors.js";
import { type AdvertisedRef, DELIM, FLUSH, type FetchV2, type PushCommand, advertisement, pkt, readFetchV1, readFetchV2, readPush, sideband } from "./format/requests.js";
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

// Reading a request's body.

interface Body {
  body: Buffer;
  tooLarge: boolean;
}

class BodyTimeoutError extends Error {}

interface BodyDeadline {
  totalMs: number;
  idleMs?: number;
}

async function* timedBody(
  body: ReadableStream<Uint8Array>, deadline: BodyDeadline | undefined, signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const endAt = deadline ? performance.now() + deadline.totalMs : Infinity;

  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };

  let ended = false;

  signal?.addEventListener("abort", cancel, { once: true });

  try {
    while (true) {
      const chunk = deadline ? await readBefore(reader, Math.min(endAt - performance.now(), deadline.idleMs ?? Infinity)) : await reader.read();

      if (chunk.done) {
        ended = true;

        return;
      }

      yield chunk.value;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);

    if (!ended) cancel();

    reader.releaseLock();
  }
}

async function readBefore(reader: ReadableStreamDefaultReader<Uint8Array>, waitMs: number): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (waitMs <= 0) throw new BodyTimeoutError("request body timed out");

  let timer: NodeJS.Timeout | undefined;
  const pending = reader.read();

  return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
    timer = setTimeout(() => reject(new BodyTimeoutError("request body timed out")), waitMs);
    pending.then(resolve, reject);
  }).finally(() => clearTimeout(timer));
}

/**
 * Reads a request body, holding at most `max` bytes of it, compressed or gunzipped. A push's
 * plain body over `max` is read on and dropped (`drain`) up to twice the limit, so that git gets
 * our refusal and reports it instead of a broken connection. Past that, or for a fetch, the rest
 * is cancelled.
 */
async function readBody(req: Request, max: number, drain: boolean, deadline?: BodyDeadline): Promise<Body> {
  if (req.headers.get("content-encoding")?.trim().toLowerCase() === "gzip") return gunzipBody(req, max, deadline);

  const parts = new BodyBytes(max);
  let n = 0;
  let tooLarge = false;
  const src = req.body ? (deadline ? timedBody(req.body, deadline) : req.body) : [];

  for await (const chunk of src) {
    n += chunk.length;

    // What fits is kept even when the body is too large: a push's commands come first, so the
    // refusal can still name its refs.
    if (!tooLarge) {
      const fit = Math.min(chunk.length, max - (n - chunk.length));

      parts.append(chunk.subarray(0, fit));
      tooLarge = fit < chunk.length;
    }

    if (tooLarge && (!drain || n > 2 * max)) break;
  }

  return { body: parts.bytes(), tooLarge };
}

/** A gzipped body, gunzipped as it streams: both its compressed bytes and what they make must stay within `max`. */
async function gunzipBody(req: Request, max: number, deadline?: BodyDeadline): Promise<Body> {
  if (!req.body) throw new InputError("the body isn't gzip: it is empty");

  const parts = new BodyBytes(max);
  const cancelInput = new AbortController();
  const chunks = timedBody(req.body, deadline, cancelInput.signal);
  let compressedBytes = 0;
  let inflatedBytes = 0;
  let inflatedOverLimit = false;
  let timedOut: BodyTimeoutError | undefined;

  const readCompressed = async () => {
    try {
      const next = await chunks.next();

      if (next.done) return undefined;

      const fit = Math.min(next.value.length, max - compressedBytes);

      compressedBytes += next.value.length;

      return next.value.subarray(0, fit);
    } catch (error) {
      if (error instanceof BodyTimeoutError) timedOut = error;

      throw error;
    }
  };

  let reading: ReturnType<typeof readCompressed> | undefined;

  try {
    await pipeline(
      async function* (options?: { signal: AbortSignal }) {
        options?.signal.addEventListener("abort", () => {
          if (!inflatedOverLimit) cancelInput.abort();
        }, { once: true });

        while (!inflatedOverLimit && compressedBytes <= max) {
          reading = readCompressed();

          const chunk = await reading;

          if (chunk === undefined || inflatedOverLimit) return;

          if (chunk.length) yield chunk;
        }
      },
      createGunzip(),
      async (gunzipped: AsyncIterable<Buffer>) => {
        for await (const chunk of gunzipped) {
          const fit = Math.min(chunk.length, max - inflatedBytes);

          inflatedBytes += chunk.length;

          if (fit) parts.append(chunk.subarray(0, fit));

          if (fit < chunk.length) {
            inflatedOverLimit = true;
            throw new LimitError("body over the limit");
          }
        }
      },
    );
  } catch (error) {
    if (timedOut) throw timedOut;

    if (inflatedOverLimit) {
      await reading;

      while (compressedBytes <= max && await readCompressed() !== undefined) {}
    } else if (compressedBytes <= max) {
      throw new InputError(`the body isn't gzip: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    cancelInput.abort();
    await chunks.return(undefined);
  }

  return { body: parts.bytes(), tooLarge: inflatedOverLimit || compressedBytes > max };
}

// Fetch.

async function fetchPack(repo: GitHttpRepository, request: Request, defaultBranch: string, v2: boolean): Promise<GitHttpResult> {
  const admission = repo.admission;

  if (!admission) {
    const { body, tooLarge } = await readBody(request, NEGOTIATION_BYTES, false);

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
    const { body, tooLarge } = await readBody(request, NEGOTIATION_BYTES, false, { totalMs: admission.fetchBodyMs });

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
    if (e instanceof InputError || e instanceof LimitError) return bytes(pkt(`ERR upload-pack: ${e.message.slice(0, 1000)}\n`), UPLOAD_RESULT);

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
      // A generator that was never started ends without running, so the side-band's would leave
      // the pack's open, and with it its share of the lock.
      await pack.chunks.return(undefined);
    },
  });

  return new Response(body, { headers: { "content-type": UPLOAD_RESULT } });
}

// Push.

const BUSY_MESSAGE = "server busy, try again";

async function discardBody(req: Request, cap: number, deadlineMs: number): Promise<void> {
  if (!req.body) return;

  const reader = req.body.getReader();
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const cancel = () => reader.cancel().catch(() => undefined);

  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      stopped = true;
      void cancel();
      resolve();
    }, deadlineMs);
  });

  const drain = (async () => {
    let seen = 0;

    try {
      while (!stopped) {
        const chunk = await reader.read();

        if (chunk.done) return;

        seen += chunk.value.byteLength;

        if (seen > cap) {
          void cancel();

          return;
        }
      }
    } catch {
      return;
    }
  })();

  try {
    await Promise.race([drain, timedOut]);
  } finally {
    stopped = true;
    clearTimeout(timer);
    reader.releaseLock();
  }
}

async function receivePackBody(repo: GitHttpRepository, request: Request, deadline?: BodyDeadline): Promise<GitHttpResult> {
  const meter = pushMeter();
  const { body, tooLarge } = await readBody(request, repo.limits.maxPushBytes, true, deadline);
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


const statusReason = (text: string) => text.slice(0, 4096).replace(/[\r\n]/g, " ");

/** Git matches a status by its ref name, so only the reason can be shortened. */
function refStatus(name: Uint8Array, reason?: string): Buffer {
  const safe = Buffer.from(name);

  for (const [i, byte] of safe.entries()) if (byte === 13 || byte === 10) safe[i] = 63;

  if (reason === undefined) return pkt(Buffer.concat([Buffer.from("ok "), safe, Buffer.from("\n")]));

  // The largest command leaves 65,437 bytes for the name after its length and two ids with
  // spaces. A 65,516-byte status with "ng ", a space and a newline still has 74 reason bytes.
  // Never below zero: a negative end would cut the reason from its other side.
  const detail = Buffer.from(statusReason(reason));
  let end = Math.max(0, Math.min(detail.length, MAX_STATUS_BYTES - safe.length - 5));

  while (end > 0 && ((detail[end] ?? 0) & 0xc0) === 0x80) end--;

  return pkt(Buffer.concat([Buffer.from("ng "), safe, Buffer.from(" "), detail.subarray(0, end), Buffer.from("\n")]));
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
