import { EDITED_DIR_BYTES, EDITED_ENTRY_BYTES, EDITED_ID_BYTES } from "./limits.js";
import { types } from "node:util";
import type { Person } from "./commit.js";
import { InputError } from "./errors.js";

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

const TYPED_ARRAY: object = Object.getPrototypeOf(Uint8Array.prototype);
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
  if (value === null) return null;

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

const PATH_ID_BYTES = 2 * EDITED_ID_BYTES;

export const DIRECTORY_BYTES = EDITED_DIR_BYTES + 3 * EDITED_ID_BYTES;

function utf8Bytes(text: string): number {
  let bytes = 0;

  for (let at = 0; at < text.length; at++) {
    const unit = text.charCodeAt(at);
    const pair = unit >= 0xd800 && unit < 0xdc00 && at + 1 < text.length && text.charCodeAt(at + 1) >= 0xdc00 && text.charCodeAt(at + 1) < 0xe000;

    bytes += unit < 0x80 ? 1 : unit < 0x800 ? 2 : pair ? 4 : 3;

    if (pair) at++;
  }

  return bytes;
}

export function directoriesOf(path: string): number {
  let directories = 0;

  for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1)) directories++;

  return directories;
}

export function newStateOf(path: string): number {
  const directories = directoriesOf(path);

  return directories * DIRECTORY_BYTES + (directories + 2) * EDITED_ENTRY_BYTES + 7 * utf8Bytes(path) + PATH_ID_BYTES;
}

export interface Listing {
  input: object;
  changes: object;
  keys: readonly string[];
  pathBytes: number;
  newState: number;
  trees: number;
}

export function listed(c: unknown): Listing {
  if (typeof c !== "object" || c === null) throw new InputError("a commit is an object of changes and a message");

  const changes = field(c, "changes");

  if (typeof changes !== "object" || changes === null) throw new InputError("a commit's changes are an object of paths");

  const keys = Object.keys(changes);
  let [pathBytes, newState, trees] = [0, DIRECTORY_BYTES, 1];

  for (const path of keys) {
    pathBytes += utf8Bytes(path);
    newState += newStateOf(path);
    trees += directoriesOf(path);
  }

  return { input: c, changes, keys, pathBytes, newState, trees };
}

function ownValue(changes: object, path: string): unknown {
  if (!Object.hasOwn(changes, path)) throw new InputError(`${named(path)}: a path the commit was called with is no longer in its changes`);

  return field(changes, path);
}

export function staged(listing: Listing): Staged {
  const { input, changes } = listing;
  const [branch, expect, message, author] = ["branch", "expect", "message", "author"].map((name) => field(input, name));

  return {
    branch: optionalText(branch, "a branch"),
    expect: stagedExpect(expect),
    message: text(message, "a commit's message"),
    author: stagedPerson(author),
    files: listing.keys.map((path) => ({ path, content: stagedContent(path, ownValue(changes, path)) })),
  };
}
