import { setup } from "rivetkit";
import { fleet, single } from "./actors.js";

const registry = setup({ use: { fleet, single } });

export type Registry = typeof registry;

if (process.argv[1] === import.meta.filename) {
  const { endpoint, namespace, token } = registry.parseConfig();

  await registry.startAndWait();
  console.log(`started ${JSON.stringify({ endpoint, namespace, token: token ?? "default" })}`);
  process.stdin.resume();
  process.stdin.on("end", async () => {
    await registry.shutdown();
    process.exit(0);
  });
}
