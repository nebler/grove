import { type PackStream, type ReceiveResult, type RefMove, type Repository, type SendOptions, fullRef, worstCase } from "grove-store";
import { BodyTimeoutError, InputError, LimitError, TooLargeError } from "grove-store/errors";
import { type AdvertisedRef, DELIM, FLUSH, type FetchV2, type Meter, NEGOTIATION_BYTES, PUSH_BODY_TIMEOUT_MS, PUSH_IDLE_TIMEOUT_MS, type Push, type PushCommand, type Release, advertisement, fetchMeter, pkt, pushMeter, readFetchV1, readFetchV2, readPush, refused, sideband, tooLargePush } from "grove-store/transport";
import { type BodyDeadline, PushBody, discardBody, readBody } from "./http-body.js";
import { MAX_PKT_LINE_BYTES, MAX_PKT_LINE_PAYLOAD_BYTES, PREFIX_FIRST_BYTES, SIDEBAND_ALONE_BYTES, SIDEBAND_BATCH_BYTES, STATUS_REASON_CHARS, UPLOAD_ERROR_CHARS } from "./limits.js";

export interface Access {
  read: boolean;
  write: boolean;
}

export interface GitHttpResult {
  response: Response;
  push?: ReceiveResult;
}

type Service = "git-upload-pack" | "git-receive-pack";

interface GitHttpRepository extends Pick<Repository, "admission" | "limits" | "settings"> {
  refs(meter: Meter): ReturnType<Repository["refs"]>;
  peelMany(oids: string[], meter: Meter): ReturnType<Repository["peelMany"]>;
  have(haves: string[], meter: Meter): ReturnType<Repository["have"]>;
  send(wants: string[], common: string[], options: SendOptions, meter: Meter, admitted?: Release): Promise<PackStream>;
  receive(pack: AsyncIterable<Uint8Array>, moves: RefMove[], meter: Meter): Promise<ReceiveResult>;
}

function serviceOf(url: URL): { service: Service; advertisement: boolean } | null {
  const advertisement = url.pathname.endsWith("/info/refs");
  const name = advertisement ? url.searchParams.get("service") : url.pathname.slice(url.pathname.lastIndexOf("/") + 1);

  if (name !== "git-upload-pack" && name !== "git-receive-pack") return null;

  return { service: name, advertisement };
}

const asksV2 = (gitProtocol: string) => gitProtocol.split(":").includes("version=2");

const UPLOAD_PACK_ADVERTISEMENT_HEADERS = { "content-type": "application/x-git-upload-pack-advertisement", "cache-control": "no-cache" };

let capabilities: Buffer | null = null;

const uploadPackCapabilities = () => (capabilities ??= advertisement("git-upload-pack", [], { target: "", id: null }, true));

export function uploadPackV2Advertisement(gitProtocol: string): { headers: Record<string, string>; body: Buffer } | null {
  return asksV2(gitProtocol) ? { headers: UPLOAD_PACK_ADVERTISEMENT_HEADERS, body: uploadPackCapabilities() } : null;
}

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

  const v2 = asksV2(request.headers.get("git-protocol") ?? "");

  try {
    if (advertisement) return { response: await advertisementOf(repo, service, defaultBranch, v2) };

    return service === "git-receive-pack" ? await receivePack(repo, request) : await fetchPack(repo, request, defaultBranch, v2);
  } catch (e) {
    if (e instanceof InputError) return { response: text(e.message, 400) };

    if (e instanceof LimitError) return { response: text(e.message, 413) };

    throw e;
  }
}

async function advertisementOf(repo: GitHttpRepository, service: Service, defaultBranch: string, v2: boolean): Promise<Response> {
  if (v2 && service === "git-upload-pack") return new Response(byteView(uploadPackCapabilities()), { headers: UPLOAD_PACK_ADVERTISEMENT_HEADERS });

  const meter = fetchMeter();
  const refs = await repo.refs(meter);
  const listed: AdvertisedRef[] = [];

  const peeled = service === "git-upload-pack" && refs.size ? await repo.peelMany(
    [...refs].flatMap(([name, id]) => name.startsWith("refs/tags/") ? [id] : []), meter) : undefined;

  for (const [name, id] of refs) listed.push({ name, id, peeled: name.startsWith("refs/tags/") ? peeled?.get(id) ?? null : null });

  const target = fullRef(defaultBranch);

  return new Response(byteView(advertisement(service, listed, { target, id: refs.get(target) ?? null }, v2)), {
    headers: { "content-type": `application/x-${service}-advertisement`, "cache-control": "no-cache" },
  });
}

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
    if (e instanceof InputError && "code" in e && (e.code === "request.unknown_command" || e.code === "request.no_command")) return text(e.message, 400);

    if (e instanceof InputError || e instanceof LimitError) return bytes(pkt(`ERR upload-pack: ${e.message.slice(0, UPLOAD_ERROR_CHARS)}\n`), UPLOAD_RESULT);

    throw e;
  }
}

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

  if (request.done) return streamResponse(pkt("packfile\n"), await repo.send(wants, common, sendOptions(request), meter, takeAdmit?.()), SIDE_BAND_64K);

  const acks = [pkt("acknowledgments\n"), ...(common.length ? common.map((o) => pkt(`ACK ${o}\n`)) : [pkt("NAK\n")])];

  if (common.length === 0) return bytes(Buffer.concat([...acks, FLUSH]), UPLOAD_RESULT);

  const before = Buffer.concat([...acks, pkt("ready\n"), DELIM, pkt("packfile\n")]);
  const pack = await repo.send(wants, common, sendOptions(request), meter, takeAdmit?.());

  return streamResponse(before, pack, SIDE_BAND_64K);
}

