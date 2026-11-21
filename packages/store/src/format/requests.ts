// Git smart HTTP wire framing, ref name checks, advertisements and request parsing, all through
// the Rust addon (`addon.ts`).
import { LimitError } from "../errors.js";
import type { Meter } from "../meter.js";
import { type Addon, addon, asBuffer, bytesLimit, rustCall, translated } from "./addon.js";
import { ZERO } from "./objects.js";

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

/** A protocol v0/v1 fetch: its wants, how its negotiation ended, and how it wants the pack. */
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

/** What a client asks, read through the addon. */
export interface Requests {
  readPush(body: Buffer, meter: Meter, maxRefBytes: number): Push;
  readFetchV2(body: Buffer, meter: Meter): FetchV2;
  readFetchV1(body: Buffer, meter: Meter): FetchV1;
}

/** What the core may read of a request: the lines the request's meter has left, and its bytes (or `max` if fewer). */
const boundOf = (meter: Meter, max = Infinity) => ({ lines: bytesLimit(meter.left("items")), bytes: bytesLimit(Math.min(max, meter.left("bytes"))) });

/**
 * The Rust's refusal of a request's bound, in the store's words: past a push's ref updates cap,
 * past the meter's bytes, or past its items. The core's code stays.
 */
function requestError(thrown: Error, meter: Meter, max: number): Error {
  const error = translated(thrown);
  const code = "code" in error ? error.code : undefined;

  if (!(error instanceof LimitError)) return error;

  if (code === "pktline.too_many_lines") return Object.assign(meter.exhausted("items", error), { code });

  if (code === "pktline.too_much" && max <= meter.left("bytes")) return Object.assign(new LimitError(`ref updates over ${max / 1024} KiB`, { cause: error }), { code });

  if (code === "pktline.too_much") return Object.assign(meter.exhausted("bytes", error), { code });

  return error;
}

/** What a reading of a request counted: the core's `{ lines, bytes }`, items and bytes on the meter. */
type Spent = { lines: number; bytes: number };

/** What the core counted, written into `counted` before any JavaScript value is constructed. */
function countedOf(counted: Float64Array): Spent | undefined {
  const [lines = Number.NaN, bytes = Number.NaN] = counted;

  return Number.isSafeInteger(lines) && Number.isSafeInteger(bytes) ? { lines, bytes } : undefined;
}

/**
 * Runs a request parse in the addon within `meter` (and `max` bytes), then charges `meter` what
 * the core counted, whether the call returned or threw: a refused reading did the work it counted
 * before refusing, and so did one whose result failed to be built in JavaScript.
 */
function rustRead<T>(meter: Meter, max: number, call: (bound: Spent, counted: Float64Array) => T): T {
  const counted = new Float64Array([Number.NaN, Number.NaN]);

  const chargeSpent = () => {
    const spent = countedOf(counted);

    if (spent !== undefined) {
      meter.charge("items", spent.lines);
      meter.charge("bytes", spent.bytes);
    }
  };

  let read: T;

  try {
    read = call(boundOf(meter, max), counted);
  } catch (e) {
    const error = e instanceof Error ? e : new Error(String(e));
    const refusal = requestError(error, meter, max);

    chargeSpent();

    throw refusal;
  }

  chargeSpent();

  return read;
}

/** The ref names to match, each followed by a NUL, in one buffer: one argument for the addon however many. */
const namesBuffer = (names: string[]) => Buffer.from(names.map((n) => `${n}\0`).join(""));

type RequestBinding = Pick<Addon, "readPush" | "readFetchV2" | "readFetchV1" | "refsWanted">;

