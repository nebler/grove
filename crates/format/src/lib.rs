//! Git's formats as grove reads them, in Rust: pkt-lines, objects, zlib, deltas and packs; the
//! checks `git fsck` makes of objects; and what a client asks for in a push or a fetch.
//!
//! Nothing here is async and nothing here does I/O: every function takes bytes and returns
//! values or an error. The TypeScript store in `packages/store/src/format` is what grove runs
//! today.

pub mod delta;
pub mod fsck;
pub mod object;
pub mod pack;
pub mod pktline;
pub mod request;
pub mod zlib;
