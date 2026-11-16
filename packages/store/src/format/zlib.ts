// zlib as git uses it: every object is compressed on its own.
import { type ZlibOptions, deflateSync, inflateSync } from "node:zlib";

// zlib's sync calls allocate output in chunks of 16 KiB by default, so inflating 30,000 small
// objects makes ~500 MB of garbage faster than the collector frees it. The pack header gives each
// entry's exact size, so the output buffer is sized to fit.
export const fit = (size: number): ZlibOptions => ({ chunkSize: Math.max(64, size + 1) });

/** Compresses an object's content as we store it: fast, since storage is cheap and pushes are not. */
export const compress = (data: Uint8Array) => deflateSync(data, { level: 1, ...fit(data.length) });

/** Decompresses a stored object of `size` bytes. */
export const decompress = (z: Uint8Array, size: number) => inflateSync(z, fit(size));
