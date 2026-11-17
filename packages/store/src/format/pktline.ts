// pkt-lines: git's framing for its protocol, and side-band packets inside them.
import type { Budget } from "../budget.js";
import { InputError } from "../errors.js";

export function pkt(data: string | Uint8Array): Buffer {
  const body = data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(data, "utf8");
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
 * a flush or an empty one too, is charged to `budget` (its bytes as commands, and a line) before
 * it is kept.
 */
export function readPktLines(buf: Buffer, start: number, budget: Budget): PktLines {
  const lines: Buffer[] = [];
  let p = start;

  while (p + 4 <= buf.length) {
    const head = buf.subarray(p, p + 4).toString("latin1");

    // Four hex digits exactly, as git's packet_length: parseInt alone takes "00zz" as 0.
    if (!/^[0-9a-fA-F]{4}$/.test(head)) throw new InputError(`bad pkt-line length at ${p}`);

    const len = Number.parseInt(head, 16);

    budget.charge("commands", Math.max(4, len));
    budget.charge("lines", 1);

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