/** What a client asks, read through `binding`. */
export function rustRequests(binding: RequestBinding): Requests {
  return {
    readPush(body, meter, maxRefBytes) {
      const read = rustRead(meter, maxRefBytes, (bound, counted) => binding.readPush(bound, body, counted));

      return { commands: read.commands, capabilities: read.capabilities, end: read.end };
    },
    readFetchV2(body, meter) {
      const read = rustRead(meter, Infinity, (bound, counted) => ({ ...binding.readFetchV2(bound, body, counted), bound }));

      if (read.command === "end") return { command: "end" };

      if (read.command === "fetch") {
        const { wants, haves, done, ofsDelta, thinPack, includeTag } = read;

        return { command: "fetch", wants, haves, done, ofsDelta, thinPack, includeTag };
      }

      // The core reads the request again for its prefixes, charging nothing, within the bound the
      // first reading was given so the second reading sees the same lines.
      const prefixes: RefPrefixes = {
        wanted: (names) => Array.from(rustCall(() => binding.refsWanted(read.bound, body, namesBuffer(names))), (flag) => flag === 1),
      };

      return { command: "ls-refs", peel: read.peel, symrefs: read.symrefs, unborn: read.unborn, prefixes };
    },
    readFetchV1(body, meter) {
      const { wants, negotiation, ofsDelta, framing } = rustRead(meter, Infinity, (bound, counted) => binding.readFetchV1(bound, body, counted));

      return { wants, negotiation, ofsDelta, framing };
    },
  };
}

const requests = rustRequests(addon);

/** A push's commands, within the request's meter and `maxRefBytes` of ref updates. */
export function readPush(body: Buffer, meter: Meter, maxRefBytes: number): Push {
  return requests.readPush(body, meter, maxRefBytes);
}

/** A protocol v2 request, within the request's meter. */
export function readFetchV2(body: Buffer, meter: Meter): FetchV2 {
  return requests.readFetchV2(body, meter);
}

/** A protocol v0/v1 fetch, within the request's meter. */
export function readFetchV1(body: Buffer, meter: Meter): FetchV1 {
  return requests.readFetchV1(body, meter);
}

/**
 * Whether a ref may be named `name`, in a move that deletes it (`deleting`) or any other, by
 * git's check-ref-format. A string that is not well-formed (a lone surrogate) is refused before
 * encoding: SQLite, like Buffer.from, would store it with U+FFFD in the surrogate's place.
 */
export function validRefName(name: string, deleting = false): boolean {
  if (!name.isWellFormed()) return false;

  return rustCall(() => addon.validRefName(Buffer.from(name), deleting));
}

/** HEAD and the refs packed as `crates/format-napi/index.js` specifies for `advertisement`. */
function packedRefs(refs: AdvertisedRef[], head: Head) {
  return {
    head: Buffer.from(`${head.id ?? ZERO}${head.target}`),
    refs: Buffer.from(refs.map((r) => `${r.id}${r.peeled ?? ZERO}${r.name}\0`).join("")),
  };
}

/** What the server answers `GET info/refs?service=…`. */
export function advertisement(service: Service, refs: AdvertisedRef[], head: Head, v2: boolean): Buffer {
  const packed = packedRefs(refs, head);

  return asBuffer(rustCall(() => addon.advertisement(service, v2, packed.head, packed.refs)));
}

/** `data` as one pkt-line. */
export function pkt(data: string | Uint8Array): Buffer {
  const bytes = data instanceof Uint8Array ? data : Buffer.from(data);

  return asBuffer(rustCall(() => addon.pkt(bytes)));
}

/** `data` in side-band packets of at most `packet` bytes on `band`, returned in one buffer. */
export function sideband(band: number, data: Buffer, packet = 65520): Iterable<Buffer> {
  return [asBuffer(rustCall(() => addon.sideband(band, data, packet)))];
}

/**
 * Frames a gathered pack group in one buffer. Its chunk lengths sum to `size`, and `packet`
 * is the side-band packet size agreed with the client.
 */
export function sidebandChunks(chunks: readonly Buffer[], size: number, packet: number): Buffer {
  const room = packet - 5;
  const out = Buffer.allocUnsafe(size + Math.ceil(size / room) * 5);
  let at = 0;
  let left = 0;

  for (const chunk of chunks) {
    let start = 0;

    while (start < chunk.length) {
      if (left === 0) {
        left = Math.min(room, size);
        out.write((left + 5).toString(16).padStart(4, "0"), at, 4, "ascii");
        out[at + 4] = 1;
        at += 5;
        size -= left;
      }

      const take = Math.min(left, chunk.length - start);

      chunk.copy(out, at, start, start + take);
      at += take;
      start += take;
      left -= take;
    }
  }

  return out;
}

/** The flush-pkt, which ends a section. */
export const FLUSH: Buffer = asBuffer(addon.FLUSH);

/** The delim-pkt, which separates the parts of a protocol v2 section. */
export const DELIM: Buffer = asBuffer(addon.DELIM);
