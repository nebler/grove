import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { after, describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { InputError, LimitError } from "../src/errors.js";
import { type FetchV1, type FetchV2, type PushCommand, readFetchV1, readFetchV2, readPush } from "../src/format/requests.js";
import { fetchMeter, pushMeter } from "../src/meter.js";
import { BASES, type Changed, changes, pairs, withoutShallowLine } from "./request-grammar.js";

type Service = "v2" | "v0" | "push";

const keyOf = (c: Changed) => `${c.kind}, ${c.base}: ${c.section}, ${c.line} ${JSON.stringify(c.text)}, ${c.change}`;

const NAMES = ["HEAD", "refs/heads/main", "refs/heads/x", "refs/tags/v1", "refs/heads/\ufffd", "refs/notes/n"];

type PushFields = { commands: (Omit<PushCommand, "name"> & { name: string })[]; capabilities: string; end: number };

type FetchFields = Exclude<FetchV2, { command: "ls-refs" }> | Omit<Extract<FetchV2, { command: "ls-refs" }>, "prefixes"> & { wanted: boolean[] };

type ReadingFields = PushFields | FetchV1 | FetchFields;

interface Reading {
  outcome: "read" | "refused" | "limit";
  fields: ReadingFields | null;
  items: number;
  bytes: number;
}

function reading(kind: Service, body: Buffer): Reading {
  const meter = kind === "push" ? pushMeter() : fetchMeter();
  const [items, bytes] = [meter.left("items"), meter.left("bytes")];
  const charged = (outcome: Reading["outcome"], fields: ReadingFields | null): Reading => ({ outcome, fields, items: items - meter.left("items"), bytes: bytes - meter.left("bytes") });

  try {
    if (kind === "push") {
      const p = readPush(body, meter, 1 << 20);
      const commands = p.commands.map(({ name, ...command }) => ({ ...command, name: Buffer.from(name).toString("hex") }));

      return charged("read", { commands, capabilities: Buffer.from(p.capabilities).toString("hex"), end: p.end });
    }

    if (kind === "v0") return charged("read", readFetchV1(body, meter));

    const f = readFetchV2(body, meter);

    if (f.command !== "ls-refs") return charged("read", f);

    const { prefixes, ...fields } = f;

    return charged("read", { ...fields, wanted: prefixes.wanted(NAMES) });
  } catch (e) {
    if (!(e instanceof InputError || e instanceof LimitError)) throw e;

    return charged(e instanceof LimitError ? "limit" : "refused", null);
  }
}

type Mutation = { key: string; change: Changed };

function* singles(): Generator<Mutation> {
  for (const base of BASES) {
    for (const change of changes(base)) yield { key: keyOf(change), change };
  }
}

function* doubles(): Generator<Mutation> {
  for (const [first, second] of pairs()) yield { key: `${keyOf(first)}; then ${keyOf(second)}`, change: second };
}

type OutcomeCounts = Record<Reading["outcome"], number>;

type SectionSummary = { digest: string; outcomes: OutcomeCounts };

type ReadingFixture = Record<string, Record<string, SectionSummary>>;

describe("the addon reads every change to the request grammar", () => {
  const groups = [
    { what: "single changes", make: singles, total: 7166, shallow: 325 },
    { what: "pairs of changes", make: doubles, total: 4000, shallow: 202 },
  ];

  const fixture = new URL("./fixtures/request-readings.json", import.meta.url);
  const update = process.env.UPDATE_REQUEST_READINGS === "1";
  const expected: ReadingFixture = update && !existsSync(fixture) ? {} : JSON.parse(readFileSync(fixture, "utf8"));
  const updated: ReadingFixture = {};

  after(() => {
    if (!update) return;

    assert.equal(Object.keys(updated).length, groups.length, "all groups must pass their grammar checks before updating the fixture");
    writeFileSync(fixture, JSON.stringify(updated, null, 2) + "\n");
  });

  for (const { what, make, total, shallow } of groups) {
    it(`${what} preserve the recorded readings and charges, including the shallow line's separate charge`, () => {
      const sections = new Map<string, { outcomes: OutcomeCounts; readings: string[] }>();
      let [checked, shallowChecked] = [0, 0];

      for (const { key, change } of make()) {
        const own = reading(change.kind, change.body);
        const section = `${change.base} / ${change.section}`;
        const entry = sections.get(section) ?? { outcomes: { read: 0, refused: 0, limit: 0 }, readings: [] };

        entry.outcomes[own.outcome] += 1;
        entry.readings.push(JSON.stringify([key, own]));
        sections.set(section, entry);
        checked += 1;

        const without = withoutShallowLine(change);

        if (without === undefined) continue;

        const alone = reading("push", without);
        const fields = alone.fields !== null && "end" in alone.fields ? { ...alone.fields, end: alone.fields.end + 53 } : alone.fields;

        assert.deepEqual(own, { ...alone, fields, items: alone.items + 1, bytes: alone.bytes + 53 }, key);
        shallowChecked += 1;
      }

      assert.deepEqual({ checked, shallowChecked }, { checked: total, shallowChecked: shallow });

      const summary: Record<string, SectionSummary> = {};
      const known = expected[what] ?? {};

      for (const section of new Set([...sections.keys(), ...Object.keys(known)].toSorted())) {
        const entry = sections.get(section);
        const readings = entry?.readings.join("\n") ?? "";
        const actual = entry && { digest: createHash("sha256").update(readings).digest("hex"), outcomes: entry.outcomes };
        const previous = known[section];

        if (actual) summary[section] = actual;

        if (isDeepStrictEqual(actual, previous)) continue;

        const diagnostic = `${what}, ${section}\n${readings}`;

        if (update) {
          if (expected[what] !== undefined) console.log(diagnostic);
        } else assert.deepEqual(actual, previous, diagnostic);
      }

      if (update) updated[what] = summary;
    });
  }
});
