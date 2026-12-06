import { LimitError } from "../errors.js";
import { MAX_REF_NAME_BYTES } from "../limits.js";
import type { Meter } from "../meter.js";
import { type Addon, addon, asBuffer, bytesLimit, rustCall, translated } from "./addon.js";
import { ZERO } from "./objects.js";

export interface PushCommand {
  old: string | null;
  new: string | null;
  name: Uint8Array;
  text: string | null;
}

export interface Push {
  commands: PushCommand[];
  capabilities: Uint8Array;
  end: number;
}

export interface RefPrefixes {
  wanted(names: string[]): boolean[];
}

export type FetchV2 =
  | { command: "ls-refs"; peel: boolean; symrefs: boolean; unborn: boolean; prefixes: RefPrefixes }
  | { command: "fetch"; wants: string[]; haves: string[]; done: boolean; ofsDelta: boolean; thinPack: boolean; includeTag: boolean }
  | { command: "end" };

export type Framing = { packet: number } | "raw";

export interface FetchV1 {
  wants: string[];
  negotiation: "done" | "pending" | "absent";
  ofsDelta: boolean;
  framing: Framing;
}

export interface AdvertisedRef {
  name: string;
  id: string;
  peeled: string | null;
}

export interface Head {
  target: string;
  id: string | null;
}

export type Service = "git-upload-pack" | "git-receive-pack";

export interface Requests {
  readPush(body: Buffer, meter: Meter, maxRefBytes: number): Push;
  readFetchV2(body: Buffer, meter: Meter): FetchV2;
  readFetchV1(body: Buffer, meter: Meter): FetchV1;
}

const boundOf = (meter: Meter, max = Infinity) => ({ lines: bytesLimit(meter.left("items")), bytes: bytesLimit(Math.min(max, meter.left("bytes"))) });

function requestError(thrown: Error, meter: Meter, max: number): Error {
  const error = translated(thrown);
  const code = "code" in error ? error.code : undefined;

  if (!(error instanceof LimitError)) return error;

  if (code === "pktline.too_many_lines") return Object.assign(meter.exhausted("items", error), { code });

  if (code === "pktline.too_much" && max <= meter.left("bytes")) return Object.assign(new LimitError(`ref updates over ${max / 1024} KiB`, { cause: error }), { code });

  if (code === "pktline.too_much") return Object.assign(meter.exhausted("bytes", error), { code });

  return error;
}

type Spent = { lines: number; bytes: number };

function countedOf(counted: Float64Array): Spent | undefined {
  const [lines = Number.NaN, bytes = Number.NaN] = counted;

  return Number.isSafeInteger(lines) && Number.isSafeInteger(bytes) ? { lines, bytes } : undefined;
}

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

const namesBuffer = (names: string[]) => Buffer.from(names.map((n) => `${n}\0`).join(""));

type RequestBinding = Pick<Addon, "readPush" | "readFetchV2" | "readFetchV1" | "refsWanted">;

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

export function readPush(body: Buffer, meter: Meter, maxRefBytes: number): Push {
  return requests.readPush(body, meter, maxRefBytes);
}

export function readFetchV2(body: Buffer, meter: Meter): FetchV2 {
  return requests.readFetchV2(body, meter);
}

export function readFetchV1(body: Buffer, meter: Meter): FetchV1 {
  return requests.readFetchV1(body, meter);
}

export function validRefName(name: string, deleting = false): boolean {
  if (name.length > MAX_REF_NAME_BYTES || !name.isWellFormed() || Buffer.byteLength(name) > MAX_REF_NAME_BYTES) return false;

  return rustCall(() => addon.validRefName(Buffer.from(name), deleting));
}

function packedRefs(refs: AdvertisedRef[], head: Head) {
  return {
    head: Buffer.from(`${head.id ?? ZERO}${head.target}`),
    refs: Buffer.from(refs.map((r) => `${r.id}${r.peeled ?? ZERO}${r.name}\0`).join("")),
  };
}

export function advertisement(service: Service, refs: AdvertisedRef[], head: Head, v2: boolean): Buffer {
  const packed = packedRefs(refs, head);

  return asBuffer(rustCall(() => addon.advertisement(service, v2, packed.head, packed.refs)));
}

export function pkt(data: string | Uint8Array): Buffer {
  const bytes = data instanceof Uint8Array ? data : Buffer.from(data);

  return asBuffer(rustCall(() => addon.pkt(bytes)));
}

export function sideband(band: number, data: Buffer, packet = 65520): Iterable<Buffer> {
  return [asBuffer(rustCall(() => addon.sideband(band, data, packet)))];
}

export const FLUSH: Buffer = asBuffer(addon.FLUSH);

export const DELIM: Buffer = asBuffer(addon.DELIM);
