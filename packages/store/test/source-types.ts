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

let baseline: Compiled | undefined;

export interface Planted {
  path: string;
  text: string;
}

export interface Compiled {
  checker: ts.TypeChecker;
  files: { path: string; file: ts.SourceFile }[];
}

const sources = () => readdirSync(SRC, { withFileTypes: true, recursive: true }).flatMap((e) => (e.isFile() && e.name.endsWith(".ts") ? [join(e.parentPath, e.name)] : []));

export function compiled(planted: Planted[] = []): Compiled {
  if (!planted.length && baseline) return baseline;

  const host = ts.createCompilerHost(OPTIONS);
  const extra = new Map(planted.map((p) => [join(SRC, p.path), p.text]));
  const [getSourceFile, fileExists, readFile] = [host.getSourceFile.bind(host), host.fileExists.bind(host), host.readFile.bind(host)];

  host.getSourceFile = (name, language, ...rest) => {
    const text = extra.get(name);

    return text === undefined ? getSourceFile(name, language, ...rest) : ts.createSourceFile(name, text, language);
  };

  host.fileExists = (name) => extra.has(name) || fileExists(name);
  host.readFile = (name) => extra.get(name) ?? readFile(name);

  const program = ts.createProgram([...sources(), ...extra.keys()], OPTIONS, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);

  if (diagnostics.length) throw new Error(`the store's source does not compile, so no guard can read its types:\n${ts.formatDiagnostics(diagnostics, FORMAT)}`);

  const files = program.getSourceFiles().flatMap((file) => (file.fileName.startsWith(SRC) ? [{ path: relative(SRC, file.fileName), file }] : []));

  const out = { checker: program.getTypeChecker(), files };

  if (!planted.length) baseline = out;

  return out;
}

export function each(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => each(child, visit));
}

export const lineOf = (file: ts.SourceFile, node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
