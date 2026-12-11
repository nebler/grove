import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { convertNativeHttpResponse } from "./src/registry/native-http.ts";

function receiver(write) {
  const dropped = Promise.withResolvers();
  const events = [];
  const stream = {
    cancelled: () => dropped.promise,
    write,
    end: async () => { events.push("end"); },
    error: async (message) => { events.push(message.split("\n")[0]); },
  };

  return { stream, dropped, events };
}

test("written chunks can be collected while the receiver stays connected", async () => {
  const buffers = [];
  const body = new ReadableStream({
    pull(controller) {
      if (buffers.length === 100) return controller.close();

      const bytes = new Uint8Array(1 << 20).fill(buffers.length);

      buffers.push(new WeakRef(bytes.buffer));
      controller.enqueue(bytes);
    },
  }, { highWaterMark: 0 });
  let written = 0;
  let kept;
  const { stream, dropped, events } = receiver(async (chunk) => {
    assert.equal(chunk.byteLength, 65536);
    assert.equal(chunk.every((byte) => byte === Math.floor(written / 16)), true);
    written++;

    if (written === 1600) {
      await setImmediate();
      global.gc();
      await setImmediate();
      global.gc();
      kept = buffers.filter((b) => b.deref() !== undefined).length;
    }
  });

  const { bodyCompletion } = await convertNativeHttpResponse(new Response(body), stream);

  await bodyCompletion;
  dropped.resolve();
  console.log(`1 MiB buffers reachable during the last write: ${kept} of 100`);
  assert.deepEqual({ written, events, locked: body.locked }, { written: 1600, events: ["end"], locked: false });
  assert.ok(kept <= 2, `retained ${kept} source buffers after collection`);
});

test("a disconnect interrupts a pending read even when the source never finishes cancelling", { timeout: 3000 }, async () => {
  const { stream, dropped, events } = receiver(async () => assert.fail("unexpected write"));
  const body = new ReadableStream({
    cancel(reason) {
      events.push(reason.message);

      return new Promise(() => {});
    },
  });

  const { bodyCompletion } = await convertNativeHttpResponse(new Response(body), stream);

  dropped.resolve();
  await bodyCompletion;
  assert.deepEqual({ events, locked: body.locked }, { events: ["native http response stream receiver dropped"], locked: false });
});

test("a write blocks the next read and a failed write cancels the source", async () => {
  const gate = Promise.withResolvers();
  const { stream, dropped, events } = receiver(async () => {
    events.push("write");
    await gate.promise;
  });
  const body = new ReadableStream({
    pull(controller) {
      events.push("pull");
      controller.enqueue(Uint8Array.of(1));
    },
    cancel(reason) { events.push(reason.message); },
  }, { highWaterMark: 0 });

  const { bodyCompletion } = await convertNativeHttpResponse(new Response(body), stream);

  await setImmediate();
  gate.reject(new Error("offline"));
  await bodyCompletion;
  dropped.resolve();
  assert.deepEqual({ events, locked: body.locked }, { events: ["pull", "write", "Error: offline", "offline"], locked: false });
});

test("a failed cancellation notification reports the error and closes the source", { timeout: 3000 }, async () => {
  const { stream, dropped, events } = receiver(async () => assert.fail("unexpected write"));
  const body = new ReadableStream({
    cancel(reason) { events.push(reason.message); },
  });

  const { bodyCompletion } = await convertNativeHttpResponse(new Response(body), stream);

  dropped.reject(new Error("lost receiver"));
  await bodyCompletion;
  assert.deepEqual({ events: events.sort(), locked: body.locked }, { events: ["Error: lost receiver", "lost receiver"], locked: false });
});

test("a failed read reports one error and releases the reader", async () => {
  const { stream, dropped, events } = receiver(async () => assert.fail("unexpected write"));
  const body = new ReadableStream({
    pull(controller) { controller.error(new Error("read failed")); },
  });

  const { bodyCompletion } = await convertNativeHttpResponse(new Response(body), stream);

  await bodyCompletion;
  dropped.resolve();
  assert.deepEqual({ events, locked: body.locked }, { events: ["Error: read failed"], locked: false });
});

test("a disconnect during a native write cancels the source before the write settles and prevents another pull", { timeout: 3000 }, async () => {
  const writing = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const { stream, dropped, events } = receiver(async () => {
    events.push("write");
    writing.resolve();
    await gate.promise;
    events.push("written");
  });
  const body = new ReadableStream({
    pull(controller) {
      events.push("pull");
      controller.enqueue(Uint8Array.of(1));
    },
    cancel(reason) { events.push(reason.message); },
  }, { highWaterMark: 0 });

  const { bodyCompletion } = await convertNativeHttpResponse(new Response(body), stream);

  await writing.promise;
  dropped.resolve();
  await setImmediate();
  gate.resolve();
  await bodyCompletion;
  assert.deepEqual({ events, locked: body.locked }, {
    events: ["pull", "write", "native http response stream receiver dropped", "written"], locked: false,
  });
});

test("a cancellation notification rejected without a reason still reports the error and cancels the source", { timeout: 3000 }, async () => {
  const { stream, dropped, events } = receiver(async () => assert.fail("unexpected write"));
  const body = new ReadableStream({
    cancel() { events.push("cancelled"); },
  });

  const { bodyCompletion } = await convertNativeHttpResponse(new Response(body), stream);

  dropped.reject();
  await bodyCompletion;
  assert.deepEqual({ events: events.sort(), locked: body.locked }, {
    events: ["Unknown error: undefined", "cancelled"], locked: false,
  });
});
