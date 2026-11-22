import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConflictError, Repository } from "../../packages/store/src/index.js";
import { type SqliteFile, sqliteFile } from "./sqlite.js";

const dir = mkdtempSync(join(tmpdir(), "workspace-"));
const text = (bytes: Uint8Array | null) => Buffer.from(bytes ?? []).toString("utf8");
const short = (oid: string) => oid.slice(0, 7);
const original = sqliteFile(join(dir, "workspace.db"));
let forked: SqliteFile | undefined;

try {
  const ws = new Repository(original.sql);

  await ws.init({ defaultBranch: "main" });

  const first = await ws.commit({
    expect: null,
    message: "Start the notes",
    changes: { "README.md": "# Notes\n", "notes/todo.md": "- read the paper\n", "notes/ideas.md": "- a store with history\n" },
  });

  console.log(`committed ${short(first.commit)}; notes/ holds ${(await ws.list("main", "notes")).map((e) => e.name).join(", ")}`);
  console.log(`notes/todo.md says: ${text(await ws.read("main", "notes/todo.md")).trim()}`);

  const second = await ws.commit({
    expect: first.commit,
    message: "Plan the week",
    changes: { "notes/todo.md": "- read the paper\n- write the summary\n", "notes/ideas.md": null, "plan.md": "Monday: read\n" },
  });

  console.log("log of main:");

  for (const c of await ws.log("main")) console.log(`  ${short(c.oid)} ${c.message.trim()}`);

  console.log("what changed:");

  for (const c of await ws.diff(first.commit, second.commit)) console.log(`  ${c.status} ${c.path}`);

  await ws.updateRefs([{ name: "refs/heads/try", expect: null, to: second.commit }]);

  const edits = [
    { message: "Plan Tuesday", changes: { "plan.md": "Monday: read\nTuesday: write\n" } },
    { message: "Add a todo", changes: { "notes/todo.md": "- read the paper\n- write the summary\n- ask for a review\n" } },
  ];

  const tried = await Promise.allSettled(edits.map((e) => ws.commit({ branch: "try", expect: second.commit, ...e })));
  const refused = edits.filter((_, i) => tried[i]?.status === "rejected");

  for (const t of tried) if (t.status === "rejected" && !(t.reason instanceof ConflictError)) throw t.reason;

  console.log(`try: ${edits.length - refused.length} writer landed, ${refused.length} was refused because refs/heads/try had moved`);

  for (const e of refused) await ws.commit({ branch: "try", expect: await ws.resolve("try"), ...e });

  console.log(`try: after the retry, plan.md has ${text(await ws.read("try", "plan.md")).split("\n").length - 1} lines and notes/todo.md has ${text(await ws.read("try", "notes/todo.md")).split("\n").length - 1}`);

  await original.sql.execute("VACUUM INTO ?", join(dir, "fork.db"));
  console.log("forked: VACUUM INTO wrote a consistent copy of the database (on Rivet, the actor's fork, which copies on write)");

  forked = sqliteFile(join(dir, "fork.db"));

  const fork = new Repository(forked.sql);

  await ws.commit({ expect: second.commit, message: "Original goes on", changes: { "plan.md": "Monday: read\nWednesday: rest\n" } });
  await fork.commit({ expect: second.commit, message: "Fork goes its own way", changes: { "plan.md": "Monday: write\n" } });

  for (const [name, repo] of [["original", ws], ["fork", fork]] as const) {
    const history = (await repo.log("main")).map((c) => c.message.trim()).join(" < ");

    console.log(`${name}: plan.md says "${text(await repo.read("main", "plan.md")).trim().replaceAll("\n", " / ")}"; ${history}`);
  }
} finally {
  forked?.close();
  original.close();
  rmSync(dir, { recursive: true, force: true });
}
