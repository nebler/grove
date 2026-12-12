import { ZLIB_CHUNK_BYTES } from "../limits.js";
import { type ZlibOptions, constants, deflateSync, inflateSync } from "node:zlib";

const FILE_API_DEFLATE_LEVEL = 1;

const outputChunkBytes = (size: number) => Math.min(ZLIB_CHUNK_BYTES, Math.max(64, size + 1));

const inflateOptions = (size: number, chunkSize: number): ZlibOptions => ({ chunkSize, maxOutputLength: Math.max(1, size) });

export const compress = (data: Uint8Array) => deflateSync(data, { level: FILE_API_DEFLATE_LEVEL, chunkSize: outputChunkBytes(data.length) });

function inflateWithOutputLimit<T>(size: number, inflate: () => T): T {
  try {
    return inflate();
  } catch (e) {
    if (e instanceof RangeError) throw new Error(`zlib stream makes more than the ${size} bytes it should`);

    throw e;
  }
}

export function decompress(z: Uint8Array, size: number, chunkSize = outputChunkBytes(size)): Buffer {
  const data = inflateWithOutputLimit(size, () => inflateSync(z, inflateOptions(size, chunkSize)));

  if (data.length !== size) throw new Error(`zlib stream makes ${data.length} bytes, expected ${size}`);

  return data;
}

export function inflatedPrefix(z: Uint8Array, most: number): Buffer | null {
  try {
    return inflateSync(z, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: most });
  } catch (e) {
    if (e instanceof RangeError) return null;

    throw e;
  }
}
