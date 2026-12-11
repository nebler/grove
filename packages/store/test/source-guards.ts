import ts from "typescript";
import { type Compiled, SRC, compiled, each, lineOf } from "./source-types.js";

const KEPT = new Set(["KeptMap", "KeptList"]);

const declaredIn = (c: Compiled, symbol: ts.Symbol | undefined) => (symbol?.declarations ?? []).some((d) => [SRC, c.src].some((src) => d.getSourceFile().fileName.startsWith(src)));

const checkedWhereDeclared = (c: Compiled, t: ts.Type) => declaredIn(c, t.getSymbol()) && (KEPT.has(t.getSymbol()?.name ?? "") || ((t.getSymbol()?.flags ?? 0) & ts.SymbolFlags.Class) !== 0);

const isReference = (t: ts.Type): t is ts.TypeReference => "target" in t;

function reachable(c: Compiled, t: ts.Type): ts.Type[] {
  const args = [...(isReference(t) ? c.checker.getTypeArguments(t) : []), ...(t.aliasTypeArguments ?? [])];

  if (t.isUnion() || t.isIntersection()) return [...t.types, ...args];

  if (t.flags & ts.TypeFlags.TypeParameter) return [c.checker.getBaseConstraintOfType(t), c.checker.getDefaultFromTypeParameter(t)].flatMap((u) => (u ? [u] : []));

  if (checkedWhereDeclared(c, t)) return KEPT.has(t.getSymbol()?.name ?? "") ? [] : args;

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

    const kept = KEPT.has(t.getSymbol()?.name ?? "") && declaredIn(c, t.getSymbol());

    if (!kept && !(t.flags & ts.TypeFlags.Never) && c.checker.isTypeAssignableTo(t, c.growing)) return true;

    next.push(...reachable(c, t));
  }

  return false;
}

export function accessors(c: Compiled): string[] {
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

export function unkept(c: Compiled): string[] {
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

const inType = (n: ts.Node): boolean => n.parent !== undefined && (ts.isTypeNode(n.parent) || inType(n.parent));

function holdsRaw(c: Compiled, n: ts.Node, raw: ts.Type): boolean {
  if (ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) {
    const alias = c.checker.getSymbolAtLocation(n.name);
    const symbol = alias && c.checker.getAliasedSymbol(alias);

    if (!symbol) return true;

    const types = [
      ...(symbol.flags & ts.SymbolFlags.Type ? [c.checker.getDeclaredTypeOfSymbol(symbol)] : []),
      ...(symbol.flags & ts.SymbolFlags.Value ? [c.checker.getTypeOfSymbol(symbol)] : []),
    ];

    return types.length === 0 || types.some((t) => c.checker.isTypeAssignableTo(t, raw));
  }

  const value = ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)
    || (ts.isIdentifier(n) && !inType(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !ts.isImportSpecifier(n.parent) && !ts.isExportSpecifier(n.parent) && !ts.isImportClause(n.parent));

  const type = value ? c.checker.getTypeAtLocation(n) : undefined;

  return type !== undefined && !(type.flags & ts.TypeFlags.Never) && c.checker.isTypeAssignableTo(type, raw);
}

export function rawHandles(c: Compiled): string[] {
  const module = c.gate && c.checker.getSymbolAtLocation(c.gate);
  const store = c.src === SRC;
  const sql = module && c.checker.getExportsOfModule(module).find((s) => s.name === "Sql");

  if (!sql) throw new Error("sql.ts exports no Sql");

  const raw = c.checker.getDeclaredTypeOfSymbol(sql);
  const out = new Set<string>();

  const handedToTheGate = (n: ts.Node): boolean =>
    ts.isConstructorDeclaration(n) ? ts.isClassDeclaration(n.parent) && n.parent.name?.text === "Repository" : n.parent !== undefined && handedToTheGate(n.parent);

  for (const { path, file } of c.files) {
    if (store && (path === "sql.ts" || path === "index.ts")) continue;

    each(file, (n) => {
      const sqlite = ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.moduleSpecifier.text === "node:sqlite";
      const named = (ts.isIdentifier(n) && n.text === "execute") || (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === "execute");
      const typed = holdsRaw(c, n, raw) && !(store && path === "repository.ts" && handedToTheGate(n));

      if (sqlite || named || typed) out.add(`${path}:${lineOf(file, n)}`);
    });
  }

  return [...out];
}

export function exportsOf(path: string, src = SRC): string[] {
  const c = compiled([], src);
  const file = c.files.find((f) => f.path === path)?.file;
  const module = file && c.checker.getSymbolAtLocation(file);

  if (!module) throw new Error(`no module ${path}`);

  return c.checker.getExportsOfModule(module).map((s) => s.name).sort();
}
