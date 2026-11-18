//! Git's formats as grove reads them, in Rust. So far: deltas.
//!
//! Nothing here is async and nothing here does I/O: every function takes bytes and returns bytes
//! or an error. The TypeScript store in `packages/store/src/format` is what grove runs today.

pub mod delta;