type Fetch = Extract<FetchV2, { command: "fetch" }>;

const sendOptions = (request: Fetch): SendOptions => ({
  shared: true,
  ofs: request.ofsDelta,
  thin: request.thinPack,
  includeTag: request.includeTag,
});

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

async function uploadPackV1(repo: GitHttpRepository, body: Buffer, meter: Meter, takeAdmit?: () => Release): Promise<Response> {
  const { wants, negotiation, ofsDelta, framing } = readFetchV1(body, meter);

  if (negotiation === "absent") return bytes(Buffer.alloc(0), UPLOAD_RESULT);

  if (negotiation === "pending") return bytes(pkt("NAK\n"), UPLOAD_RESULT);

  return streamResponse(pkt("NAK\n"), await repo.send(wants, [], { ofs: ofsDelta, thin: false, shared: framing !== "raw" }, meter, takeAdmit?.()), framing);
}

type Framing = { packet: number } | "raw";

const SIDE_BAND_64K = { packet: 65520 };

async function* sidebandPack(pack: PackStream, packet: number): AsyncGenerator<Buffer> {
  let buf: Buffer[] = [];
  let size = 0;

  for await (const chunk of pack.chunks) {
    const alone = chunk.length >= SIDEBAND_ALONE_BYTES;

    if (!alone) {
      buf.push(chunk);
      size += chunk.length;
    }

    if (size && (alone || size >= SIDEBAND_BATCH_BYTES)) {
      yield* sideband(1, Buffer.concat(buf), packet);
      buf = [];
      size = 0;
    }

    if (alone) yield* sideband(1, chunk, packet);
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

      const next = await parts.next();

      if (next.done) ctl.close();
      else ctl.enqueue(next.value);
    },
    async cancel() {
      await parts.return(undefined);
      await pack.chunks.return(undefined);
    },
  });

  return new Response(body, { headers: { "content-type": UPLOAD_RESULT } });
}

const BUSY_MESSAGE = "server busy, try again";

export interface Commands {
  pushed: Push;
  tail: Uint8Array[];
}

const NEEDS_MORE = new Set(["pktline.truncated", "request.unflushed"]);

const needsMore = (e: Error) => e instanceof InputError && "code" in e && NEEDS_MORE.has(String(e.code));

function cutShort(bytes: Uint8Array, meter: Meter, maxRefBytes: number): boolean {
  try {
    readPush(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), meter.scratch(), maxRefBytes);

    return false;
  } catch (e) {
    return e instanceof Error && needsMore(e);
  }
}

class Prefix {
  readonly #room: number;
  #bytes = Buffer.alloc(0);
  #length = 0;

  constructor(room: number) {
    this.#room = room;
  }

  get length(): number {
    return this.#length;
  }

  get full(): boolean {
    return this.#length === this.#room;
  }

  get bytes(): Buffer {
    return this.#bytes.subarray(0, this.#length);
  }

