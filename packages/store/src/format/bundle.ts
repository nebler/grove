// A git bundle (v2): the refs, then one pack of everything they reach. What a clone of a whole
// repository carries from one host to another; `git bundle verify` reads the same bytes.
const SIGNATURE = "# v2 git bundle\n";

export function bundleHead(refs: Map<string, string>): Buffer {
  return Buffer.from(`${SIGNATURE}${[...refs].map(([name, oid]) => `${oid} ${name}\n`).join("")}\n`);
}

export interface Bundle {
  refs: Map<string, string>;
  pack: Buffer;
}

/** UTF-8 that refuses what is not: a ref name decoded with replacement characters would name another ref. */
const strict = new TextDecoder("utf-8", { fatal: true });

/**
 * The refs and the pack of a bundle bundleHead began; a bundle with prerequisites is refused, a
 * clone has none, and so is a ref name that is not UTF-8, which the store, keying refs by string,
 * cannot hold.
 */
export function parseBundle(b: Buffer): Bundle {
  if (b.subarray(0, SIGNATURE.length).toString() !== SIGNATURE) throw new Error("not a v2 git bundle");

  const refs = new Map<string, string>();

  for (let p = SIGNATURE.length; ;) {
    const end = b.indexOf(10, p);

    if (end < 0) throw new Error("a bundle's refs end without a blank line");

    if (end === p) return { refs, pack: b.subarray(end + 1) };

    const m = /^([0-9a-f]{40}) (\S+)$/.exec(utf8(b.subarray(p, end)));

    if (!m?.[1] || !m[2]) throw new Error("a bundle line that isn't a ref");

    refs.set(m[2], m[1]);
    p = end + 1;
  }
}

/** `line` decoded as UTF-8, or an error naming it a ref name that is not. */
function utf8(line: Buffer): string {
  try {
    return strict.decode(line);
  } catch {
    throw new Error("a bundle's ref name is not UTF-8");
  }
}
