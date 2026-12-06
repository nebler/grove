import assert from "node:assert/strict";
import ts from "typescript";
import { describe, it } from "node:test";
import { LimitError } from "../src/errors.js";
import { Allowance, KeptList, KeptMap } from "../src/kept.js";
import { type Compiled, SRC, compiled, each, lineOf } from "./source-types.js";

const ALLOWED = {
  "body.ts#parts": "a request body's pieces, which BodyBytes's callers hold to their byte limit before they append",
  "admission.ts#queue": "one waiter for each caller waiting for admission, not data",
  "lock.ts#queue": "one waiter for each caller waiting for the repository's lock, not data",
  "packs.ts#blocks": "at most HELD_BLOCKS blocks of a push, a constant, inside PUSH_HELD_BYTES that admission reserves",
  "storage.ts#rows": "an ObjectBatch's rows, flushed at OBJECT_INSERT_ROWS rows or PUSH_BATCH_BYTES",
  "storage.ts#storedAlready": "the ids of a commit's objects the store held before the commit wrote them, which the edit meter reserved as staged ids (PACK_INDEX_ENTRY_BYTES each) and the staged objects then do not hold",
  "git-http.ts#NEEDS_MORE": "two error codes, a constant",
  "http-body.ts#cancel": "one AbortController, whose signal's reason the standard library types as any: it holds the one reason it is aborted with",
  "sql.ts#COMPILED": "one entry for each declared statement, a constant",
  "statements.ts#TABLES": "the names of the schema's tables, a constant",
  "statements.ts#SCHEMA_STATEMENTS": "the names of the schema's statements, a constant",
  "statements.ts#STATEMENTS": "the declared statements, whose widths are lists of constants, a constant",
} satisfies Record<string, string>;

const KEPT = new Set(["KeptMap", "KeptList"]);

const declaredInStore = (symbol: ts.Symbol | undefined) => (symbol?.declarations ?? []).some((d) => d.getSourceFile().fileName.startsWith(SRC));

const checkedWhereDeclared = (t: ts.Type) => declaredInStore(t.getSymbol()) && (KEPT.has(t.getSymbol()?.name ?? "") || ((t.getSymbol()?.flags ?? 0) & ts.SymbolFlags.Class) !== 0);

const isReference = (t: ts.Type): t is ts.TypeReference => "target" in t;

function reachable(c: Compiled, t: ts.Type): ts.Type[] {
  const args = [...(isReference(t) ? c.checker.getTypeArguments(t) : []), ...(t.aliasTypeArguments ?? [])];

  if (t.isUnion() || t.isIntersection()) return [...t.types, ...args];

  if (t.flags & ts.TypeFlags.TypeParameter) return [c.checker.getBaseConstraintOfType(t), c.checker.getDefaultFromTypeParameter(t)].flatMap((u) => (u ? [u] : []));

  if (checkedWhereDeclared(t)) return KEPT.has(t.getSymbol()?.name ?? "") ? [] : args;

  if (!(t.flags & ts.TypeFlags.Object)) return args;

  return [
    ...args,
    ...c.checker.getPropertiesOfType(t).map((p) => c.checker.getTypeOfSymbol(p)),
    ...c.checker.getIndexInfosOfType(t).map((info) => info.type),
    ...(t.isClassOrInterface() ? c.checker.getBaseTypes(t) : []),
  ];
}

