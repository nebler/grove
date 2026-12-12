import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep, setImmediate as turn } from "node:timers/promises";
import { it } from "node:test";
import { asyncGeneratorToReadableStream, pumped } from "../src/pumped.js";

const FRAMED_RUN_BYTES = (1 << 20) + 85;

const filled = (bytes: number, value: number) => new Uint8Array(bytes).fill(value);

function streamed(chunks: Uint8Array[], onCancel: (reason: Error) => void = () => undefined): Response {
  let next = 0;

  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      const chunk = chunks[next++];

      if (chunk) ctl.enqueue(chunk);
      else ctl.close();
    },
    cancel: onCancel,
  });

  return new Response(body, { status: 206, statusText: "Partial Content", headers: { "content-type": "application/x-git-upload-pack-result" } });
}

async function readOneAtATime(response: Response): Promise<{ bytes: Buffer; buffers: number[] }> {
  const reader = response.body?.getReader();
  const copies: Buffer[] = [];
  const buffers = new Set<ArrayBufferLike>();

  assert.ok(reader);

  for (;;) {
    const next = await reader.read();

    if (next.done) break;

    await turn();
    copies.push(Buffer.from(next.value));
    buffers.add(next.value.buffer);
  }

  return { bytes: Buffer.concat(copies), buffers: [...buffers].map((b) => b.byteLength) };
}

it("a body read one chunk at a time arrives whole, a chunk over 2 MiB in pieces", async () => {
  const chunks = [filled(8, 1), filled(FRAMED_RUN_BYTES, 2), filled(0, 3), filled(5 << 20, 4), filled(100, 5)];
  const { bytes } = await readOneAtATime(pumped(streamed(chunks)));

  assert.ok(bytes.equals(Buffer.concat(chunks)));
});

it("a body of 100 MiB in framed runs is handed over in two buffers, of 8 bytes and of one framed run", async () => {
  const run = filled(FRAMED_RUN_BYTES, 7);
  const { bytes, buffers } = await readOneAtATime(pumped(streamed([filled(8, 1), ...Array.from({ length: 100 }, () => run)])));

  assert.deepEqual({ bytes: bytes.length, buffers }, { bytes: 8 + 100 * FRAMED_RUN_BYTES, buffers: [8, FRAMED_RUN_BYTES] });
});

it("a body whose chunks grow a byte at a time is handed over in buffers that double, the last of 2 MiB", async () => {
  const chunks = Array.from({ length: 40 }, (_, i) => filled((1 << 20) + i, i));
  const { bytes, buffers } = await readOneAtATime(pumped(streamed([...chunks, filled(3 << 20, 9)])));

  assert.ok(bytes.equals(Buffer.concat([...chunks, filled(3 << 20, 9)])));
  assert.deepEqual(buffers, [1 << 20, 2 << 20]);
});

it("a chunk handed over is not written again until the next is asked for", async () => {
  const reader = pumped(streamed([filled(64, 1), filled(64, 2), filled(64, 3)])).body?.getReader();

  assert.ok(reader);

  const first = (await reader.read()).value;

  for (let i = 0; i < 10; i++) await turn();

  assert.deepEqual(first, Buffer.alloc(64, 1));
  await reader.cancel();
});

it("a response keeps its status and its headers, and one without a body is returned as it is", async () => {
  const sent = pumped(streamed([filled(4, 1)]));
  const empty = new Response(null, { status: 204 });

  assert.deepEqual([sent.status, sent.statusText, [...sent.headers]], [206, "Partial Content", [["content-type", "application/x-git-upload-pack-result"]]]);
  assert.equal(pumped(empty), empty);
});

it("cancelling a response cancels the body it reads, with the reason", async () => {
  const cancelled: Error[] = [];
  const reader = pumped(streamed([filled(4, 1), filled(4, 2)], (reason) => void cancelled.push(reason))).body?.getReader();
  const reason = new Error("the receiver left");

  assert.ok(reader);
  await reader.read();
  await reader.cancel(reason);

  assert.deepEqual(cancelled, [reason]);
});

