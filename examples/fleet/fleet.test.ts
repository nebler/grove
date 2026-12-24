import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, it } from "node:test";
import { promisify } from "node:util";
import { gitProxy } from "./git-proxy.js";
import { engineHost } from "./harness.js";

const host = await engineHost();
let running = await host.start();
let proxy = await gitProxy(running.engine);

after(async () => {
  proxy.close();
  await running.stop();
  await host.remove();
});

const run = promisify(execFile);
const git = async (...args: string[]) => (await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.trim();

it("git clones, pushes to and clones again one repository of a fleet, across a restart, and its neighbour stays as it was", { timeout: 90_000 }, async () => {
  const fleet = () => running.client.fleet.getOrCreate(["main"]);
  const files = { "app.ts": "export const app = 1;\n", "README.md": "# app\n" };

  for (const name of ["one", "two"]) await fleet().seed(name, [{ expect: null, message: "start", files }]);

  const clone = join(host.dir, "clone");

  await git("clone", "-q", `${proxy.url}/fleet/main/one.git`, clone);
  await writeFile(join(clone, "app.ts"), "export const app = 2;\n");
  await git("-C", clone, "commit", "-qam", "Change the app");
  await git("-C", clone, "push", "-q", "origin", "HEAD:main");

  const pushed = await git("-C", clone, "rev-parse", "HEAD");
  const changed = await git("-C", clone, "rev-parse", "HEAD:app.ts");

  proxy.close();
  await running.stop();
  running = await host.start();
  proxy = await gitProxy(running.engine);

  const again = join(host.dir, "again");

  await git("clone", "-q", `${proxy.url}/fleet/main/one.git`, again);
  await git("-C", again, "fsck", "--full", "--strict");
  assert.deepEqual({ tip: await git("-C", again, "rev-parse", "HEAD"), file: await readFile(join(again, "app.ts"), "utf8") }, { tip: pushed, file: "export const app = 2;\n" });
  assert.deepEqual({ file: await fleet().read("two", "app.ts"), sees: await fleet().typeOf("two", changed), held: await fleet().everHeld(changed) }, { file: files["app.ts"], sees: null, held: ["one"] });

  await fleet().remove("one");
  await assert.rejects(git("clone", "-q", `${proxy.url}/fleet/main/one.git`, join(host.dir, "gone")));
  assert.equal(await fleet().read("two", "app.ts"), files["app.ts"]);
});