function grows(c: Compiled, start: ts.Type): boolean {
  const seen = new Set<ts.Type>();
  const next = [start];

  for (let t = next.pop(); t !== undefined; t = next.pop()) {
    if (seen.has(t)) continue;

    seen.add(t);

    if (t.flags & ts.TypeFlags.Any) return true;

    const kept = KEPT.has(t.getSymbol()?.name ?? "") && declaredInStore(t.getSymbol());

    if (!kept && !(t.flags & ts.TypeFlags.Never) && c.checker.isTypeAssignableTo(t, c.growing)) return true;

    next.push(...reachable(c, t));
  }

  return false;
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
  it("no class field or module-level value of the store's source reaches, through its properties, index signatures, members, type arguments, base types or type parameters, a type that is a Map, a Set, a WeakMap, a WeakSet, an array or a tuple, or any, but inside KeptMap and KeptList, or is allowed with its reason", () => {
    const growing = unkept(compiled());

    assert.deepEqual({ unallowed: growing.filter((k) => !(k in ALLOWED)), allowed: Object.keys(ALLOWED).filter((k) => growing.includes(k)).sort() }, {
      unallowed: [],
      allowed: Object.keys(ALLOWED).sort(),
    });
  });

  it("no record in the store's source has an accessor, which freezing would not stop from changing what it returns: a getter or setter in an object literal, or Object.defineProperty, is found", () => {
    const text = 'export const sized = { get size() { return 1; } };\nexport const later = Object.defineProperty({}, "rows", { get: () => 1 });\n';

    assert.deepEqual({ store: accessors(compiled()), planted: accessors(compiled([{ path: "planted.ts", text }])).filter((k) => k.startsWith("planted.ts")) }, {
      store: [],
      planted: ["planted.ts:1", "planted.ts:2"],
    });
  });

  it("every form a growing structure has been held in across six reviews is found, and none of the kept or fixed ones is", () => {
    const forms: [form: string, text: string, found: boolean][] = [
      ["a Map field", "export class C { held = new Map<string, string>(); }", true],
      ["an array field", "export class C { held: string[] = []; }", true],
      ["Array<string>()", "export class C { readonly held = Array<string>(); }", true],
      ["an array assigned in the constructor", "export class C { held: string[]; constructor() { this.held = []; } }", true],
      ["a Map a function makes", "const make = () => new Map<string, Buffer>();\nexport const held = make();", true],
      ["a nonempty array", 'export const held = ["a", "b"];', true],
      ["a WeakMap", "export class C { held = new WeakMap<object, string>(); }", true],
      ["a WeakSet", "export class C { held = new WeakSet<object>(); }", true],
      ["a readonly array", "export class C { held: readonly string[] = []; }", true],
      ["a tuple holding a Map", "export class C { held!: [Map<string, Buffer>]; }", true],
      ["a fixed tuple of numbers", "export class C { held: readonly [number, number] = [1, 2]; }", true],
      ["a Map in a literal record", "export class C { readonly held = { rows: new Map<string, string>() }; }", true],
      ["a Set two literal records down", "export class C { readonly held = { inner: { ids: new Set<string>() } }; }", true],
      ["a Map in an interface", "interface Plan { rows: Map<string, Buffer> }\nexport class C { held!: Plan; }", true],
      ["a Set in a type alias", "type Alias = { ids: Set<string> };\nexport class C { held!: Alias; }", true],
      ["a union with an interface holding a Map", "interface Plan { rows: Map<string, Buffer> }\nexport class C { held: Plan | undefined = undefined; }", true],
      ["an intersection with an interface holding a Map", "interface Plan { rows: Map<string, Buffer> }\nexport class C { held!: Plan & { n: number }; }", true],
      ["a generic interface holding a Map", "interface Box<T> { value: T }\nexport class C { held!: Box<Map<string, string>>; }", true],
      ["a generic class holding a Set", "class Holder<T> { constructor(readonly value: T) {} }\nexport class C { held = new Holder(new Set<string>()); }", true],
      ["an interface inside an interface", "interface Plan { rows: Map<string, Buffer> }\ninterface Outer { inner: Plan }\nexport class C { held!: Outer; }", true],
      ["Record<string, Map>", "export class C { dictionary: Record<string, Map<string, Buffer>> = {}; }", true],
      ["an interface's string index signature", "interface Index { [key: string]: Map<string, Buffer> }\nexport class C { held: Index = {}; }", true],
      ["a number index signature", "export class C { held: { [at: number]: Set<string> } = {}; }", true],
      ["an interface extending one that holds a Map", "interface Base { rows: Map<string, Buffer> }\ninterface Plan extends Base { n: number }\nexport class C { held!: Plan; }", true],
      ["a finite mapped type", 'export class C { held!: { [K in "rows"]: Map<string, Buffer> }; }', true],
      ["a resolved conditional type", "type Pick<T> = T extends string ? { rows: Map<string, Buffer> } : number;\nexport class C { held!: Pick<string>; }", true],
      ["a type parameter's constraint", "export class C<T extends Map<string, string>> { held!: T; }", true],
      ["a type parameter's default", "interface Box<T = Set<string>> { value: T }\nexport class C { held!: Box; }", true],
      ["any", "export class C { held: any; }", true],
      ["a callable interface with a Map property", "interface Plan { (): void; rows: Map<string, Buffer> }\nexport class C { held!: Plan; }", true],
      ["a constructable interface with a Map property", "interface Plan { new (): object; rows: Map<string, Buffer> }\nexport class C { held!: Plan; }", true],
      ["a hybrid made with Object.assign", "interface Plan { (): void; rows: Map<string, Buffer> }\nexport class C { held: Plan = Object.assign(() => {}, { rows: new Map<string, Buffer>() }); }", true],
      ["typeof a function with a property assigned", "function make() {}\nmake.rows = new Map<string, Buffer>();\nexport class C { held = make; }", true],
      ["a module-level function with a Set property", "export const seen = Object.assign(() => 1, { ids: new Set<string>() });", true],
      ["a KeptMap", 'import { Allowance, KeptMap } from "./kept.js";\nexport class C { held = new KeptMap<string, Buffer>(new Allowance(1, "x"), (_, v) => v.length); }', false],
      ["a KeptList", 'import { Allowance, KeptList } from "./kept.js";\nexport class C { held = new KeptList<number>(new Allowance(1, "x")); }', false],
      ["a Buffer", "export class C { held = Buffer.alloc(1); }", false],
      ["a Uint8Array", "export class C { held = new Uint8Array(1); }", false],
      ["a string, a number", 'export class C { held = "x"; n = 1; }', false],
      ["a record of primitives", 'export class C { held = { mode: "100644", size: 1 }; }', false],
      ["a function field", "export class C { held = () => 1; }", false],
      ["a function that returns a Map, not one that holds one", "export class C { held = () => new Map<string, string>(); }", false],
      ["a generic interface of a string", "interface Box<T> { value: T }\nexport class C { held!: Box<string>; }", false],
    ];

    const program = compiled(forms.map(([, text], i) => ({ path: `form${i}.ts`, text })));
    const found = new Set(unkept(program).map((k) => k.split("#")[0]));
    const wrong = forms.flatMap(([form, , expected], i) => (found.has(`form${i}.ts`) === expected ? [] : [form]));

    assert.deepEqual(wrong, []);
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
