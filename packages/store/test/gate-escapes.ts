import { Db } from "../src/db.js";
import { KeptList, KeptMap, meterBudget } from "../src/kept.js";
import { Meter } from "../src/meter.js";
import { type Gate, gateOf } from "../src/sql.js";
import { memorySql } from "./sqlite.js";

const gate: Gate = gateOf(memorySql());
const meter = new Meter({ bytes: 1, items: 1, reach: 0 });

export const escapes = [
  // @ts-expect-error a statement is run by its declared name: SQL text is not one
  () => gate.fixed("SELECT hex(Z) FROM objects"),
  // @ts-expect-error nor is text with a comment that would swallow a LIMIT
  () => gate.page("SELECT body FROM objects -- tail"),
  // @ts-expect-error a write is a declared write: a SELECT, a PRAGMA or an EXPLAIN is not one
  () => gate.write("PRAGMA table_info(objects)"),
  // @ts-expect-error a read is not a write
  () => gate.write("refByName", "refs/heads/main"),
  // @ts-expect-error a charged read, which returns stored bytes, cannot be run as a fixed read
  () => gate.fixed("chunksBetween", 1, 0, 0),
  // @ts-expect-error nor as a page
  () => gate.page("looseObjects", ["a"], 0),
  // @ts-expect-error a fixed read is not charged: it has no charge to make
  () => gate.charged(meter, "refByName", "refs/heads/main"),
  // @ts-expect-error a charged read takes the meter it charges
  () => gate.charged("chunksBetween", 1, 0, 0),
  // @ts-expect-error a statement takes the parameters it declares
  () => gate.write("setMeta", "clean"),
  // @ts-expect-error the gate exposes no way to run text
  () => gate.execute("SELECT z FROM objects"),
  // @ts-expect-error a Db is made from a Gate, never from the host's Sql
  () => new Db(memorySql(), meter),
  // @ts-expect-error what is kept is kept against a budget, at a cost it states
  () => new KeptMap<string, Buffer>(meterBudget(meter, "bytes")),
  // @ts-expect-error a list that grows with data is charged for each item it keeps
  () => new KeptList<string>(meterBudget(meter, "bytes")).push("a"),
];
