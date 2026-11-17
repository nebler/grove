// Fetches over git's smart HTTP: protocol v2 (ls-refs, and fetch with negotiation), and v0/v1
// for old clients (no negotiation: the whole history is sent).
import { InputError, LimitError } from "./errors.js";
import { DELIM, FLUSH, pkt, readPktLines, sideband } from "./format/pktline.js";
import type { Meter } from "./meter.js";
import type { Repository } from "./repository.js";
import { UPLOAD_RESULT, bytes, text } from "./responses.js";
import type { PackStream, SendOptions } from "./send.js";
import { fullRef } from "./storage.js";

const prefixed = (lines: string[], prefix: string) => lines.flatMap((l) => (l.startsWith(prefix) ? [l.slice(prefix.length)] : []));

/**
 * How the pack travels after the negotiation: in side-band packets of at most `packet` bytes
 * (band 1), or raw, for a protocol v0/v1 client that asked for no side-band.
 */
type Framing = { packet: number } | "raw";

const SIDE_BAND_64K = { packet: 65520 };

/** v1's choice is the client's: side-band-64k, side-band (1000-byte packets), or neither. */
function framingOf(caps: string[]): Framing {
  if (caps.includes("side-band-64k")) return SIDE_BAND_64K;

  return caps.includes("side-band") ? { packet: 1000 } : "raw";
}

/** The pack in side-band packets, gathered 1 MiB at a time, then a flush. */
async function* sidebandPack(pack: PackStream, packet: number): AsyncGenerator<Buffer> {
  let buf: Buffer[] = [];
  let size = 0;

  for await (const chunk of pack.chunks) {
    buf.push(chunk);
    size += chunk.length;

    if (size >= 1 << 20) {
      yield* sideband(1, Buffer.concat(buf), packet);
      buf = [];
      size = 0;
    }
  }

  if (size) yield* sideband(1, Buffer.concat(buf), packet);

  yield FLUSH;
}

function streamResponse(before: Buffer, pack: PackStream, framing: Framing): Response {
  const parts = framing === "raw" ? pack.chunks : sidebandPack(pack, framing.packet);
  let started = false;

  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (!started) {
        started = true;
        ctl.enqueue(before);

        return;
      }

      const { value, done } = await parts.next();

      if (done) ctl.close();
      else ctl.enqueue(value);
    },
    async cancel() {
      await parts.return(undefined);
    },
  });

  return new Response(body, { headers: { "content-type": UPLOAD_RESULT } });
}

// ls-refs.c's TOO_MANY_PREFIXES: from this many on, git ignores them and sends every ref.
const TOO_MANY_PREFIXES = 65536;

/**
 * Whether a name starts with one of `prefixes`, in O(log n) per name. Once the prefixes that
 * start with another are left out, the only one that can start a name is the greatest one not
 * after it: any string between a prefix and a name it starts starts with that prefix too.
 */
function prefixMatcher(prefixes: string[]): (name: string) => boolean {
  if (prefixes.length === 0 || prefixes.length >= TOO_MANY_PREFIXES) return () => true;

  const kept: string[] = [];

  for (const p of prefixes.toSorted()) {
    const last = kept.at(-1);

    if (last === undefined || !p.startsWith(last)) kept.push(p);
  }

  return (name) => {
    let [lo, hi] = [0, kept.length];

    while (lo < hi) {
      const mid = (lo + hi) >> 1;

      if ((kept[mid] ?? "") <= name) lo = mid + 1;
      else hi = mid;
    }

    return lo > 0 && name.startsWith(kept[lo - 1] ?? "");
  };
}

