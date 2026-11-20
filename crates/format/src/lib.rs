//! Git's formats as grove reads them, in Rust: pkt-lines, objects, zlib, deltas and packs; the
//! checks `git fsck` makes of objects; what a client asks for in a push or a fetch; and the walks
//! over a repository's objects that a fetch, gc and a push's check of its refs make.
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
pub mod walk;
pub mod zlib;

/// What a binding hands to JavaScript of any error of this crate, so that one function in a
/// binding translates them all: the error's code, its cause's code if it wraps another error,
/// whether a limit the caller set was hit, whose fault it is, and (from `Display`) its message.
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

    /// Whose fault the error is, which a host acts on: the pusher's input, a limit the caller
    /// set (exactly when [`CodedError::is_limit`] is true), or the host's own. A wrapper answers
    /// with its cause's fault where the cause is the host's.
    fn blame(&self) -> Blame;
}

/// Whose fault an error is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Blame {
    /// The input is malformed, or is not what git accepts: the pusher's or the client's to fix.
    Input,
    /// The input is over a limit the caller set.
    Limit,
    /// The host's own: memory it could not give, an invariant of this crate found broken, zlib
    /// failing to compress, or a call the caller should not have made (a base nobody asked for,
    /// another object than the one asked for, a line too long to write). No input is to blame.
    Host,
}

impl Blame {
    /// A stable name for it, which a binding hands to JavaScript: `input`, `limit` or `host`.
    pub fn name(self) -> &'static str {
        match self {
            Self::Input => "input",
            Self::Limit => "limit",
            Self::Host => "host",
        }
    }
}