it("cancelling a response while its read waits on the body it reads cancels that body, with the reason, and ends the read", { timeout: 5_000 }, async () => {
  const cancelled: Error[] = [];
  let asked = 0;

  const body = new ReadableStream<Uint8Array>({
    pull: () => void asked++,
    cancel: (reason: Error) => void cancelled.push(reason),
  }, { highWaterMark: 0 });

  const reader = pumped(new Response(body)).body?.getReader();
  const reason = new Error("the receiver left");

  assert.ok(reader);

  const waiting = reader.read();

  await turn();
  await reader.cancel(reason);

  assert.deepEqual({ asked, cancelled, read: await waiting }, { asked: 1, cancelled: [reason], read: { done: true, value: undefined } });
});

it("a body that fails fails the response's body with the same error", async () => {
  const failure = new Error("the pack could not be read");
  let pulls = 0;

  const body = new ReadableStream<Uint8Array>({
    pull(ctl) {
      if (pulls++ === 0) ctl.enqueue(filled(4, 1));
      else ctl.error(failure);
    },
  });

  const reader = pumped(new Response(body)).body?.getReader();

  assert.ok(reader);
  await reader.read();
  await assert.rejects(reader.read(), failure);
});

it("a reader that takes one 2 MiB piece of a 16 MiB answer every 60 ms, under an idle time of 200 ms, reads the whole answer and keeps its room while each piece arrives", async () => {
  let released = 0;
  const releasedAsPiecesArrive: number[] = [];

  async function* answer(): AsyncGenerator<Uint8Array> {
    yield Buffer.from("{}\n");
    yield filled(16 << 20, 1);
    yield Buffer.from('{"done":true}\n');
  }

  const holding = { release: () => void released++, signal: new AbortController().signal, idleMs: 200 };
  const reader = pumped(new Response(asyncGeneratorToReadableStream(answer(), holding))).body?.getReader();
  let bytes = 0;

  assert.ok(reader);

  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    if (next.value.byteLength === 2 << 20) releasedAsPiecesArrive.push(released);

    bytes += next.value.byteLength;
    await sleep(60);
  }

  assert.deepEqual({ bytes, releasedAsPiecesArrive, released }, { bytes: 3 + (16 << 20) + 14, releasedAsPiecesArrive: [0, 0, 0, 0, 0, 0, 0, 0], released: 1 });
});

it("an answer aborted while its generator reads gives its room back once that read settles, not before", async () => {
  const events: string[] = [];
  const aborted = new AbortController();

  async function* answer(): AsyncGenerator<Uint8Array> {
    yield Buffer.from("{}\n");
    events.push("read starts");
    await sleep(100);
    events.push("read ends");
    yield filled(1, 1);
  }

  const reader = asyncGeneratorToReadableStream(answer(), { release: () => void events.push("released"), signal: aborted.signal, idleMs: 30_000 }).getReader();

  await reader.read();

  const reading = reader.read().catch(() => undefined);

  await sleep(10);
  aborted.abort();
  await sleep(200);
  await reading;

  assert.deepEqual(events, ["read starts", "read ends", "released"]);
});

it("a stalled reader can stay open after the idle timeout without keeping the file's buffer", async () => {
  const script = `
    import { asyncGeneratorToReadableStream, pumped } from ${JSON.stringify(new URL("../src/pumped.ts", import.meta.url))};
    import { setTimeout as sleep } from "node:timers/promises";
    let file;
    let released = 0;
    async function* answer() {
      const bytes = new Uint8Array(16 << 20);
      file = new WeakRef(bytes.buffer);
      yield bytes;
    }
    const holding = { release: () => released++, signal: new AbortController().signal, idleMs: 50 };
    const reader = pumped(new Response(asyncGeneratorToReadableStream(answer(), holding))).body.getReader();
    const first = await reader.read();
    await sleep(150);
    global.gc();
    await sleep(20);
    global.gc();
    const pinned = file.deref() !== undefined;
    const next = await reader.read().then(() => "read", e => e.message);
    console.log(JSON.stringify({ bytes: first.value.length, released, pinned, next }));
  `;

  const result = execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", "--input-type=module", "--eval", script], { encoding: "utf8" });

  assert.deepEqual(JSON.parse(result), { bytes: 2 << 20, released: 1, pinned: false, next: "the answer was not read for 0.05 s; it was abandoned" });
});
