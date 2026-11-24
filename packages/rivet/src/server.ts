import { writeSync } from "node:fs";
import { AddonLoadError } from "grove-store/errors";

const { ConfigError, startGrove, testLimitsLine } = await import("./start.js").catch((e) => {
  if (!(e instanceof AddonLoadError)) throw e;

  writeSync(process.stderr.fd, `${e.message}\n`);
  process.exit(1);
});

const LISTEN = process.env.GROVE_LISTEN ?? "127.0.0.1";

try {
  const grove = await startGrove(process.env.RIVET_ENDPOINT || undefined, Number(process.env.GROVE_PORT ?? 8787), LISTEN);
  const limitsLine = testLimitsLine(process.env);

  if (limitsLine) console.log(limitsLine);

  console.log(`grove: git on http://${LISTEN}:${grove.port}/<namespace>/<repo>.git`);
} catch (e) {
  if (!(e instanceof ConfigError)) throw e;

  writeSync(process.stderr.fd, `${e.message}\n`);
  process.exit(1);
}
