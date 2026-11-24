import { MAX_COMMIT_PATHS } from "./limits.js";
import { types } from "node:util";
import type { Person } from "./commit.js";
import { InputError, LimitError } from "./errors.js";

export type Content = { text: string } | { bytes: Uint8Array; length: number };

export interface StagedFile {
  path: string;
  content: Content | null;
}

export interface Staged {
  branch: string | undefined;
  expect: string | null | undefined;
  message: string;
  author: Person | undefined;
  files: StagedFile[];
}

const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array.prototype);
const OwnUint8Array = Uint8Array;
const apply = Reflect.apply;

function intrinsic<T>(name: string): (view: Uint8Array) => T {
  const get = Object.getOwnPropertyDescriptor(TYPED_ARRAY, name)?.get;

  if (get === undefined) throw new Error(`%TypedArray%.prototype has no ${name} getter`);

  return (view) => apply(get, view, []);
}

export const byteLengthOf = intrinsic<number>("byteLength");
const byteOffsetOf = intrinsic<number>("byteOffset");
const bufferOf = intrinsic<ArrayBufferLike>("buffer");

const named = (path: string) => path.slice(0, 100);

function stagedContent(path: string, value: unknown): Content | null {
  if (value === null || value === undefined) return null;

  if (typeof value === "string") return { text: value };

  if (!types.isUint8Array(value)) throw new InputError(`${named(path)}: a file's content is a string, a Uint8Array or null`);

  const buffer = bufferOf(value);

  if (types.isSharedArrayBuffer(buffer)) throw new InputError(`${named(path)}: a file's bytes can't be in a SharedArrayBuffer, which another thread may change`);

  const length = byteLengthOf(value);

  return { bytes: new OwnUint8Array(buffer, byteOffsetOf(value), length), length };
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new InputError(`${what} is a string`);

  return value;
}

function optionalText(value: unknown, what: string): string | undefined {
  return value === undefined ? undefined : text(value, what);
}

const field = (o: object, name: string): unknown => Reflect.get(o, name);

function stagedPerson(who: unknown): Person | undefined {
  if (who === undefined) return undefined;

  if (typeof who !== "object" || who === null) throw new InputError("an author has a name and an email");

  const [name, email] = [field(who, "name"), field(who, "email")];

  return { name: text(name, "an author's name"), email: text(email, "an author's email") };
}

function stagedExpect(expect: unknown): string | null | undefined {
  return expect === null ? null : optionalText(expect, "expect");
}

function stagedFiles(changes: unknown): StagedFile[] {
  if (typeof changes !== "object" || changes === null) throw new InputError("a commit's changes are an object of paths");

  const paths = Object.keys(changes);

  if (paths.length > MAX_COMMIT_PATHS) throw new LimitError(`a commit changes at most ${MAX_COMMIT_PATHS} paths`);

  return paths.map((path) => ({ path, content: stagedContent(path, field(changes, path)) }));
}

export function staged(c: unknown): Staged {
  if (typeof c !== "object" || c === null) throw new InputError("a commit is an object of changes and a message");

  const [branch, expect, message, author, changes] = ["branch", "expect", "message", "author", "changes"].map((name) => field(c, name));

  return {
    branch: optionalText(branch, "a branch"),
    expect: stagedExpect(expect),
    message: text(message, "a commit's message"),
    author: stagedPerson(author),
    files: stagedFiles(changes),
  };
}
