import { randomInt } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";

const ENGINE_PORTS = [0, 1, 10];
const RESERVATION = 2;

export async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 32; attempt++) {
    const port = 10_000 + 16 * randomInt(1_250);
    const reservation = createServer().unref();

    try {
      await once(reservation.listen(port + RESERVATION, "127.0.0.1"), "listening");

      for (const offset of ENGINE_PORTS) {
        const probe = createServer().listen(port + offset, "127.0.0.1");

        await once(probe, "listening");
        probe.close();
      }

      return port;
    } catch (e) {
      reservation.close();

      if (!(e instanceof Error && "code" in e && e.code === "EADDRINUSE")) throw e;
    }
  }

  throw new Error("could not reserve ports for a local Rivet engine");
}
