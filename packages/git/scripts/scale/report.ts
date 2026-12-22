const UNITS = {
  firstPushP50: "ms", firstPushP95: "ms", firstPushMax: "ms", lastPushP50: "ms", lastPushP95: "ms", lastPushMax: "ms", pushGrowth: "x",
  firstPushStatements: "count", lastPushStatements: "count", importMs: "ms",
  tipReadMs: "ms", tipReadStatements: "count", oldReadMs: "ms", oldReadStatements: "count",
  cloneMs: "ms", cloneStatements: "count", fetchMs: "ms", fetchStatements: "count",
  gcMs: "ms", gcRuns: "count", gcLongestMs: "ms", gcStatements: "count", gcPushWait: "ms", gcReadWait: "ms", gcAgainMs: "ms", gcAgainStatements: "count",
  gcTipReadMs: "ms", gcTipReadStatements: "count", gcOldReadMs: "ms", gcOldReadStatements: "count", gcCloneMs: "ms", gcCloneStatements: "count",
  importMiB: "MiB", pushMiB: "MiB", cloneMiB: "MiB", gcMiB: "MiB", gcCloneMiB: "MiB", storedMiB: "MiB", gcStoredMiB: "MiB",
} as const;

export type Metric = keyof typeof UNITS;

export type Metrics = Partial<Record<Metric, number>>;

export interface Measured {
  system: string;
  metrics: Metrics;
  failures: string[];
}

const ROWS: [label: string, metrics: Metric[]][] = [
  ["push, first tenth: p50 / p95 / max ms", ["firstPushP50", "firstPushP95", "firstPushMax"]],
  ["push, last tenth: p50 / p95 / max ms", ["lastPushP50", "lastPushP95", "lastPushMax"]],
  ["push growth, last p50 over first", ["pushGrowth"]],
  ["statements a push, first / last tenth", ["firstPushStatements", "lastPushStatements"]],
  ["first push, the import: ms", ["importMs"]],
  ["cold read of a tip file: ms / statements", ["tipReadMs", "tipReadStatements"]],
  ["cold read of an old version: ms / statements", ["oldReadMs", "oldReadStatements"]],
  ["clone: ms / statements", ["cloneMs", "cloneStatements"]],
  ["fetch of 10 pushes: ms / statements", ["fetchMs", "fetchStatements"]],
  ["gc: ms / runs / statements", ["gcMs", "gcRuns", "gcStatements"]],
  ["longest wait in gc: a push / a read, ms", ["gcPushWait", "gcReadWait"]],
  ["gc again, a few pushes later: ms / statements", ["gcAgainMs", "gcAgainStatements"]],
  ["after gc, tip read: ms / statements", ["gcTipReadMs", "gcTipReadStatements"]],
  ["after gc, old read: ms / statements", ["gcOldReadMs", "gcOldReadStatements"]],
  ["after gc, clone: ms / statements", ["gcCloneMs", "gcCloneStatements"]],
  ["peak MiB: import / pushes / clone / gc", ["importMiB", "pushMiB", "cloneMiB", "gcMiB"]],
  ["stored MiB: before / after gc", ["storedMiB", "gcStoredMiB"]],
];

const LEAST_REPEATS = 4;
const LEAST_CHANGE = { ms: 0.05, MiB: 0.05, x: 0.05, count: 0 } as const;

export interface Spread {
  median: number;
  min: number;
  max: number;
}

export function spreadOf(values: readonly number[]): Spread | null {
  const sorted = [...values].sort((a, b) => a - b);
  const [min] = sorted;
  const max = sorted.at(-1);

  if (min === undefined || max === undefined) return null;

  const upper = sorted[Math.floor(sorted.length / 2)] ?? max;
  const lower = sorted[Math.ceil(sorted.length / 2) - 1] ?? min;

  return { median: (upper + lower) / 2, min, max };
}

export type Verdict = "too few repeats" | "same" | "inside the noise" | "lower" | "higher";

export function compare(metric: Metric, base: readonly number[], next: readonly number[]): Verdict {
  const [a, b] = [spreadOf(base), spreadOf(next)];

  if (a === null || b === null || base.length < LEAST_REPEATS || next.length < LEAST_REPEATS) return "too few repeats";

  if (a.min === a.max && b.min === b.max && a.min === b.min) return "same";

  const apart = b.min > a.max || b.max < a.min;

  if (!apart || Math.abs(b.median - a.median) <= LEAST_CHANGE[UNITS[metric]] * a.median) return "inside the noise";

  return b.median > a.median ? "higher" : "lower";
}

const shown = (n: number) => (n >= 100 ? Math.round(n).toLocaleString("en-US") : n >= 10 ? n.toFixed(1) : n.toFixed(2)).replace(/\.0+$/, "");

const cell = (s: Spread | null) => (s === null ? "–" : s.min === s.max ? shown(s.median) : `${shown(s.median)} (${shown(s.min)}–${shown(s.max)})`);

const valuesOf = (runs: readonly Measured[], system: string, metric: Metric) => runs.flatMap((r) => {
  const value = r.system === system ? r.metrics[metric] : undefined;

  return value === undefined ? [] : [value];
});

export function table(kind: string, runs: readonly Measured[], systems: readonly string[]): string {
  const lines = [`### ${kind}`, "", `| | ${systems.join(" | ")} |`, `|---|${systems.map(() => "---|").join("")}`];

  for (const [label, metrics] of ROWS) {
    lines.push(`| ${label} | ${systems.map((s) => metrics.map((m) => cell(spreadOf(valuesOf(runs, s, m)))).join(" / ")).join(" | ")} |`);
  }

  for (const s of systems) {
    const failures = new Set(runs.flatMap((r) => (r.system === s ? r.failures : [])));

    for (const failure of failures) lines.push("", `**${s} failed**: ${failure}`);
  }

  return `${lines.join("\n")}\n`;
}

export function differences(kind: string, runs: readonly Measured[], base: string, next: string): string {
  const lines: string[] = [];
  let quiet = 0;

  // SAFETY: Object.keys of UNITS are its keys.
  for (const metric of Object.keys(UNITS) as Metric[]) {
    const [a, b] = [valuesOf(runs, base, metric), valuesOf(runs, next, metric)];
    const [from, to] = [spreadOf(a), spreadOf(b)];

    if (from === null && to === null) continue;

    if (from === null || to === null) {
      lines.push(`- ${metric}: measured only at ${from === null ? next : base}, ${cell(from ?? to)}${UNITS[metric] === "count" ? "" : ` ${UNITS[metric]}`}`);

      continue;
    }

    const verdict = compare(metric, a, b);

    if (verdict === "same" || verdict === "inside the noise") quiet++;
    else {
      const ratio = from.median > 0 ? `, ×${(to.median / from.median).toFixed(2)}` : "";

      lines.push(`- ${metric}: ${verdict}, ${cell(from)} → ${cell(to)}${UNITS[metric] === "count" ? "" : ` ${UNITS[metric]}`}${ratio}`);
    }
  }

  return [`#### ${kind}: ${next} against ${base}`, "", ...lines, `- ${quiet} other measurements are the same or inside the noise`, ""].join("\n");
}

const STEADY = 1.1;
const MOST_SLOWED = 0.1;

export function steadiness(calibrations: readonly number[]): string {
  const typical = spreadOf(calibrations)?.median ?? 0;
  const slowed = calibrations.filter((ms) => ms > STEADY * typical).length;
  const line = `${slowed} of ${calibrations.length} runs began with the machine over 10% slower than usual.`;

  return slowed > MOST_SLOWED * calibrations.length ? `**${line}** Run again when it is idle before you trust a time.` : line;
}
