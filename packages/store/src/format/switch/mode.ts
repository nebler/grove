// Which implementation of the format layer runs: the TypeScript in the directory above, or the Rust
// crate (crates/format) through its Node addon (crates/format-napi). GROVE_FORMAT chooses, read
// once when this module loads:
//
// - unset, or empty: the Rust, if the addon loads; if it is not there (a clone where nobody ran
//   scripts/build-addon.sh, or a machine with no Rust), the TypeScript, and the switch says so
//   once, as a Node warning with the code GROVE_FORMAT_FALLBACK. So a clone without Rust runs.
//   An addon that is there and does not load fails this module's loading, as under `rust`.
// - `ts`: the TypeScript. The addon is never loaded.
// - `rust`: the addon. If it cannot be loaded, loading this module fails at once.
// - `both`: both run and the Rust's answer is used, but for gc's marking, where only what both
//   call dead is deleted (`bothMark`), and a push's check, where a ref moves only if both say ok
//   (`bothChecks`). Where the two differ (another value, or one
//   throws and the other does not), the difference is counted, the last 100 are kept in
//   `differences`, and each is logged once as a Node warning with the code
//   GROVE_FORMAT_DIFFERENCE (the store's log seam is per repository and does not reach here; on
//   the server the warning is in the container's log). A difference is never thrown.
//
// This is the only file that imports the addon. Through the switch, the modules beside this one,
// go `hashObject`, a push's reading of
// its pack (`ingestPack`) and the checks a ref move makes of what it reaches (`fsckObject`,
// `specialFiles`, `specialFileProblem`) and of a path (`isDotGit`). When a push checks its
// objects does not change with the mode: it stores them in quarantine as it reads the pack, and
// the walk that decides whether a ref may move checks the objects it reaches. Through them go too
// what a client asks (a push's commands, `readPush`; a fetch's request, `readFetchV2` and
// `readFetchV1`; a ref's name, `validRefName`), what the server says it can do (`advertisement`),
// and every pkt-line the server writes (`pkt`, `sideband`, `FLUSH`, `DELIM`); and a fetch's walk
// for which of its haves and wants the refs reach (`reached`, driven in reached.ts); and gc's
// marking of what it keeps (`mark`, driven in marked.ts).

export type Mode = "ts" | "rust" | "both";

/**
 * The mode GROVE_FORMAT's value names, or undefined when it is unset or empty (the default, which
 * depends on whether the addon loads); any other value is an error naming the three.
 */
export function modeOf(value: string | undefined): Mode | undefined {
  if (value === undefined || value === "") return undefined;

  if (value === "ts" || value === "rust" || value === "both") return value;

  throw new Error(`GROVE_FORMAT is "${value}": it must be rust (the default, where the addon is built), ts or both`);
}

/**
 * The mode this process runs and why: GROVE_FORMAT chose it, or it was unset and the addon
 * loaded (`default`, the Rust), or it was unset and the addon is not there (`fallback`, the
 * TypeScript, with why).
 */
export type InForce = { mode: Mode; why: "chosen" } | { mode: "rust"; why: "default" } | { mode: "ts"; why: "fallback"; cause: string };

/** `inForce` as the start line says it: `format rust (the default)`, `format ts: the addon is not built`. */
export function formatShown(f: InForce): string {
  switch (f.why) {
    case "chosen":
      return `format ${f.mode}`;
    case "default":
      return "format rust (the default)";
    case "fallback":
      return `format ts: ${f.cause}`;
  }
}

export type Addon = typeof import("grove-format-napi");

/** Whether the addon is not there at all: its package, or the file its loader requires, which then throws MODULE_NOT_FOUND. */
const notBuilt = (e: Error) => "code" in e && e.code === "MODULE_NOT_FOUND";

/** The mode in force and the addon it runs with, from GROVE_FORMAT's value: see this file's head. */
async function decided(value: string | undefined): Promise<{ inForce: InForce; addon: Addon | undefined }> {
  const chosen = modeOf(value);

  if (chosen === "ts") return { inForce: { mode: "ts", why: "chosen" }, addon: undefined };

  if (chosen !== undefined) {
    try {
      return { inForce: { mode: chosen, why: "chosen" }, addon: await import("grove-format-napi") };
    } catch (e) {
      throw new Error(`GROVE_FORMAT=${chosen} needs the Node addon, which did not load: build it with scripts/build-addon.sh`, { cause: e });
    }
  }

  try {
    return { inForce: { mode: "rust", why: "default" }, addon: await import("grove-format-napi") };
  } catch (e) {
    // Only an addon that is not there: a fresh clone on a machine without Rust. One that is there
    // and does not load (built for another machine, or cut short) is a broken deployment, which
    // must not go on as the other implementation with a warning for its only sign.
    if (!(e instanceof Error) || !notBuilt(e)) {
      throw new Error("GROVE_FORMAT is unset and the Node addon is there but did not load: build it again with scripts/build-addon.sh, or set GROVE_FORMAT=ts", { cause: e });
    }

    const cause = "the addon is not built";

    process.emitWarning(`GROVE_FORMAT is unset and ${cause}: the format layer is the TypeScript. For the Rust, build the addon with scripts/build-addon.sh`, { code: "GROVE_FORMAT_FALLBACK" });

    return { inForce: { mode: "ts", why: "fallback", cause }, addon: undefined };
  }
}

export const started = await decided(process.env.GROVE_FORMAT);

/** The mode this process runs, and why, decided once as this module loads. Code and tests ask this, never GROVE_FORMAT. */
export const inForce: InForce = started.inForce;
