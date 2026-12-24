import { engineHost } from "./harness.js";
import { code } from "./sample.js";

const [mode = "fleet", stores = "1"] = process.argv.slice(2);
const APPS = 64;
const EACH_MS = 5_000;
const host = await engineHost();
const running = await host.start({ SLEEP_MS: "600000" });
const nameOf = (i: number) => `r${String(i).padStart(5, "0")}`;
const fleetOf = (name: string) => running.client.fleet.getOrCreate([`store${Number(name.slice(1)) % Number(stores)}`]);
const tips = new Map<string, string | null>();

const input = (name: string, n: number, lines: number) => ({ expect: tips.get(name) ?? null, message: "edit", files: { "src/App.tsx": code(n, lines) } });

async function commit(name: string, n: number, lines = 100): Promise<void> {
  tips.set(name, await (mode === "fleet" ? fleetOf(name).commit(name, input(name, n, lines)) : running.client.single.get([name]).commit(input(name, n, lines))));
}

for (let i = 0; i < APPS; i++) {
  const name = nameOf(i);

  tips.set(name, await (mode === "fleet" ? fleetOf(name).seedSample(name, i) : running.client.single.getOrCreate([name]).seedSample(i)));
}

const middle = (times: number[]) => {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (share: number) => Math.round((sorted[Math.floor(sorted.length * share)] ?? 0) * 10) / 10;

  return { median: at(0.5), p95: at(0.95) };
};

async function measured(writers: number, first: number, width: number): Promise<void> {
  const times: number[] = [];
  const end = performance.now() + EACH_MS;
  let n = first;

  await Promise.all(Array.from({ length: writers }, async (_, w) => {
    while (performance.now() < end) {
      const start = performance.now();

      await commit(nameOf(w + 1), n++, width);
      times.push(performance.now() - start);
    }
  }));
  console.log(JSON.stringify({ mode, stores: Number(stores), writers, commitsPerSecond: Math.round(times.length / EACH_MS * 1_000), ms: middle(times) }));
}

for (const writers of [1, 8, 60]) await measured(writers, writers * 100_000, 100);

let over = false;

const loud = (async () => {
  for (let n = 0; !over; n++) await commit(nameOf(0), n, 1_000);
})();

if (mode === "fleet") {
  const kept = await Promise.all(Array.from({ length: Number(stores) }, (_, i) => fleetOf(nameOf(i)).metrics()));

  console.log(JSON.stringify({ stores: kept.length, kb: Math.round(kept.reduce((n, m) => n + m.databaseBytes, 0) / 1_024), objects: kept.reduce((n, m) => n + m.objectsStored, 0) }));
}

console.log("beside a repository that commits 1,000 lines without a pause:");

await measured(1, 9_000_000, 100);

over = true;

await loud;

await running.stop();

await host.remove();
