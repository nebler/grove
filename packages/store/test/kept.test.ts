import assert from "node:assert/strict";
import ts from "typescript";
import { describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { Allowance, KeptList, KeptMap } from "../src/kept.js";
import { type Compiled, SRC, compiled, each, lineOf } from "./source-types.js";

const GROWING = new Set(["Map", "Set", "WeakMap", "WeakSet", "ReadonlyMap", "ReadonlySet"]);

const ALLOWED = {
  "body.ts#parts": "a request body's pieces, which BodyBytes's callers hold to their byte limit before they append",
  "admission.ts#queue": "one waiter for each caller waiting for admission, not data",
  "lock.ts#queue": "one waiter for each caller waiting for the repository's lock, not data",
  "packs.ts#blocks": "at most HELD_BLOCKS blocks of a push, a constant, inside PUSH_HELD_BYTES that admission reserves",
  "storage.ts#rows": "an ObjectBatch's rows, flushed at OBJECT_INSERT_ROWS rows or PUSH_BATCH_BYTES",
  "git-http.ts#NEEDS_MORE": "two error codes, a constant",
  "sql.ts#COMPILED": "one entry for each declared statement, a constant",
  "statements.ts#SCHEMA_STATEMENTS": "the names of the schema's statements, a constant",
  "statements.ts#STATEMENTS": "the declared statements, whose widths are lists of constants, a constant",
} satisfies Record<string, string>;

const KEPT = new Set(["KeptMap", "KeptList"]);

const ownRecord = (t: ts.Type) => {
  const symbol = t.getSymbol();

  return ((symbol?.flags ?? 0) & (ts.SymbolFlags.ObjectLiteral | ts.SymbolFlags.TypeLiteral)) !== 0 || (symbol?.declarations ?? []).some((d) => d.getSourceFile().fileName.startsWith(SRC));
};

const isReference = (t: ts.Type): t is ts.TypeReference => "target" in t;

function grows(c: Compiled, t: ts.Type, seen = new Set<ts.Type>()): boolean {
  if (t.flags & ts.TypeFlags.Any) return true;

  if (seen.has(t)) return false;

  seen.add(t);

  if (t.isUnion() || t.isIntersection()) return t.types.some((u) => grows(c, u, seen));

  const name = t.getSymbol()?.name ?? "";

  if (KEPT.has(name)) return false;

  if ((c.checker.isArrayType(t) && !c.checker.isTupleType(t)) || GROWING.has(name)) return true;

  if (!(t.flags & ts.TypeFlags.Object) || t.getCallSignatures().length) return false;

  const args = isReference(t) ? c.checker.getTypeArguments(t) : [];

  if (args.some((a) => grows(c, a, seen))) return true;

  const aClass = ((t.getSymbol()?.flags ?? 0) & ts.SymbolFlags.Class) !== 0;

  return !aClass && ownRecord(t) && c.checker.getPropertiesOfType(t).some((p) => grows(c, c.checker.getTypeOfSymbol(p), seen));
}

function accessors(c: Compiled): string[] {
  const out: string[] = [];

  for (const { path, file } of c.files) {
    each(file, (n) => {
      const literal = (ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) && ts.isObjectLiteralExpression(n.parent);
      const defined = ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Object" && ["defineProperty", "defineProperties"].includes(n.name.text);

      if (literal || defined) out.push(`${path}:${lineOf(file, n)}`);
    });
  }

  return out;
}

function unkept(c: Compiled): string[] {
  const out: string[] = [];

  for (const { path, file } of c.files) {
    if (path === "kept.ts") continue;

    each(file, (n) => {
      const kept = ts.isPropertyDeclaration(n) || (ts.isVariableDeclaration(n) && ts.isVariableStatement(n.parent.parent) && n.parent.parent.parent === file);

      if (!kept || !ts.isIdentifier(n.name) && !ts.isPrivateIdentifier(n.name)) return;

      const key = `${path}#${n.name.text.replace("#", "")}`;

      if (grows(c, c.checker.getTypeAtLocation(n.name))) out.push(key);
    });
  }

  return out;
}

describe("what the store keeps past a call grows only through a charge", () => {
  it("no class field or module-level value of the store's source has the type of a Map, a Set or an array but inside KeptMap and KeptList, or one allowed with its reason", () => {
    const growing = unkept(compiled());

    assert.deepEqual({ unallowed: growing.filter((k) => !(k in ALLOWED)), allowed: Object.keys(ALLOWED).filter((k) => growing.includes(k)).sort() }, {
      unallowed: [],
      allowed: Object.keys(ALLOWED).sort(),
    });
  });

  it("a Map or Set held through a record's named type is found to any depth: an interface, a type alias, a union, an intersection, a generic interface or class and an interface inside an interface", () => {
    const text = [
      "interface Plan { rows: Map<string, Buffer> }",
      "type Alias = { ids: Set<string> };",
      "interface Box<T> { value: T }",
      "interface Outer { inner: Plan }",
      "export class C {",
      "  held: Plan = { rows: new Map() };",
      "  aliased: Alias = { ids: new Set() };",
      "  either: Plan | undefined = undefined;",
      "  both: Plan & { n: number } = { rows: new Map(), n: 1 };",
      "  boxed: Box<Map<string, string>> = { value: new Map() };",
      "  deep: Outer = { inner: { rows: new Map() } };",
      "  fine: Box<string> = { value: \"x\" };",
      "  generic: Holder<Set<string>> = new Holder(new Set());",
      "}",
      "class Holder<T> { constructor(readonly value: T) {} }",
    ].join("\n");

    assert.deepEqual(unkept(compiled([{ path: "nested.ts", text }])).filter((k) => k.startsWith("nested.ts")).sort(), [
      "nested.ts#aliased", "nested.ts#both", "nested.ts#boxed", "nested.ts#deep", "nested.ts#either", "nested.ts#generic", "nested.ts#held",
    ]);
  });

  it("no record in the store's source has an accessor, which freezing would not stop from changing what it returns: a getter or setter in an object literal, or Object.defineProperty, is found", () => {
    const text = 'export const sized = { get size() { return 1; } };\nexport const later = Object.defineProperty({}, "rows", { get: () => 1 });\n';

    assert.deepEqual({ store: accessors(compiled()), planted: accessors(compiled([{ path: "planted.ts", text }])).filter((k) => k.startsWith("planted.ts")) }, {
      store: [],
      planted: ["planted.ts:1", "planted.ts:2"],
    });
  });

  it("planted class fields and module-level values are found by their type, however they are made: Array<string>(), an array assigned in the constructor, a Map a function makes, a nonempty array, a Map or Set inside a record", () => {
    const text = [
      "const makeMap = () => new Map<string, Buffer>();",
      "export const held = makeMap();",
      "export const named = [\"a\", \"b\"];",
      "export class Cache {",
      "  readonly list = Array<string>();",
      "  later: string[];",
      "  constructor() {",
      "    this.later = [];",
      "  }",
      "  readonly #plan = { rows: new Map<string, string>(), inner: { ids: new Set<string>() } };",
      "}",
    ].join("\n");

    assert.deepEqual(unkept(compiled([{ path: "planted.ts", text }])).filter((k) => k.startsWith("planted.ts")).sort(), ["planted.ts#held", "planted.ts#later", "planted.ts#list", "planted.ts#named", "planted.ts#plan"]);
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

  it("a kept value is a string, a number, a boolean, null, bytes, a KeptMap or a KeptList, or a plain record of those; every other shape, a class's getter among them, is refused, nested or not", () => {
    const kept = <T>(v: T) => {
      try {
        new KeptList<T>(new Allowance(100, "over 100")).push(v, 1);

        return "kept";
      } catch (e) {
        return e instanceof TypeError ? "refused" : "other";
      }
    };

    const hidden = Object.defineProperty({}, "rows", { value: "x", enumerable: false });

    const allowed = [
      "a", 1, 1n, true, null, undefined, Buffer.alloc(2), new Uint8Array(2), { type: "blob", data: Buffer.alloc(1) },
      Object.assign(Object.create(null), { a: 1 }), { inner: { a: "b" } }, { entries: new KeptMap<string, number>(new Allowance(1, "x"), () => 0) },
    ].map(kept);

    const refused = [
      new Map(), new Set(), { rows: new Map() }, { inner: { rows: new Set() } }, [], { parts: [] }, new Date(0), () => 1,
      new (class Box { size = 1; })(), new (class Sized { get size() { return 1; } })(), hidden, { [Symbol("s")]: 1 },
    ].map(kept);

    assert.deepEqual({ allowed, refused }, { allowed: allowed.map(() => "kept"), refused: refused.map(() => "refused") });
  });
});
