import assert from "node:assert/strict";
import { gateOf } from "../src/sql.js";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { Db } from "../src/db.js";
import { FLUSH, pkt, readPush } from "../src/format/requests.js";
import { commandsOf, gitHttp } from "../src/git-http.js";
import { PushBody } from "../src/http-body.js";
import { pushMeter, unmetered } from "../src/meter.js";
import { PackWriter } from "../src/packs.js";
import { Repository } from "../src/repository.js";
import type { Sql } from "../src/sql.js";
import { blobEntry, pack } from "./packs.js";
import { memorySql } from "./sqlite.js";

const ZERO = "0".repeat(40);

function copiedDuring<T>(run: () => Promise<T>): Promise<{ result: T; copied: number }> {
  const concat = Buffer.concat;
  const set = Uint8Array.prototype.set;
  const copy = Buffer.prototype.copy;
  let copied = 0;

  Buffer.concat = (list, length) => {
    const out = concat(list, length);

    copied += out.length;

    return out;
  };

  Uint8Array.prototype.set = function (this: Uint8Array, from: ArrayLike<number>, offset?: number) {
    copied += from.length;

    return set.call(this, from, offset);
  };

  Buffer.prototype.copy = function (this: Buffer, target: Uint8Array, ...rest: number[]) {
    const n = copy.call(this, target, ...rest);

    copied += n;

    return n;
  };

  return run().then((result) => ({ result, copied })).finally(() => {
    Buffer.concat = concat;
    Uint8Array.prototype.set = set;
    Buffer.prototype.copy = copy;
  });
}

async function* each(chunks: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const c of chunks) yield c;
}

