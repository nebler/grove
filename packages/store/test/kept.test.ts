import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { Allowance, KeptList, KeptMap } from "../src/kept.js";

const SRC = join(import.meta.dirname, "../src");

const GROWS = /^(?:(?:export )?(?:const|let) |  (?:readonly |static )*)(#?\w+)(?:\??: [^=]+)? = (?:new (?:Map|Set)\b|\[\])/;

const ALLOWED = {
  "body.ts#parts": "a request body's pieces, which BodyBytes holds to the byte limit it is made with",
  "admission.ts#queue": "one waiter for each caller waiting for admission, not data",
  "lock.ts#queue": "one waiter for each caller waiting for the repository's lock, not data",
  "packs.ts#blocks": "at most HELD_BLOCKS blocks of a push, a constant, inside PUSH_HELD_BYTES that admission reserves",
  "storage.ts#rows": "an ObjectBatch's rows, flushed at OBJECT_INSERT_ROWS rows or PUSH_BATCH_BYTES",
  "git-http.ts#NEEDS_MORE": "two error codes, a constant",
  "sql.ts#COMPILED": "one entry for each declared statement, a constant",
} satisfies Record<string, string>;

type Source = { path: string; text: string };

function sources(): Source[] {
  return readdirSync(SRC, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts") && e.name !== "kept.ts")
    .map((e) => ({ path: relative(SRC, join(e.parentPath, e.name)), text: readFileSync(join(e.parentPath, e.name), "utf8") }));
}

function unkept(files: Source[]): string[] {
  return files.flatMap((f) => f.text.split("\n").flatMap((line) => {
    const name = GROWS.exec(line)?.[1];
    const key = `${f.path}#${name?.replace("#", "")}`;

    return name === undefined || key in ALLOWED ? [] : [key];
  }));
}

describe("what the store keeps past a call grows only through a charge", () => {
  it("no class field or module-level value of the store's source is a Map, a Set or an array but a KeptMap's, a KeptList's or one allowed with its reason", () => {
    assert.deepEqual(unkept(sources()), []);
  });

  it("a planted class field that is a plain Map is found", () => {
    const planted = { path: "planted.ts", text: "class Cache {\n  readonly #held = new Map<string, Buffer>();\n}\n" };

    assert.deepEqual(unkept([...sources(), planted]), ["planted.ts#held"]);
  });
});

describe("KeptMap and KeptList", () => {
  it("an item past the budget is refused and nothing of it is kept", () => {
    const list = new KeptList<string>(new Allowance(10, "over 10"));

    list.push("a", 6);

    assert.throws(() => list.push("b", 5), LimitError);
    assert.deepEqual(list.all(), ["a"]);
  });

  it("an evicted item gives its charge back, a dropped one keeps it charged", () => {
    const room = new Allowance(10, "over 10");
    const map = new KeptMap<string, number>(room, () => 4);

    map.add("a", 1);
    map.add("b", 2);
    map.evict("a");
    map.drop("b");

    assert.deepEqual({ left: room.left(), size: map.size }, { left: 6, size: 0 });
  });

  it("a key added again replaces its value and is not charged twice", () => {
    const room = new Allowance(10, "over 10");
    const map = new KeptMap<string, number>(room, () => 4);

    map.add("a", 1);
    map.add("a", 2);

    assert.deepEqual({ value: map.get("a"), left: room.left() }, { value: 2, left: 6 });
  });

  it("an item a list builds for keeping is built only once its charge is taken: with no room, nothing is built", () => {
    const list = new KeptList<Buffer>(new Allowance(10, "over 10"));
    let built = 0;

    const build = () => {
      built++;

      return Buffer.alloc(11);
    };

    assert.throws(() => list.make(11, build), LimitError);
    assert.deepEqual({ built, kept: list.length }, { built: 0, kept: 0 });
  });

  it("a kept value cannot be changed to hold more than it was charged: its fields are frozen, and an array, which grows, is refused", () => {
    const map = new KeptMap<string, { parts: string }>(new Allowance(10, "over 10"), () => 1);
    const list = new KeptList<{ at: number }>(new Allowance(10, "over 10"));

    map.add("a", { parts: "x" });
    list.push({ at: 1 }, 1);

    const outcome = (f: () => void) => {
      try {
        f();

        return "changed";
      } catch (e) {
        return e instanceof TypeError ? "TypeError" : "other";
      }
    };

    assert.deepEqual([
      outcome(() => Object.assign(map.get("a") ?? {}, { parts: "x".repeat(1000) })),
      outcome(() => Object.assign(list.at(0) ?? {}, { at: 2 })),
      outcome(() => new KeptList<string[]>(new Allowance(10, "over 10")).push([], 1)),
      outcome(() => new KeptMap<string, { nested: string[] }>(new Allowance(10, "over 10"), () => 1).add("b", { nested: [] })),
    ], ["TypeError", "TypeError", "TypeError", "TypeError"]);
  });
});
