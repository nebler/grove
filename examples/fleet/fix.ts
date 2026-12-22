import type { Replacement } from "grove-fleet";
import { engineHost } from "./harness.js";

const [mode = "fleet", count = "1000"] = process.argv.slice(2);
const N = Number(count);
const WAKE_WIDTH = Number(process.argv[4] ?? 32);
const FILE = "src/main.tsx";
const host = await engineHost();
const env = { SLEEP_MS: "600000" };
let running = await host.start(env);
const nameOf = (i: number) => `r${String(i).padStart(5, "0")}`;
const fleet = () => running.client.fleet.getOrCreate(["main"]);

async function pool(width: number, step: (i: number) => Promise<void>) {
  let next = 0;

  await Promise.all(Array.from({ length: width }, async () => {
    while (next < N) await step(next++);
  }));
}

if (mode === "fleet") await fleet().seedTemplate("template");

await pool(8, async (i) => void (await (mode === "fleet" ? fleet().copySample(nameOf(i), i) : running.client.single.getOrCreate([nameOf(i)]).seedSample(i))));

const RARE = "src/lib/rare.ts";
const RARE_EVERY = 100;
const rare = "export const alsoBad = true;\n";

for (let i = 0; i < N; i += RARE_EVERY) {
  const input = async (expect: string | null) => ({ expect, message: "add a bad file", files: { [RARE]: rare } });

  if (mode === "fleet") await fleet().commit(nameOf(i), await input(await fleet().tip(nameOf(i))));
  else await running.client.single.get([nameOf(i)]).commit(await input(await running.client.single.get([nameOf(i)]).tip()));
}

const idOf = async (path: string) => await (mode === "fleet" ? fleet().idOf(nameOf(0), path) : running.client.single.get([nameOf(0)]).idOf(path)) ?? "";
const fixOf = async (path: string): Promise<Replacement> => ({ oid: await idOf(path), content: `export const patched = "${path}";\n`, message: "Security fix" });
const [common, seldom] = [await fixOf(FILE), await fixOf(RARE)];

let retried = 0;

async function woken<T>(call: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await call();
    } catch (e) {
      if (!(e instanceof Error && "code" in e && (("group" in e && e.group === "depot") || e.code === "not_fixed")) || retried++ > N) throw e;

      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

async function fixAll(replacement: Replacement): Promise<number> {
  if (mode === "fleet") return (await fleet().fix(replacement)).replaced;

  let fixed = 0;

  await pool(WAKE_WIDTH, async (i) => {
    const n = await woken(() => running.client.single.get([nameOf(i)]).fix(replacement));

    fixed += n;
  });

  return fixed;
}

async function restarted() {
  await running.stop();
  running = await host.start(env);
}

for (const [name, replacement] of Object.entries({ seldom, common })) {
  await restarted();

  const start = performance.now();
  const fixed = await fixAll(replacement);

  console.log(JSON.stringify({ mode, apps: N, name, fixed, ms: Math.round(performance.now() - start), again: await fixAll(replacement), retried }));
}

await running.stop();

if (process.env.KEEP) console.log(host.dir);
else await host.remove();