/** `ls-refs`: the refs, HEAD as a symref, and peeled tags if asked. */
async function lsRefs(repo: Repository, args: string[], defaultBranch: string, meter: Meter): Promise<Response> {
  const refs = await repo.refs(meter);
  const wanted = prefixMatcher(prefixed(args, "ref-prefix "));
  const target = fullRef(defaultBranch);
  const out: string[] = [];

  if (wanted("HEAD")) {
    const h = refs.get(target);
    const sym = args.includes("symrefs") ? ` symref-target:${target}` : "";

    if (h) out.push(`${h} HEAD${sym}`);
    else if (args.includes("unborn")) out.push(`unborn HEAD symref-target:${target}`);
  }

  const peel = args.includes("peel");

  for (const [n, o] of refs) {
    if (!wanted(n)) continue;

    const peeled = peel && n.startsWith("refs/tags/") ? await repo.peel(o, meter) : null;

    out.push(`${o} ${n}${peeled ? ` peeled:${peeled}` : ""}`);
  }

  return bytes(Buffer.concat([...out.map((l) => pkt(`${l}\n`)), FLUSH]), UPLOAD_RESULT);
}

const sendOptions = (args: string[]): SendOptions => ({
  ofs: args.includes("ofs-delta"),
  thin: args.includes("thin-pack"),
  includeTag: args.includes("include-tag"),
});

/** Protocol v2: `command=ls-refs` or `command=fetch`. */
async function uploadPackV2(repo: Repository, body: Buffer, defaultBranch: string, meter: Meter): Promise<Response> {
  const { lines } = readPktLines(body, 0, meter);
  const i = lines.indexOf(DELIM);
  const head = (i < 0 ? lines : lines.slice(0, i)).map((l) => l.toString("utf8").trim());
  const args = (i < 0 ? [] : lines.slice(i + 1)).map((l) => l.toString("utf8").trim());
  const command = prefixed(head, "command=")[0];

  if (command === "ls-refs") return lsRefs(repo, args, defaultBranch, meter);

  if (command !== "fetch") return text(`unknown command ${command?.slice(0, 100)}`, 400);

  const wants = prefixed(args, "want ");
  const common = await repo.have(prefixed(args, "have "), meter);

  if (args.includes("done")) return streamResponse(pkt("packfile\n"), await repo.send(wants, common, sendOptions(args), meter), SIDE_BAND_64K);

  const acks = [pkt("acknowledgments\n"), ...(common.length ? common.map((o) => pkt(`ACK ${o}\n`)) : [pkt("NAK\n")])];

  if (common.length === 0) return bytes(Buffer.concat([...acks, FLUSH]), UPLOAD_RESULT);

  const pack = await repo.send(wants, common, sendOptions(args), meter);

  return streamResponse(Buffer.concat([...acks, pkt("ready\n"), DELIM, pkt("packfile\n")]), pack, SIDE_BAND_64K);
}

/** Protocol v1 (old clients): no negotiation, so the whole history is sent. */
async function uploadPackV1(repo: Repository, body: Buffer, meter: Meter): Promise<Response> {
  const first = readPktLines(body, 0, meter);
  const said = first.lines.map((l) => l.toString("utf8").trim());
  const wants = prefixed(said, "want ").flatMap((s) => s.split(" ").slice(0, 1));
  // The haves after the wants' flush are ignored: v1 gets the whole history.
  const rest = readPktLines(body, first.end, meter);

  if (!rest.lines.some((l) => l.toString("latin1").trim() === "done")) return bytes(pkt("NAK\n"), UPLOAD_RESULT);

  // v1 puts the client's capabilities after the first want; we don't advertise thin-pack there.
  const caps = said[0]?.split(" ").slice(2) ?? [];

  return streamResponse(pkt("NAK\n"), await repo.send(wants, [], { ofs: caps.includes("ofs-delta"), thin: false }, meter), framingOf(caps));
}

/** A fetch: protocol v2's `ls-refs` or `fetch`, or v0/v1's wants and done. A want no ref reaches gets git's ERR line. */
export async function uploadPack(repo: Repository, body: Buffer, defaultBranch: string, v2: boolean, meter: Meter): Promise<Response> {
  try {
    return await (v2 ? uploadPackV2(repo, body, defaultBranch, meter) : uploadPackV1(repo, body, meter));
  } catch (e) {
    // A message may echo what the client sent: a short prefix of it is enough.
    if (e instanceof InputError || e instanceof LimitError) return bytes(pkt(`ERR upload-pack: ${e.message.slice(0, 1000)}\n`), UPLOAD_RESULT);

    throw e;
  }
}

