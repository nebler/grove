// pkt-lines: git's framing for its protocol, and side-band packets inside them.
import { InputError, LimitError } from "../errors.js";
import type { Meter } from "../meter.js";

/** git's LARGE_PACKET_DATA_MAX: a packet is at most 65,520 bytes, its length included. */
const MAX_PAYLOAD = 65516;

export function pkt(data: string | Uint8Array): Buffer {
  const body = data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(data, "utf8");

  if (body.length > MAX_PAYLOAD) throw new Error(`a pkt-line of ${body.length} bytes is over ${MAX_PAYLOAD}`);

  const len = (body.length + 4).toString(16).padStart(4, "0");

  return Buffer.concat([Buffer.from(len, "ascii"), body]);
}

export const FLUSH = Buffer.from("0000", "ascii");

/** A delim-pkt (0001), as `readPktLines` returns it. */
export const DELIM = Buffer.from("0001", "ascii");

export interface PktLines {
  lines: Buffer[];
  /** Where the next byte after the lines (and their flush) is. */
  end: number;
  flushed: boolean;
}

/**
 * Reads pkt-lines from `buf` up to the first flush. A delim-pkt appears as `DELIM`. Each line,
 * a flush or an empty one too, is charged (an item, and its bytes) before it is kept, and the
 * lines end within `max` bytes (a push's ref updates, all in one transaction) or LimitError. A
 * line refused for `max` or the meter is charged nothing; one cut short is charged, as its length
 * said, before it is refused.
 */
export function readPktLines(buf: Buffer, start: number, meter: Meter, max = Infinity): PktLines {
  const lines: Buffer[] = [];
  let p = start;

  while (p + 4 <= buf.length) {
    const head = buf.subarray(p, p + 4).toString("latin1");

    // Four hex digits exactly, as git's packet_length: parseInt alone takes "00zz" as 0.
    if (!/^[0-9a-fA-F]{4}$/.test(head)) throw new InputError(`bad pkt-line length at ${p}`);

    const len = Number.parseInt(head, 16);

    if (p - start + Math.max(4, len) > max) throw new LimitError(`ref updates over ${max / 1024} KiB`);

    // A line refused for a bound is charged nothing, as the Rust counts it: its item is taken
    // only once its bytes fit too.
    if (meter.left("items") < 1) meter.charge("items", 1);

    meter.charge("bytes", Math.max(4, len));
    meter.charge("items", 1);

    if (len === 0) return { lines, end: p + 4, flushed: true };

    if (len === 1 || len === 2) {
      lines.push(DELIM);
      p += 4;
      continue;
    }

    if (len < 4 || p + len > buf.length) throw new InputError(`truncated pkt-line at ${p}`);

    lines.push(buf.subarray(p + 4, p + len));
    p += len;
  }

  return { lines, end: p, flushed: false };
}

/** Wraps data in side-band packets of at most `packet` bytes on `band` (1 data, 2 progress, 3 error). */
export function* sideband(band: number, data: Buffer, packet = 65520): Generator<Buffer> {
  const max = packet - 5;

  for (let i = 0; i < data.length; i += max) {
    yield pkt(Buffer.concat([Buffer.from([band]), data.subarray(i, i + max)]));
  }
}

