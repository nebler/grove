import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { Admission, type Sql, defaultLimits } from "grove-store";
import { actor, setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { db } from "rivetkit/db";
import { workspaceActor } from "../src/workspace.js";
import { workspaceClient } from "../src/workspace-client.js";
import { RIVET_MAX_MESSAGE_BYTES } from "../src/wire-commit.js";

const admission = new Admission(3 * 2 ** 30);

async function writeMiB(sql: Sql, count: number) {
  await sql.transaction(async (tx) => {
    for (let i = 0; i < count; i++) await tx.execute("INSERT INTO blocks VALUES (zeroblob(1048576))");
  });
}

const pages = actor({
  db: db({ onMigrate: async (sql) => {
    await sql.execute("CREATE TABLE blocks (body BLOB)");
  } }),
  actions: {
    split: async (c) => {
      const count = () => c.db.execute("SELECT COUNT(*) AS n FROM blocks");
      const rejected = await writeMiB(c.db, 129).then(() => false, () => true);
      const rolledBack = await count();

      for (const n of [64, 64, 1]) await writeMiB(c.db, n);

      return { rejected, rolledBack, split: await count() };
    },
  },
});

const registry = setup({
  use: { pages, workspace: workspaceActor(admission, defaultLimits) },
  maxIncomingMessageSize: RIVET_MAX_MESSAGE_BYTES,
  maxOutgoingMessageSize: RIVET_MAX_MESSAGE_BYTES,
});

async function releasedWithin(ms: number) {
  const end = performance.now() + ms;

  while (admission.used > 0 && performance.now() < end) await sleep(50);

  return admission.used;
}

async function reads(client: ReturnType<typeof createClient<typeof registry>>) {
  const handle = client.workspace.getOrCreate(["reads"]);
  const ws = workspaceClient(handle);

  await ws.commit({ expect: null, message: "one", changes: { big: "x".repeat(20 << 20) }, bytes: {} });

  const early = await ws.exportFiles("main");

  await early.files.return(undefined);

  const returned = await releasedWithin(5000);
  const mid = (await handle.fetch("/export?ref=main")).body?.getReader();

  assert.ok(mid);
  await mid.read();
  await sleep(100);

  const streaming = admission.used;

  await mid.cancel();

  const cancelled = await releasedWithin(5000);
  const abort = new AbortController();
  const response = await handle.fetch("/read?ref=main&path=big", { signal: abort.signal });

  assert.ok(response.body);
  await response.body.getReader().read();
  abort.abort();

  const aborted = await releasedWithin(5000);
  const stalled = (await handle.fetch("/read?ref=main&path=big")).body?.getReader();

  assert.ok(stalled);
  await stalled.read();

  const held = admission.used;
  await sleep(1000);

  const stillHeld = admission.used;
  const idle = await releasedWithin(40_000);

  await stalled.cancel();

  return { returned, streaming, cancelled, aborted, held, stillHeld, idle };
}

try {
  await registry.startAndWait();

  const endpoint = registry.parseConfig().endpoint;

  assert.ok(endpoint);

  const client = createClient<typeof registry>(endpoint);

  try {
    console.log("boundary", JSON.stringify(await client.pages.getOrCreate(["pages"]).split()));
    console.log("readers", JSON.stringify(await reads(client)));
  } finally {
    await client.dispose();
  }
} finally {
  await registry.shutdown();
}

process.exit(0);
