import { SINGLE_BODY_BUFFER_BYTES } from "./limits.js";
// Holds streamed request bytes until the pack reader can take them as one buffer.

export class BodyBytes {
  readonly #buffer: ArrayBuffer | undefined;
  readonly #parts: Buffer[] = [];

  constructor(max: number) {
    // Keep the usual push in one allocation without counting its full limit as resident memory.
    if (max >= 0 && max <= SINGLE_BODY_BUFFER_BYTES) this.#buffer = new ArrayBuffer(0, { maxByteLength: Math.floor(max) });
  }

  append(bytes: Uint8Array): void {
    const buffer = this.#buffer;

    if (!buffer) {
      this.#parts.push(Buffer.from(bytes));

      return;
    }

    const offset = buffer.byteLength;

    buffer.resize(offset + bytes.byteLength);
    new Uint8Array(buffer, offset).set(bytes);
  }

  bytes(): Buffer {
    return this.#buffer ? Buffer.from(this.#buffer) : Buffer.concat(this.#parts);
  }
}
