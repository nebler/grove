import { constants, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConflictError, Repository } from "../../packages/store/src/index.js";
import { sqliteFile } from "./sqlite.js";

const dir = mkdtempSync(join(tmpdir(), "workspace-"));
const text = (bytes: Uint8Array | null) => Buffer.from(bytes ?? []).toString("utf8");
const short = (oid: string) => oid.slice(0, 7);

try {
  const ws = new Repository(sqliteFile(join(dir, "workspace.db")));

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

  const writers = await Promise.allSettled([
    ws.commit({ branch: "try", expect: second.commit, message: "Try a shorter plan", changes: { "plan.md": "Read.\n" } }),
    ws.commit({ branch: "try", expect: second.commit, message: "Try a longer plan", changes: { "plan.md": "Monday: read\nTuesday: write\n" } }),
  ]);

  for (const w of writers) {
    if (w.status === "fulfilled") console.log(`try: one writer landed ${short(w.value.commit)}`);
    else if (w.reason instanceof ConflictError) console.log(`try: the other was refused, ${w.reason.ref} had moved`);
    else throw w.reason;
  }

  const tip = await ws.resolve("try");
  const retried = await ws.commit({ branch: "try", expect: tip, message: "Try a longer plan", changes: { "plan.md": "Monday: read\nTuesday: write\n" } });

  console.log(`try: retried on the new tip, ${short(retried.commit)}; plan.md has ${text(await ws.read("try", "plan.md")).split("\n").length - 1} lines`);

  copyFileSync(join(dir, "workspace.db"), join(dir, "fork.db"), constants.COPYFILE_FICLONE);

  console.log("forked: copied the database file, copy-on-write where the file system can (on Rivet, the actor's fork)");

  const fork = new Repository(sqliteFile(join(dir, "fork.db")));

  await ws.commit({ expect: second.commit, message: "Original goes on", changes: { "plan.md": "Monday: read\nWednesday: rest\n" } });
  await fork.commit({ expect: second.commit, message: "Fork goes its own way", changes: { "plan.md": "Monday: write\n" } });

  for (const [name, repo] of [["original", ws], ["fork", fork]] as const) {
    const history = (await repo.log("main")).map((c) => c.message.trim()).join(" < ");

    console.log(`${name}: plan.md says "${text(await repo.read("main", "plan.md")).trim().replaceAll("\n", " / ")}"; ${history}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
