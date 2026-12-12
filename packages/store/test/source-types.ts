import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export const SRC = join(import.meta.dirname, "../src");

const ROOT = join(import.meta.dirname, "../../..");

const FORMAT: ts.FormatDiagnosticsHost = { getCanonicalFileName: (f) => f, getCurrentDirectory: () => ROOT, getNewLine: () => "\n" };

export function optionsOf(text: string): ts.CompilerOptions {
  const read = ts.parseConfigFileTextToJson(join(ROOT, "tsconfig.json"), text);
  const parsed = read.error ? undefined : ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT);
  const errors = read.error ? [read.error] : (parsed?.errors ?? []);

  if (errors.length || !parsed) throw new Error(`the repository's tsconfig does not parse, so no guard can read the store's types:\n${ts.formatDiagnostics(errors, FORMAT)}`);

  return parsed.options;
}

const OPTIONS = optionsOf(ts.sys.readFile(join(ROOT, "tsconfig.json")) ?? "");

const baselines = new Map<string, Compiled>();

export interface Planted {
  path: string;
  text: string;
}

export interface Compiled {
  checker: ts.TypeChecker;
  growing: ts.Type;
  files: { path: string; file: ts.SourceFile }[];
  src: string;
  gate: ts.SourceFile | undefined;
}

const GUARDS = {
  path: join(import.meta.dirname, "guards.d.ts"),
  text: "export type Growing = Map<any, any> | ReadonlyMap<any, any> | Set<any> | ReadonlySet<any> | WeakMap<WeakKey, any> | WeakSet<WeakKey> | readonly any[];\n",
};

function growingOf(program: ts.Program): ts.Type {
  const checker = program.getTypeChecker();
  const file = program.getSourceFile(GUARDS.path);
  const module = file && checker.getSymbolAtLocation(file);
  const growing = module && checker.getExportsOfModule(module).find((s) => s.name === "Growing");

  if (!growing) throw new Error("the guards' own declarations did not compile");

  return checker.getDeclaredTypeOfSymbol(growing);
}

const sources = (src: string) => readdirSync(src, { withFileTypes: true, recursive: true }).flatMap((e) => (e.isFile() && e.name.endsWith(".ts") ? [join(e.parentPath, e.name)] : []));

export function compiled(planted: Planted[] = [], src = SRC): Compiled {
  const baseline = baselines.get(src);

  if (!planted.length && baseline) return baseline;

  const host = ts.createCompilerHost(OPTIONS);
  const extra = new Map([...planted.map((p): [string, string] => [join(src, p.path), p.text]), [GUARDS.path, GUARDS.text]]);
  const [getSourceFile, fileExists, readFile] = [host.getSourceFile.bind(host), host.fileExists.bind(host), host.readFile.bind(host)];

  host.getSourceFile = (name, language, ...rest) => {
    const text = extra.get(name);

    return text === undefined ? getSourceFile(name, language, ...rest) : ts.createSourceFile(name, text, language);
  };

  host.fileExists = (name) => extra.has(name) || fileExists(name);
  host.readFile = (name) => extra.get(name) ?? readFile(name);

  const program = ts.createProgram([...sources(src), ...extra.keys()], OPTIONS, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);

  if (diagnostics.length) throw new Error(`the store's source does not compile, so no guard can read its types:\n${ts.formatDiagnostics(diagnostics, FORMAT)}`);

  const files = program.getSourceFiles().flatMap((file) => (file.fileName.startsWith(src) ? [{ path: relative(src, file.fileName), file }] : []));

  const out = { checker: program.getTypeChecker(), growing: growingOf(program), files, src, gate: program.getSourceFile(join(SRC, "sql.ts")) };

  if (!planted.length) baselines.set(src, out);

  return out;
}

export function each(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => each(child, visit));
}

export const lineOf = (file: ts.SourceFile, node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