describe("a push's body between the socket and the stream", () => {
  it("copies its ref commands once, though they arrive a byte at a time", async () => {
    const commands = Array.from({ length: 200 }, (_, i) => pkt(`${ZERO} ${ZERO} refs/heads/r${i}${i === 0 ? "\0report-status" : ""}\n`));
    const body = Buffer.concat([...commands, FLUSH]);
    const bytes = Array.from(body, (b) => Uint8Array.of(b));
    const { result, copied } = await copiedDuring(() => commandsOf(each(bytes), pushMeter(), 1 << 20));

    assert.equal(result.pushed.commands.length, 200);
    assert.ok(copied <= 4 * body.length, `${copied} bytes copied for ${body.length} of commands`);
  });

  it("copies none of a host's piece that holds the commands and the pack, and hands the pack on as a view of it", async () => {
    const commands = Buffer.concat([pkt(`${ZERO} ${"1".repeat(40)} refs/tags/t\0report-status\n`), FLUSH]);
    const packed = pack([blobEntry(randomBytes(2 << 20))]);
    const wire = new Uint8Array(Buffer.concat([commands, packed]));
    const { result, copied } = await copiedDuring(() => commandsOf(each([wire]), pushMeter(), 1024));

    assert.equal(copied, 0);
    assert.ok(result.tail.every((piece) => piece.buffer === wire.buffer));
    assert.deepEqual(Buffer.concat(result.tail), packed);
  });

  it("refuses commands past the limit having copied no more than the limit and a pkt-line", async () => {
    const commands = Array.from({ length: 200 }, (_, i) => pkt(`${ZERO} ${ZERO} refs/heads/r${i}\n`));
    const body = Buffer.concat([...commands, FLUSH]);
    const bytes = Array.from(body, (b) => Uint8Array.of(b));
    const { result: refused, copied } = await copiedDuring(() => commandsOf(each(bytes), pushMeter(), 1024).then(() => "taken", (e: Error) => e.message));

    assert.equal(refused, "ref updates over 1 KiB");
    assert.ok(copied <= 2 * (1024 + 65520), `${copied} bytes copied`);
  });

  it("keeps a pack's bytes in a buffer of its own, however small the pieces it is handed", async () => {
    const sql = memorySql();

    await new Repository(sql).init({ defaultBranch: "main" });

    const writer = new PackWriter(new Db(gateOf(sql), unmetered()));
    const pieces = Array.from({ length: 100_000 }, () => Uint8Array.of(1));

    for (const piece of pieces) await writer.append(piece);

    for (const piece of pieces) piece.fill(2);

    const id = await writer.end();
    const [stored] = await sql.execute<{ hex: string }>("SELECT group_concat(hex(z), '') AS hex FROM (SELECT z FROM pack_chunks WHERE pack = ? ORDER BY seq)", id ?? 0);

    assert.deepEqual(Buffer.from(stored?.hex ?? "", "hex"), Buffer.alloc(100_000, 1));
  });

  it("answers read-backs from the 14 MiB of blocks it holds, the newest written or read, and fetches older blocks' rows once, 4 to a query", async () => {
    const sql = memorySql();

    await new Repository(sql).init({ defaultBranch: "main" });

    let queries = 0;

    const counted: Sql = {
      execute: (q, ...p) => {
        if (/^SELECT .*pack_chunks/s.test(q)) queries++;

        return sql.execute(q, ...p);
      },
      transaction: (fn) => sql.transaction(fn),
    };

    const writer = new PackWriter(new Db(gateOf(counted), unmetered()));
    const written = randomBytes(33 << 20);

    for (let at = 0; at < written.length; at += 65536) await writer.append(written.subarray(at, at + 65536));

    const reads = [[(33 << 20) - (3 << 20), 3 << 20], [(20 << 20) + 5, 1000], [100, 1 << 20], [200, 300 << 10], [(1 << 20) - 7, 7]];
    const seen: [boolean, number][] = [];

    for (const [at = 0, len = 0] of reads) seen.push([(await writer.read(at, len)).equals(written.subarray(at, at + len)), queries]);

    assert.deepEqual(seen, [[true, 0], [true, 0], [true, 2], [true, 2], [true, 2]]);
  });

  it("counts a gzip body's own bytes against the limit, though they inflate to little or nothing", async () => {
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 1024, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 } });

    await repo.init({ defaultBranch: "main" });

    const raw = Buffer.concat([pkt(`${ZERO} ${ZERO} refs/heads/main\0report-status\n`), FLUSH]);
    const zipped = gzipSync(raw);
    const named = Buffer.from(zipped.subarray(0, 10));

    named[3] = 8;

    const longName = Buffer.concat([named, Buffer.alloc(2048, 65), Buffer.from([0]), zipped.subarray(10)]);
    const once = await gitHttp(repo, new Request("http://x/r.git/git-receive-pack", { method: "POST", headers: { "content-encoding": "gzip" }, body: longName }), { read: true, write: true });
    let sent = 0;

    const endless = new ReadableStream<Uint8Array>({
      pull(ctl) {
        ctl.enqueue(sent === 0 ? named : new Uint8Array(4096).fill(65));
        sent += sent === 0 ? named.length : 4096;
      },
    });

    // SAFETY: Node supports duplex: "half" for streaming request bodies.
    const request = new Request("http://x/r.git/git-receive-pack", { method: "POST", headers: { "content-encoding": "gzip" }, body: endless, duplex: "half" } as RequestInit);
    const never = await gitHttp(repo, request, { read: true, write: true });

    assert.deepEqual([once.push?.unpack, never.push?.unpack], ["push is over the limit of 0.0009765625 MiB", "push is over the limit of 0.0009765625 MiB"]);
    assert.ok(sent <= 1024 + 2 * 4096 + 16 * 4096, `${sent} bytes read of a body that inflates to nothing`);
  });

  it("reads the rest of a gzip body it refused for inflating past the limit, within twice the limit, so the client hears the refusal", async () => {
    const repo = new Repository(memorySql(), { limits: { maxPushBytes: 32 << 10, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 } });

    await repo.init({ defaultBranch: "main" });

    const zipped = gzipSync(Buffer.concat([pkt(`${ZERO} ${ZERO} refs/heads/main\0report-status\n`), FLUSH, Buffer.alloc(48 << 20)]));
    let at = 0;

    const body = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (at >= zipped.length) return ctl.close();

        ctl.enqueue(new Uint8Array(zipped.subarray(at, at + 1024)));
        at += 1024;
      },
    });

    // SAFETY: Node supports duplex: "half" for streaming request bodies.
    const request = new Request("http://x/r.git/git-receive-pack", { method: "POST", headers: { "content-encoding": "gzip" }, body, duplex: "half" } as RequestInit);
    const { push } = await gitHttp(repo, request, { read: true, write: true });

    assert.deepEqual([push?.unpack, at >= zipped.length], ["push is over the limit of 0.03125 MiB", true]);
  });

  it("takes a gzip body's pieces from the host only as it inflates them, a few ahead at most", async () => {
    const zipped = gzipSync(randomBytes(8 << 20));
    let pulled = 0;

    const wire = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (pulled * 65536 >= zipped.length) return ctl.close();

        ctl.enqueue(new Uint8Array(zipped.subarray(pulled * 65536, (pulled + 1) * 65536)));
        pulled++;
      },
    }, { highWaterMark: 0 });

    // SAFETY: Node supports duplex: "half" for streaming request bodies.
    const body = new PushBody(new Request("http://x/r.git/git-receive-pack", { method: "POST", headers: { "content-encoding": "gzip" }, body: wire, duplex: "half" } as RequestInit), 64 << 20, { totalMs: 60_000 });
    const chunks = body.chunks();
    let inflated = 0;

    while (inflated < 1 << 20) inflated += (await chunks.next()).value?.length ?? Infinity;

    await new Promise((resolve) => setTimeout(resolve, 50));

    const ahead = pulled - Math.ceil(inflated / 65536);

    await chunks.return(undefined);
    await body.close();
    assert.ok(ahead <= 4, `${ahead} pieces taken ahead of what was inflated`);
  });

  it("reads, a byte at a time, the largest commands the limit admits whole, and refuses one more", async () => {
    const line = (i: number) => pkt(`${ZERO} ${"1".repeat(40)} refs/heads/r${i}${i === 0 ? "\0report-status" : ""}\n`);
    const body = (n: number) => Buffer.concat([...Array.from({ length: n }, (_, i) => line(i)), FLUSH]);

    const fits = (n: number) => {
      try {
        return readPush(body(n), pushMeter(), 1024).commands.length === n;
      } catch {
        return false;
      }
    };

    let most = 1;

    while (fits(most + 1)) most++;

    const read = await commandsOf(each(Array.from(body(most), (b) => Uint8Array.of(b))), pushMeter(), 1024);
    const refused = await commandsOf(each(Array.from(body(most + 1), (b) => Uint8Array.of(b))), pushMeter(), 1024).then(() => "read", (e: Error) => e.message);

    assert.deepEqual([read.pushed.commands.length, read.tail, refused], [most, [], "ref updates over 1 KiB"]);
  });

  it("lands a body, plain or gzipped, at exactly the limit, and refuses it a byte under", async () => {
    const sent = pack([blobEntry(randomBytes(64 << 10))]);
    const last = Buffer.concat([pkt(`${ZERO} ${"1".repeat(40)} refs/tags/t\0report-status\n`), FLUSH]);
    const plain = Buffer.concat([last, sent]);
    const zipped = gzipSync(plain);
    const results: (string | undefined)[] = [];

    for (const [body, gzip, max] of [[plain, false, plain.length], [plain, false, plain.length - 1], [zipped, true, Math.max(plain.length, zipped.length)], [zipped, true, Math.max(plain.length, zipped.length) - 1]] as const) {
      const repo = new Repository(memorySql(), { limits: { maxPushBytes: max, maxObjects: 50_000, maxFileBytes: 32 << 20, maxRefBytes: 1 << 20 } });

      await repo.init({ defaultBranch: "main" });

      const request = new Request("http://x/r.git/git-receive-pack", { method: "POST", headers: gzip ? { "content-encoding": "gzip" } : {}, body: new Uint8Array(body) });

      results.push((await gitHttp(repo, request, { read: true, write: true })).push?.unpack);
    }

    assert.deepEqual(results.map((r) => r?.startsWith("push is over the limit") ? "over" : r), ["ok", "over", "ok", "over"]);
  });
});
