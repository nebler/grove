import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { Files, Written } from "./actors.js";

const walk = (dir: string, base = dir): [string, string][] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);

  if (statSync(path).isDirectory()) return walk(path, base);

  const file: [string, string] = [relative(base, path), readFileSync(path, "utf8")];

  return [file];
});

export const sampleFiles = (): Files => (kept ??= Object.fromEntries(walk(process.env.TEMPLATE_DIR ?? "")));

let kept: Files | undefined;

const linesOf = (files: Files) => Object.entries(files).filter(([p]) => p.endsWith(".tsx")).flatMap(([, t]) => t.split("\n")).filter((l) => l.trim());

export function code(seed: number, length: number): string {
  const lines = linesOf(sampleFiles());
  let s = seed * 7919 + 1;
  const next = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

  return Array.from({ length }, () => {
    const line = lines[Math.floor(next() * lines.length)] ?? "";

    return next() < 0.3 ? line.replace(/[A-Za-z]{5,}/, () => `v${Math.floor(next() * 1e9).toString(36)}`) : line;
  }).join("\n");
}

export const sampleCommits = (i: number): Written[] => [
  { expect: null, message: `start ${i}`, files: sampleFiles() },
  ...Array.from({ length: 5 }, (_, c): Written => ({ expect: null, message: `step ${c}`, files: { "src/App.tsx": code(i * 10 + c, 100), [`src/pages/P${c}.tsx`]: code(i * 10 + c + 5, 80) } })),
];
