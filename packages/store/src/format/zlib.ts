// zlib as git uses it: every object is compressed on its own.
import { type ZlibOptions, constants, createInflate, deflateSync, inflateSync } from "node:zlib";

// zlib's sync calls allocate output in chunks of 16 KiB by default, so inflating 30,000 small
// objects makes ~500 MB of garbage faster than the collector frees it. An object's size is known,
// so the first chunk is sized to fit; capped, so a size a pack claims allocates no more than this
// before the stream proves it.
const MAX_CHUNK = 1 << 20;

const chunk = (size: number) => Math.min(MAX_CHUNK, Math.max(64, size + 1));

/**
 * Options to inflate a stream that should make `size` bytes. `maxOutputLength` is what bounds
 * the output (`chunkSize` only sizes allocations): a stream that makes more throws
 * ERR_BUFFER_TOO_LARGE before it is held.
 */
const inflateOptions = (size: number): ZlibOptions => ({ chunkSize: chunk(size), maxOutputLength: Math.max(1, size) });

/** Compresses an object's content as we store it: fast, since storage is cheap and pushes are not. */
export const compress = (data: Uint8Array) => deflateSync(data, { level: 1, chunkSize: chunk(data.length) });

/** Runs an inflate bounded by `inflateOptions(size)`, naming what an overflow means. */
function bounded<T>(size: number, inflate: () => T): T {
  try {
    return inflate();
  } catch (e) {
    if (e instanceof RangeError) throw new Error(`zlib stream makes more than the ${size} bytes it should`);

    throw e;
  }
}

/** Decompresses an object of `size` bytes; a stream that makes another size throws. */
export function decompress(z: Uint8Array, size: number): Buffer {
  const data = bounded(size, () => inflateSync(z, inflateOptions(size)));

  if (data.length !== size) throw new Error(`zlib stream makes ${data.length} bytes, expected ${size}`);

  return data;
}

/** The first output chunk. Published tags were already checked in full. */
export function inflatePrefix(z: Uint8Array, chunkSize: number, partial: boolean): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const stream = createInflate({ chunkSize, finishFlush: partial ? constants.Z_SYNC_FLUSH : constants.Z_FINISH });

    stream.once("error", reject);
    stream.once("end", () => resolve(Buffer.alloc(0)));
    stream.once("data", (prefix: Buffer) => {
      stream.destroy();
      resolve(prefix);
    });
    stream.end(z);
  });
}