  take(chunk: Uint8Array): number {
    const taken = Math.min(chunk.length, this.#room - this.#length);

    if (this.#length + taken > this.#bytes.length) {
      const grown = Buffer.allocUnsafe(Math.min(this.#room, Math.max(PREFIX_FIRST_BYTES, 2 * (this.#length + taken))));

      grown.set(this.bytes);
      this.#bytes = grown;
    }

    this.#bytes.set(chunk.subarray(0, taken), this.#length);
    this.#length += taken;

    return taken;
  }
}

export async function commandsOf(chunks: AsyncIterator<Uint8Array>, meter: Meter, maxRefBytes: number): Promise<Commands> {
  const prefix = new Prefix(maxRefBytes + MAX_PKT_LINE_BYTES);
  let tried = 0;

  const parsed = (bytes: Uint8Array, rest: Uint8Array[]): Commands => {
    const pushed = readPush(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), meter, maxRefBytes);

    return { pushed, tail: [bytes.subarray(pushed.end), ...rest].filter((piece) => piece.length > 0) };
  };

  for (;;) {
    const next = await chunks.next();

    if (next.done) return parsed(prefix.bytes, []);

    const chunk = next.value;

    if (prefix.length === 0 && !cutShort(chunk, meter, maxRefBytes)) return parsed(chunk, []);

    const taken = prefix.take(chunk);

    if (!prefix.full && prefix.length < 2 * tried) continue;

    tried = prefix.length;

    if (prefix.full || !cutShort(prefix.bytes, meter, maxRefBytes)) return parsed(prefix.bytes, [chunk.subarray(taken)]);
  }
}

async function* restOf(tail: Uint8Array[], chunks: AsyncIterator<Uint8Array>): AsyncGenerator<Uint8Array> {
  for (const piece of tail) yield piece;

  for (let next = await chunks.next(); !next.done; next = await chunks.next()) yield next.value;
}

async function receivePackBody(repo: GitHttpRepository, request: Request, deadline: BodyDeadline): Promise<GitHttpResult> {
  const meter = pushMeter(repo.limits.maxPushInflatedBytes);
  const body = new PushBody(request, repo.limits.maxPushBytes, deadline);
  const chunks = body.chunks();

  try {
    let commands: Commands;

    try {
      commands = await commandsOf(chunks, meter, repo.limits.maxRefBytes);
    } catch (e) {
      const push = e instanceof TooLargeError ? tooLargePush([], e.max) : e instanceof LimitError ? refused([], e.message, e.message) : undefined;

      if (!push) throw e;

      await body.drain(chunks);

      return { response: report(push, []), push };
    }

    const { pushed, tail } = commands;
    const moves: RefMove[] = pushed.commands.flatMap((c) => (c.text === null ? [] : [{ name: c.text, expect: c.old, to: c.new }]));
    const received = await repo.receive(restOf(tail, chunks), moves, meter);

    await body.drain(chunks);

    const push = body.over ? tooLargePush(moves, repo.limits.maxPushBytes) : received;

    return { response: report(push, pushed.commands.filter((c) => c.text === null)), push };
  } finally {
    await chunks.return(undefined);
    await body.close();
  }
}

async function receivePack(repo: GitHttpRepository, request: Request): Promise<GitHttpResult> {
  const admission = repo.admission;
  const admit = admission ? await admission.enter(worstCase("push", repo.limits), admission.requestWaitMs) : undefined;

  if (admit === null) {
    await discardBody(request, 2 * repo.limits.maxPushBytes, admission?.drainMs ?? 0);
    const push = refused([], BUSY_MESSAGE, BUSY_MESSAGE);

    return { response: report(push, []), push };
  }

  try {
    return await receivePackBody(repo, request, { totalMs: admission?.pushBodyMs ?? PUSH_BODY_TIMEOUT_MS, idleMs: admission?.pushIdleMs ?? PUSH_IDLE_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof BodyTimeoutError) return { response: text(e.message, 408) };

    throw e;
  } finally {
    admit?.();
  }
}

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

  const reasonBytes = MAX_PKT_LINE_PAYLOAD_BYTES - safeName.length - REF_NG_FRAMING_BYTES;
  const detail = truncateUtf8(Buffer.from(statusReason(reason)), reasonBytes);

  return pkt(Buffer.concat([REF_NG, safeName, STATUS_SPACE, detail, STATUS_EOL]));
}

function report(r: ReceiveResult, unnamed: PushCommand[]): Response {
  const status = [pkt(`unpack ${statusReason(r.unpack)}\n`), ...r.results.map((x) => refStatus(Buffer.from(x.name), x.ok ? undefined : x.reason))];
  const refused = unnamed.map((c) => refStatus(c.name, NOT_UTF8));

  return bytes(Buffer.concat([...status, ...refused, FLUSH]), RECEIVE_RESULT);
}

const UPLOAD_RESULT = "application/x-git-upload-pack-result";
const RECEIVE_RESULT = "application/x-git-receive-pack-result";

export function byteView(b: Buffer): Uint8Array<ArrayBuffer> {
  // SAFETY: response buffers come from the addon or Node Buffer constructors backed by ArrayBuffer.
  const buffer = b.buffer as ArrayBuffer;

  return new Uint8Array(buffer, b.byteOffset, b.byteLength);
}

const bytes = (b: Buffer, type: string) => new Response(byteView(b), { headers: { "content-type": type } });

const text = (body: string, status: number, headers: Record<string, string> = {}) => new Response(`${body}\n`, { status, headers });
