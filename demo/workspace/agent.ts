export interface Step {
  message: string;
  changes: { [path: string]: string | null };
}

const README = `# wordfreq

Counts the words in a text.

\`\`\`js
import { count, top } from "wordfreq";

top(count("the cat and the hat"), 1); // [["the", 2]]
\`\`\`
`;

const COUNT = `import { words } from "./words.js";

export function count(text) {
  const counts = {};

  for (const w of words(text)) counts[w] = (counts[w] ?? 0) + 1;

  return counts;
}
`;

const BUILD: Step[] = [
  {
    message: "Start wordfreq: a README and a package",
    changes: {
      "README.md": "# wordfreq\n\nCounts the words in a text.\n",
      "package.json": `{\n  "name": "wordfreq",\n  "version": "0.1.0",\n  "type": "module",\n  "main": "src/index.js"\n}\n`,
    },
  },
  {
    message: "Split a text into words",
    changes: { "src/words.js": "export function words(text) {\n  return text.split(/\\s+/).filter(Boolean);\n}\n" },
  },
  { message: "Count each word", changes: { "src/count.js": COUNT } },
  {
    message: "Ignore case and punctuation",
    changes: { "src/words.js": "export function words(text) {\n  return text.toLowerCase().match(/[a-z']+/g) ?? [];\n}\n" },
  },
  {
    message: "Rank the most frequent words",
    changes: { "src/top.js": "export function top(counts, n) {\n  return Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, n);\n}\n" },
  },
  {
    message: "Export the API and show it in the README",
    changes: { "src/index.js": 'export { words } from "./words.js";\nexport { count } from "./count.js";\nexport { top } from "./top.js";\n', "README.md": README },
  },
];

const TESTS: Step[] = [
  {
    message: "Test splitting words",
    changes: {
      "test/words.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { words } from "../src/words.js";

test("words are lower case and drop punctuation", () => {
  assert.deepEqual(words("The cat, the HAT."), ["the", "cat", "the", "hat"]);
});
`,
    },
  },
  {
    message: "Test counting and ranking",
    changes: {
      "test/count.test.js": `import assert from "node:assert/strict";
import { test } from "node:test";
import { count, top } from "../src/index.js";

test("the most frequent word comes first", () => {
  assert.deepEqual(top(count("the cat and the hat"), 1), [["the", 2]]);
});
`,
    },
  },
  {
    message: "Add a test script to package.json",
    changes: {
      "package.json": `{\n  "name": "wordfreq",\n  "version": "0.1.0",\n  "type": "module",\n  "main": "src/index.js",\n  "scripts": { "test": "node --test" }\n}\n`,
    },
  },
];

const BIN = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { count, top } from "../src/index.js";

const text = readFileSync(process.argv[2] ?? 0, "utf8");

for (const [word, n] of top(count(text), 10)) console.log(\`\${n}\\t\${word}\`);
`;

const CLI: Step[] = [
  {
    message: "Add a wordfreq command",
    changes: { "bin/wordfreq.js": BIN.replace('process.argv[2] ?? 0', "process.argv[2]") },
  },
  { message: "Read standard input when no file is given", changes: { "bin/wordfreq.js": BIN } },
  {
    message: "Document the command",
    changes: { "README.md": `${README}\nFrom a shell, the ten most frequent words of a file, or of standard input:\n\n\`\`\`sh\nnode bin/wordfreq.js book.txt\n\`\`\`\n` },
  },
];

const SPEED: Step[] = [
  {
    message: "Count with a Map",
    changes: {
      "src/count.js": `import { words } from "./words.js";

export function count(text) {
  const counts = new Map();

  for (const w of words(text)) counts.set(w, (counts.get(w) ?? 0) + 1);

  return Object.fromEntries(counts);
}
`,
    },
  },
  {
    message: "Keep only the n largest while ranking",
    changes: {
      "src/top.js": `export function top(counts, n) {
  const best = [];

  for (const entry of Object.entries(counts)) {
    if (best.length < n || entry[1] > best[best.length - 1][1]) {
      best.push(entry);
      best.sort((a, b) => b[1] - a[1]);

      if (best.length > n) best.pop();
    }
  }

  return best;
}
`,
    },
  },
  {
    message: "Add a benchmark",
    changes: {
      "bench/count.js": `import { count } from "../src/index.js";

const text = "the cat and the hat ".repeat(200_000);
const start = performance.now();

count(text);
console.log(\`\${Math.round(performance.now() - start)} ms for a million words\`);
`,
    },
  },
];

export const PLANS = { build: BUILD, tests: TESTS, cli: CLI, speed: SPEED };

export type PlanName = keyof typeof PLANS;

export const FORK_PLANS: PlanName[] = ["tests", "cli", "speed"];

export const GOALS = { build: "build wordfreq", tests: "write tests", cli: "add a command line", speed: "make counting faster" };
