// An object's id and the checks a ref move makes of what it reaches and of a path, through the
// switch.
import { InputError } from "../../errors.js";
import { isDotGit as tsIsDotGit } from "../dotnames.js";
import { fsckObject as tsFsckObject, specialFiles as tsSpecialFiles } from "../fsck.js";
import { type SpecialFile, specialFileProblem as tsSpecialFileProblem } from "../gitmodules.js";
import { type ObjectType, hashObject as tsHashObject } from "../objects.js";
import { type HashObject, both, compared, differences } from "./both.js";
import { started, inForce } from "./mode.js";
import { translated, rustCall } from "./rust.js";

const mode = inForce.mode;
const addon = started.addon;

type Special = { oid: string; kind: SpecialFile };

/**
 * Whether two problems a check found agree: both none, or the same text. The TypeScript's text
 * may add the input at fault after the Rust's (`bad mode 100645`, `disallowed submodule url: -x`),
 * which the Rust leaves out: those agree on the text before it.
 */
export function sameProblem(ts: string | null, rust: string | null): boolean {
  if (ts === null || rust === null) return ts === rust;

  return ts === rust || ts.startsWith(`${rust} `) || ts.startsWith(`${rust}: `);
}

const problemShown = (p: string | null) => p ?? "no problem";

/** A check through the addon: the problem's text, or null; memory or a panic is thrown, never a problem. */
function rustProblem(check: () => void): string | null {
  try {
    check();

    return null;
  } catch (e) {
    const error = translated(e instanceof Error ? e : new Error(String(e)));

    if (error instanceof InputError) return error.message;

    throw error;
  }
}

/** The id of an object of type `kind` with content `data`, from the implementation GROVE_FORMAT chose. */
export const hashObject: HashObject = addon === undefined ? tsHashObject : mode === "both" ? both(tsHashObject, addon.hashObject, differences) : addon.hashObject;

/** Why a commit, tree or tag is not well formed by `git fsck --strict`'s rules, or null. */
export function fsckObject(type: ObjectType, data: Buffer): string | null {
  if (addon === undefined) return tsFsckObject(type, data);

  const rust = () => rustProblem(() => addon.checkObject(type, data));

  if (mode !== "both") return rust();

  return compared({ call: "fsckObject", kind: type, size: data.length, agree: sameProblem, show: problemShown }, () => tsFsckObject(type, data), rust, differences);
}

const specialShown = (files: Special[]) => (files.length ? files.map((f) => `${f.oid} ${f.kind}`).join(", ") : "none");

/** The blobs a well-formed tree names .gitmodules or .gitattributes (as files), whose content git checks too. */
export function specialFiles(tree: Buffer): Iterable<Special> {
  if (addon === undefined) return tsSpecialFiles(tree);

  const rust = () => rustCall(() => addon.specialFiles(tree)).map((f) => ({ oid: f.id, kind: f.kind }));

  if (mode !== "both") return rust();

  const agree = (a: Special[], b: Special[]) => specialShown(a) === specialShown(b);

  return compared({ call: "specialFiles", kind: "tree", size: tree.length, agree, show: specialShown }, () => [...tsSpecialFiles(tree)], rust, differences);
}

/** What a .gitmodules or .gitattributes says that git refuses, or null. */
export function specialFileProblem(kind: SpecialFile, blob: Buffer): string | null {
  if (addon === undefined) return tsSpecialFileProblem(kind, blob);

  const rust = () => rustProblem(() => addon.checkSpecial(kind, blob));

  if (mode !== "both") return rust();

  return compared({ call: "specialFileProblem", kind, size: blob.length, agree: sameProblem, show: problemShown }, () => tsSpecialFileProblem(kind, blob), rust, differences);
}

/** Whether a filesystem reads `name` as `.git`. */
export function isDotGit(name: Buffer): boolean {
  if (addon === undefined) return tsIsDotGit(name);

  const rust = () => rustCall(() => addon.isDotGit(name));

  if (mode !== "both") return rust();

  return compared({ call: "isDotGit", kind: "name", size: name.length, agree: (a, b) => a === b, show: String }, () => tsIsDotGit(name), rust, differences);
}
