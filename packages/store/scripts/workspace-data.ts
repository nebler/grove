export const FILES = 10_000;

let seed = 1;

function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;

  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);

  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
}

export const below = (n: number) => Math.floor(random() * n);
const WORDS = ["const", "return", "value", "items", "await", "function", "string", "length", "index", "export", "import", "result", "error", "count", "path", "=", "(", ")", "{", "}", ";", "if", "for", "of"];
const POOL = Array.from({ length: 20_000 }, (_, i) => (i % 12 === 11 ? "\n" : `${WORDS[below(WORDS.length)]} `)).join("");

function content(bytes: number, tag: string): string {
  const head = `// ${tag} ${random()}\n`;
  let body = "";

  while (body.length < bytes) body += POOL.slice(below(POOL.length / 2));

  return head + body.slice(0, Math.max(0, bytes - head.length));
}

export const pathOf = (i: number) => `src/pkg${i % 50}/mod${Math.floor(i / 50) % 10}/file${i}.ts`;
const sizeOf = (i: number) => (i === 0 ? 4 << 20 : i === 1 ? 3 << 20 : i % 33 === 0 ? 100 << 10 : 1024 + below(7 * 1024));
export const smallFile = () => pathOf(2 + below(FILES - 2));

export function firstTree(ordinarySizeDivisor = 1) {
  const changes: Record<string, string> = {};

  for (let i = 0; i < FILES; i++) changes[pathOf(i)] = content(i < 2 ? sizeOf(i) : Math.floor(sizeOf(i) / ordinarySizeDivisor), `file ${i}`);

  return changes;
}

export function smallChange(n: number) {
  const changes: Record<string, string> = {};
  const count = 1 + below(5);

  for (let k = 0; k < count; k++) changes[smallFile()] = content(1024 + below(7 * 1024), `change ${n}`);

  return changes;
}
