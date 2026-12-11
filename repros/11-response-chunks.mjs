const [mode = "race"] = process.argv.slice(2);
const CHUNKS = 100;
const collect = globalThis.gc ?? (() => { throw new Error("run with node --expose-gc"); });
let made = 0;

const body = new ReadableStream({
  pull(ctl) {
    if (made++ === CHUNKS) ctl.close();
    else ctl.enqueue(new Uint8Array(1 << 20));
  },
});

const reader = body.getReader();
const cancelled = new Promise(() => {}).then(() => ({ cancelled: true }));

for (let n = 1; ; n++) {
  const read = reader.read().then((next) => ({ cancelled: false, next }));
  const result = mode === "race" ? await Promise.race([read, cancelled]) : await read;

  if (result.next.done) break;

  await new Promise((written) => setImmediate(written));

  if (n % 25 === 0) {
    collect();
    console.log(`${mode === "race" ? "read raced against cancelled" : "read awaited alone         "}  ${String(n).padStart(3)} chunks of 1 MiB written  ArrayBuffers after GC ${String(Math.round(process.memoryUsage().arrayBuffers / 2 ** 20)).padStart(3)} MiB`);
  }
}
