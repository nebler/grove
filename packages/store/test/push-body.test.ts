import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";
import { FLUSH, pkt } from "../src/format/requests.js";
import { commandsOf } from "../src/git-http.js";
import { pushMeter } from "../src/meter.js";
import { blobEntry, pack } from "./packs.js";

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

});
