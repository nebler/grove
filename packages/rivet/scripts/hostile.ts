// Writes a hostile or unusual git request body to stdout, for scripts/e2e.sh to send with curl.
// It builds the bytes itself (node:crypto, node:zlib), not with grove's code under test.
//   bomb <GiB>         push: one blob whose header says 1 byte, its stream inflates to <GiB> of zeros
//   bases <n>          push: n blobs of 30 MiB of zeros, then a delta of each: all held at once
//   dangling           push: refs/heads/dangling at a commit whose tree is missing
//   on-dangling        push: refs/heads/on-dangling at a whole commit whose parent is that commit
//   blob-branch        push: refs/heads/blobby at a blob
//   gzip-fetch <GiB>   fetch: a gzip body that inflates to <GiB> of zeros
//   v0-fetch <oid>     fetch: protocol v0, want <oid> with no side-band capability
import { createHash } from "node:crypto";
import { createDeflate, createGzip, deflateSync } from "node:zlib";

const ZERO = "0".repeat(40);
const MIB = 1 << 20;

const pkt = (s: string | Buffer) => {
  const body = Buffer.from(s);

  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, "0")), body]);
};

const FLUSH = Buffer.from("0000");

const oidOf = (type: string, data: Buffer) => createHash("sha1").update(`${type} ${data.length}\0`).update(data).digest("hex");

/** A pack entry's header: its type number and size, 7 bits a byte after the first 4. */
function entryHeader(kind: number, size: number): Buffer {
  const out = [(kind << 4) | (size & 15)];

  for (let rest = Math.floor(size / 16); rest > 0; rest = Math.floor(rest / 128)) {
    out[out.length - 1] = (out.at(-1) ?? 0) | 0x80;
    out.push(rest & 0x7f);
  }

  return Buffer.from(out);
}

function pack(entries: Buffer[]): Buffer {
  const head = Buffer.alloc(12);

  head.write("PACK");
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(entries.length, 8);

  const body = Buffer.concat([head, ...entries]);

  return Buffer.concat([body, createHash("sha1").update(body).digest()]);
}

const whole = (kind: number, data: Buffer) => Buffer.concat([entryHeader(kind, data.length), deflateSync(data)]);

const pushBody = (ref: string, to: string, p: Buffer) => Buffer.concat([pkt(`${ZERO} ${to} ${ref}\0report-status\n`), FLUSH, p]);

/** The zlib stream of `bytes` zero bytes, made 64 MiB at a time. */
async function zeros(bytes: number, gzip: boolean): Promise<Buffer> {
  const z = gzip ? createGzip({ level: 9 }) : createDeflate({ level: 9 });
  const out: Buffer[] = [];
  const block = Buffer.alloc(64 * MIB);

  z.on("data", (c: Buffer) => out.push(c));

  const ended = new Promise((resolve) => z.on("end", resolve));

  for (let left = bytes; left > 0; left -= block.length) {
    if (!z.write(block.subarray(0, Math.min(left, block.length)))) await new Promise((resolve) => z.once("drain", resolve));
  }

  z.end();
  await ended;

  return Buffer.concat(out);
}

const commit = (tree: string, parents: string[]) =>
  Buffer.from([`tree ${tree}`, ...parents.map((p) => `parent ${p}`), "author t <t@t> 0 +0000", "committer t <t@t> 0 +0000", "", "x", ""].join("\n"));

const dangling = commit("1".repeat(40), []);

async function body(kind: string, arg: string): Promise<Buffer> {
  if (kind === "bomb") {
    const blob = Buffer.concat([entryHeader(3, 1), await zeros(Number(arg) * 1024 * MIB, false)]);

    return pushBody("refs/heads/bomb", "1".repeat(40), pack([blob]));
  }

  if (kind === "bases") {
    const size = 30 * MIB;
    const z = await zeros(size, false);
    const bases = Array.from({ length: Number(arg) }, () => Buffer.concat([entryHeader(3, size), z]));
    // A delta: the base's size and the result's (git varints), then one inserted byte.
    const delta = Buffer.from([0x80, 0x80, 0x80, 0x0f, 1, 1, 0x78]);
    const deltas: Buffer[] = [];
    let at = 12 + bases.reduce((n, b) => n + b.length, 0);
    let base = 12;

    for (const b of bases) {
      // An ofs-delta names its base by the distance back, in git's base-128 with +1 per byte.
      const distance = at - base;
      const ofs = [distance & 127];

      for (let rest = Math.floor(distance / 128); rest > 0; rest = Math.floor(rest / 128)) ofs.unshift(128 | (--rest & 127));

      const entry = Buffer.concat([entryHeader(6, delta.length), Buffer.from(ofs), deflateSync(delta)]);

      deltas.push(entry);
      at += entry.length;
      base += b.length;
    }

    return pushBody("refs/heads/bases", oidOf("blob", Buffer.from("x")), pack([...bases, ...deltas]));
  }

  if (kind === "dangling") return pushBody("refs/heads/dangling", oidOf("commit", dangling), pack([whole(1, dangling)]));

  if (kind === "on-dangling") {
    const tree = Buffer.alloc(0);
    const child = commit(oidOf("tree", tree), [oidOf("commit", dangling)]);

    return pushBody("refs/heads/on-dangling", oidOf("commit", child), pack([whole(2, tree), whole(1, child)]));
  }

  if (kind === "blob-branch") {
    const blob = Buffer.from("not a commit\n");

    return pushBody("refs/heads/blobby", oidOf("blob", blob), pack([whole(3, blob)]));
  }

  if (kind === "gzip-fetch") return zeros(Number(arg) * 1024 * MIB, true);

  if (kind === "v0-fetch") return Buffer.concat([pkt(`want ${arg} ofs-delta\n`), FLUSH, pkt("done\n")]);

  throw new Error(`unknown kind ${kind}`);
}

const [kind = "", arg = ""] = process.argv.slice(2);

process.stdout.write(await body(kind, arg));
