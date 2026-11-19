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

/// What a binding hands to JavaScript of any error of this crate, so that one function in a
/// binding translates them all: the error's code, its cause's code if it wraps another error,
/// whether a limit the caller set was hit, and (from `Display`) its message.
///
/// Every error enum of the crate implements it beside its own `code()`, which these answer
/// with. Running out of memory is never a limit: the caller set no limit on the host's memory.
pub trait CodedError: std::error::Error {
    /// The error's stable code, such as `pack.not_a_pack`.
    fn code(&self) -> &'static str;

    /// The code of the error this one wraps, such as `zlib.corrupt` under `pack.zlib`; `None`
    /// for an error that wraps none.
    fn cause_code(&self) -> Option<&'static str>;

    /// Whether the input was refused for going over a limit the caller set, rather than for
    /// being malformed or for want of memory.
    fn is_limit(&self) -> bool;
}
