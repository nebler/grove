// zlib as git uses it: every object is compressed on its own.
import { ZLIB_CHUNK_BYTES } from "../limits.js";
import { type ZlibOptions, deflateSync, inflateSync } from "node:zlib";

// zlib's sync calls allocate output in chunks of 16 KiB by default, so inflating 30,000 small
// objects makes ~500 MB of garbage faster than the collector frees it. An object's size is known,
// so the first chunk is sized to fit; capped, so a size a pack claims allocates no more than this
// before the stream proves it.

const outputChunkBytes = (size: number) => Math.min(ZLIB_CHUNK_BYTES, Math.max(64, size + 1));

/**
 * Options to inflate a stream that should make `size` bytes. `maxOutputLength` is what bounds
 * the output (`chunkSize` only sizes allocations): a stream that makes more throws
 * ERR_BUFFER_TOO_LARGE before it is held.
 */
const inflateOptions = (size: number): ZlibOptions => ({ chunkSize: outputChunkBytes(size), maxOutputLength: Math.max(1, size) });

/** Compresses file API objects at level 1 to keep writes fast. */
export const compress = (data: Uint8Array) => deflateSync(data, { level: 1, chunkSize: outputChunkBytes(data.length) });

/** Runs an inflate bounded by `inflateOptions(size)`, naming what an overflow means. */
function inflateWithOutputLimit<T>(size: number, inflate: () => T): T {
  try {
    return inflate();
  } catch (e) {
    if (e instanceof RangeError) throw new Error(`zlib stream makes more than the ${size} bytes it should`);

    throw e;
  }
}

/** Decompresses an object of `size` bytes; a stream that makes another size throws. */
export function decompress(z: Uint8Array, size: number): Buffer {
  const data = inflateWithOutputLimit(size, () => inflateSync(z, inflateOptions(size)));

  if (data.length !== size) throw new Error(`zlib stream makes ${data.length} bytes, expected ${size}`);

  return data;
}
