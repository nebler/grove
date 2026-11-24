import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export const SRC = join(import.meta.dirname, "../src");

const ROOT = join(import.meta.dirname, "../../..");

function options(): ts.CompilerOptions {
  const read = ts.readConfigFile(join(ROOT, "tsconfig.json"), ts.sys.readFile);

  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));

  return ts.parseJsonConfigFileContent(read.config, ts.sys, ROOT).options;
}

const OPTIONS = options();

const FORMAT: ts.FormatDiagnosticsHost = { getCanonicalFileName: (f) => f, getCurrentDirectory: () => ROOT, getNewLine: () => "\n" };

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
