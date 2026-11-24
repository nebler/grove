import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export const SRC = join(import.meta.dirname, "../src");

const OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  strict: true, noEmit: true, skipLibCheck: true, types: ["node"],
};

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
  const files = program.getSourceFiles().flatMap((file) => (file.fileName.startsWith(SRC) ? [{ path: relative(SRC, file.fileName), file }] : []));

  return { checker: program.getTypeChecker(), files };
}

export function each(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => each(child, visit));
}

export const lineOf = (file: ts.SourceFile, node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
