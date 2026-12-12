import { Gate } from "grove-store/testing";

function crashDuringWrite(target: string) {
  const write = Gate.prototype.write;
  let batches = 0;

  Gate.prototype.write = async function (statement, ...args) {
    await write.bind(this)(statement, ...args);

    const stop = target === "chunks"
      ? statement === "writeChunks" && ++batches === 2
      : statement === target || (statement === "setRef" && args[0] === target);

    if (stop) process.kill(process.pid, "SIGKILL");
  };
}

function watchRecovery(includeRows: boolean) {
  const fixed = Gate.prototype.fixed;
  let watched: { gate: Gate; id: number } | undefined;

  Gate.prototype.fixed = async function (statement, ...args) {
    const rows = await fixed.bind(this)(statement, ...args);

    if (statement === "gcDue") {
      const packs = await this.page("gcPacksAfter", 0);
      const [pack] = packs;

      if (!watched && pack && (includeRows || pack.state === "quarantine")) watched = { gate: this, id: pack.id };

      if (watched?.gate === this && includeRows) {
        const hidden = await this.page("gcQuarantineAfter", "");

        process.send?.({ gc: rows, packs: packs.map((p) => [p.state, p.rows]), hidden: hidden.length });
      } else if (watched?.gate === this) {
        const chunks = await this.page("chunkSeqsOfPack", watched.id);

        process.send?.({ gc: rows, packs: packs.map((p) => p.state), chunks: chunks.length });
      }
    }

    return rows;
  };
}

const target = process.env.GROVE_TEST_PROBE;

if (target === "recovery" || target === "watchPacks") watchRecovery(target === "watchPacks");
else if (target) crashDuringWrite(target);
