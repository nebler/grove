// A ref's name as git's check-ref-format reads it, in the TypeScript: moved here from refs.ts so
// that the switch can run it beside the Rust's without importing refs.ts, which imports the switch.

// git keeps a ref as a file, so its name is at most Linux's PATH_MAX. This also bounds the
// lookups that check a new ref's place (one a directory).
export const MAX_REF_NAME = 4096;

/** Whether `s` is over `max` bytes as UTF-8. A string of more than `max` characters is, without being scanned. */
export const overBytes = (s: string, max: number) => s.length > max || Buffer.byteLength(s) > max;

/**
 * git's check-ref-format, for a full ref name: under refs/; no component empty, starting with
 * "." or ending in ".lock"; no "..", "@{", control characters, space or any of ~ ^ : ? * [ \;
 * not ending in "/" or "."; and at most MAX_REF_NAME bytes.
 */
export function validRefName(name: string): boolean {
  if (overBytes(name, MAX_REF_NAME)) return false;

  if (!name.startsWith("refs/") || name.endsWith(".") || name.includes("..") || name.includes("@{")) return false;

  if (/[\0-\x20\x7f~^:?*[\\]/.test(name)) return false;

  return name.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}
