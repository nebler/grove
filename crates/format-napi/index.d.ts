// The addon's exports, written by hand to match src/lib.rs. An error is an `Error` with the
// core's `code` (such as `object.bad_type`), `causeCode` when it wraps another error, `isLimit`,
// and the core's message; a panic in the core is an `Error` whose code is `napi.panic`.

/** The id of an object of type `kind` with content `data`: 40 lowercase hex digits. */
export function hashObject(kind: "blob" | "tree" | "commit" | "tag", data: Uint8Array): string;
