const SIGNATURE = "# v2 git bundle\n";

export function bundleHead(refs: Map<string, string>): Buffer {
  return Buffer.from(`${SIGNATURE}${[...refs].map(([name, oid]) => `${oid} ${name}\n`).join("")}\n`);
}

export interface Bundle {
  refs: Map<string, string>;
  pack: Buffer;
}

const strict = new TextDecoder("utf-8", { fatal: true });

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

function utf8(line: Buffer): string {
  try {
    return strict.decode(line);
  } catch {
    throw new Error("a bundle's ref name is not UTF-8");
  }
}
