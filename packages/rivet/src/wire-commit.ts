import { type CommitInput, type FileMode, InputError, LimitError } from "grove-store";
import { base64 } from "./encoding.js";

export const RIVET_MAX_MESSAGE_BYTES = 32 << 20;
const MESSAGE_ENVELOPE_BYTES = 64 << 10;
const MAX_WIRE_COMMIT_BYTES = RIVET_MAX_MESSAGE_BYTES - MESSAGE_ENVELOPE_BYTES;

export interface WireCommit extends Omit<CommitInput, "changes"> {
  changes: Record<string, string | null>;
  bytes: Record<string, string>;
  modes?: Record<string, FileMode>;
}

export function sendableCommit(commit: WireCommit): WireCommit {
  const bytes = Buffer.byteLength(JSON.stringify(commit));

  if (bytes > MAX_WIRE_COMMIT_BYTES) throw new LimitError(`the commit comes to ${bytes} bytes sent, over the ${MAX_WIRE_COMMIT_BYTES} one RivetKit message takes: commit fewer files at once`);

  return commit;
}

const named = (path: string) => path.slice(0, 100);

function recordOf(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new InputError(what);

  return Object.fromEntries(Object.entries(value));
}

function strictBase64(path: string, value: unknown): Buffer {
  const bytes = typeof value === "string" ? Buffer.from(value, "base64") : null;

  if (bytes === null || bytes.toString("base64") !== value) throw new InputError(`${named(path)}: a file's bytes are strict base64`);

  return bytes;
}

function textOrNull(path: string, value: unknown): string | null {
  if (value !== null && typeof value !== "string") throw new InputError(`${named(path)}: a file's text is a string, or null to delete it`);

  return value;
}

export function decodeWireCommit(wire: unknown): CommitInput {
  const { changes, bytes, modes, ...commit } = recordOf(wire, "a commit is an object of changes, bytes and a message");
  const texts = recordOf(changes, "a commit's changes are an object of paths to text or null");
  const binaries = recordOf(bytes, "a commit's bytes are an object of paths to base64");
  const modeOf = modes === undefined ? {} : recordOf(modes, "a commit's modes are an object of paths to modes");
  const contents = new Map<string, string | Uint8Array | null>(Object.entries(texts).map(([path, text]) => [path, textOrNull(path, text)]));

  for (const [path, base64] of Object.entries(binaries)) {
    if (contents.has(path)) throw new InputError(`${named(path)}: a path is in a commit's changes or its bytes, not both`);

    contents.set(path, strictBase64(path, base64));
  }

  for (const path of Object.keys(modeOf)) if ((contents.get(path) ?? null) === null) throw new InputError(`${named(path)}: a mode is for a path the commit writes`);

  const withModes = [...contents].map(([path, content]) => [path, content === null || !Object.hasOwn(modeOf, path) ? content : { mode: modeOf[path], content }]);

  // SAFETY: the store checks every other field of a commit as hostile input (staged.ts), as it does a commit made in process.
  return { ...(commit as Omit<CommitInput, "changes">), changes: Object.fromEntries(withModes) };
}

export function encodeWireCommit(commit: CommitInput): WireCommit {
  const textEntries: [string, string | null][] = [];
  const base64Entries: [string, string][] = [];
  const modeEntries: [string, FileMode][] = [];

  const put = (path: string, content: string | Uint8Array | null) => {
    if (content instanceof Uint8Array) base64Entries.push([path, base64(content)]);
    else textEntries.push([path, content]);
  };

  for (const [path, change] of Object.entries(commit.changes)) {
    if (change instanceof Uint8Array || !(change instanceof Object)) put(path, change);
    else {
      modeEntries.push([path, change.mode]);
      put(path, change.content);
    }
  }

  return { ...commit, changes: Object.fromEntries(textEntries), bytes: Object.fromEntries(base64Entries), modes: Object.fromEntries(modeEntries) };
}
