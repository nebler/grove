//! What the addon throws: its own errors (`Fault`), every error made a JavaScript `Error`
//! (`thrown`, `coded`, `error`), and the first catch, which keeps a panic from reaching
//! Node (`unwound`).

use super::requests::js_spent;
use grove_format::pktline;
use grove_format::{Blame, CodedError};
use napi::{Env, Error, JsError, JsUnknown, Result, Status};
use std::any::Any;
use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};

/// The code of the error a panic in the core becomes. No input should reach one; if one does,
/// JavaScript sees this code rather than the process aborting.
pub(crate) const PANIC: &str = "napi.panic";

/// What the addon itself refuses: a value JavaScript gave that has no core value, a reader
/// thrown away or closed, and memory the host could not give. None is a limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fault {
    /// A number that is not a whole number from 0 to 2^53 - 1, or more than its field holds.
    BadNumber { name: &'static str },
    /// An object type's name other than `blob`, `tree`, `commit` and `tag`.
    BadKind,
    /// A special file's name other than `gitmodules` and `gitattributes`.
    BadSpecial,
    /// A `PackIngest` whose method panicked before, or lost a batch it could not hand on.
    Poisoned,
    /// A `PackIngest` that was closed.
    Closed,
    /// A `PackIngest` called while a call on it was still running, from JavaScript that call ran.
    Busy,
    /// No memory for what the addon copies or lists beside the core: a tree's special files, a
    /// push's commands and their names, an advertisement's refs, the flags of the refs an
    /// ls-refs wants.
    OutOfMemory,
    /// A service's name other than `git-upload-pack` and `git-receive-pack`.
    BadService,
    /// Refs or HEAD to advertise not packed as the loader packs them.
    BadRefs,
    /// Ref names to match that do not each end with a NUL.
    BadNames,
    /// Refs asked of a request that is not an ls-refs.
    NotLsRefs,
    /// A `ReachWalk` whose method panicked before, or lost the ids a step handed out.
    WalkPoisoned,
    /// A `ReachWalk` that was closed.
    WalkClosed,
    /// A `ReachWalk` called while a call on it was still running, from JavaScript that call ran.
    WalkBusy,
    /// Ids for a walk that are not 40 lowercase hex digits each, one after another.
    BadIds,
    /// A walk's answers not packed as `index.d.ts` says.
    BadAnswers,
    /// A walk's scope other than `history` and `everything`.
    BadScope,
    /// Stored objects to mark not packed as `index.d.ts` says.
    BadStored,
    /// A `CheckWalk` whose method panicked before, or lost the ids a step handed out.
    CheckPoisoned,
    /// A `CheckWalk` that was closed.
    CheckClosed,
    /// A `CheckWalk` called while a call on it was still running, from JavaScript that call ran.
    CheckBusy,
    /// A kept verdict's text that is not UTF-8.
    BadText,
    /// A `SelectWalk` whose method panicked before, or that a plan could not be made of.
    SelectPoisoned,
    /// A `SelectWalk` that was closed, or that a plan was made of.
    SelectClosed,
    /// A `SelectWalk` called while a call on it was still running, from JavaScript that call ran.
    SelectBusy,
    /// A `PlanWalk` whose method panicked before.
    PlanPoisoned,
    /// A `PlanWalk` that was closed.
    PlanClosed,
    /// A `PlanWalk` called while a call on it was still running, from JavaScript that call ran.
    PlanBusy,
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BadNumber { name } => write!(
                f,
                "{name} must be a whole number from 0 to 2^53 - 1 that its field holds"
            ),
            Self::BadKind => write!(f, "an object's type is blob, tree, commit or tag"),
            Self::BadSpecial => write!(f, "a special file is gitmodules or gitattributes"),
            Self::Poisoned => write!(
                f,
                "this PackIngest panicked or lost a batch before, and was thrown away"
            ),
            Self::Closed => write!(f, "this PackIngest was closed"),
            Self::Busy => write!(
                f,
                "this PackIngest was called while a call on it was still running"
            ),
            Self::OutOfMemory => write!(f, "no memory for what the addon copies or lists"),
            Self::BadService => write!(f, "a service is git-upload-pack or git-receive-pack"),
            Self::BadRefs => write!(f, "refs to advertise are packed as index.d.ts says"),
            Self::BadNames => write!(f, "ref names to match each end with a NUL"),
            Self::NotLsRefs => write!(f, "only an ls-refs asks for refs"),
            Self::WalkPoisoned => write!(
                f,
                "this ReachWalk panicked or lost the ids it handed out before, and was thrown away"
            ),
            Self::WalkClosed => write!(f, "this ReachWalk was closed"),
            Self::WalkBusy => write!(
                f,
                "this ReachWalk was called while a call on it was still running"
            ),
            Self::BadIds => write!(f, "ids are 40 lowercase hex digits each, one after another"),
            Self::BadAnswers => write!(f, "a walk's answers are packed as index.d.ts says"),
            Self::BadScope => write!(f, "a walk's scope is history or everything"),
            Self::BadStored => write!(f, "stored objects to mark are packed as index.d.ts says"),
            Self::CheckPoisoned => write!(f, "this CheckWalk panicked before, and was thrown away"),
            Self::CheckClosed => write!(f, "this CheckWalk was closed"),
            Self::CheckBusy => write!(
                f,
                "this CheckWalk was called while a call on it was still running"
            ),
            Self::BadText => write!(f, "a kept verdict's text is UTF-8"),
            Self::SelectPoisoned => {
                write!(f, "this SelectWalk panicked before, and was thrown away")
            }
            Self::SelectClosed => write!(f, "this SelectWalk was closed, or a plan was made of it"),
            Self::SelectBusy => write!(
                f,
                "this SelectWalk was called while a call on it was still running"
            ),
            Self::PlanPoisoned => write!(f, "this PlanWalk panicked before, and was thrown away"),
            Self::PlanClosed => write!(f, "this PlanWalk was closed"),
            Self::PlanBusy => write!(
                f,
                "this PlanWalk was called while a call on it was still running"
            ),
        }
    }
}

impl std::error::Error for Fault {}

impl CodedError for Fault {
    fn code(&self) -> &'static str {
        match self {
            Self::BadNumber { .. } => "napi.bad_number",
            Self::BadKind => "napi.bad_kind",
            Self::BadSpecial => "napi.bad_special",
            Self::Poisoned => "napi.poisoned",
            Self::Closed => "napi.closed",
            Self::Busy => "napi.busy",
            Self::OutOfMemory => "napi.out_of_memory",
            Self::BadService => "napi.bad_service",
            Self::BadRefs => "napi.bad_refs",
            Self::BadNames => "napi.bad_names",
            Self::NotLsRefs => "napi.not_ls_refs",
            Self::WalkPoisoned => "napi.poisoned",
            Self::WalkClosed => "napi.closed",
            Self::WalkBusy => "napi.busy",
            Self::BadIds => "napi.bad_ids",
            Self::BadAnswers => "napi.bad_answers",
            Self::BadScope => "napi.bad_scope",
            Self::BadStored => "napi.bad_stored",
            Self::CheckPoisoned => "napi.poisoned",
            Self::CheckClosed => "napi.closed",
            Self::CheckBusy => "napi.busy",
            Self::BadText => "napi.bad_text",
            Self::SelectPoisoned | Self::PlanPoisoned => "napi.poisoned",
            Self::SelectClosed | Self::PlanClosed => "napi.closed",
            Self::SelectBusy | Self::PlanBusy => "napi.busy",
        }
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        false
    }

    // A value the store should not have passed (a number, a type's or a special file's name), a
    // reader it should not call, or memory it could not give: its own.
    fn blame(&self) -> Blame {
        match self {
            Self::BadNumber { .. }
            | Self::BadKind
            | Self::BadSpecial
            | Self::Poisoned
            | Self::Closed
            | Self::Busy
            | Self::OutOfMemory
            | Self::BadService
            | Self::BadRefs
            | Self::BadNames
            | Self::NotLsRefs
            | Self::WalkPoisoned
            | Self::WalkClosed
            | Self::WalkBusy
            | Self::BadIds
            | Self::BadAnswers
            | Self::BadScope
            | Self::BadStored
            | Self::CheckPoisoned
            | Self::CheckClosed
            | Self::CheckBusy
            | Self::BadText
            | Self::SelectPoisoned
            | Self::SelectClosed
            | Self::SelectBusy
            | Self::PlanPoisoned
            | Self::PlanClosed
            | Self::PlanBusy => Blame::Host,
        }
    }
}

/// The first catch. Runs `f`, all of an export after napi's glue has converted its arguments,
/// and turns a panic in it into an `Error` whose code is [`PANIC`] and whose message is the
/// panic's, so that a panic never unwinds into Node.
///
/// Unwind safety: what `f` touches is the export's own arguments, dropped with it, and for a
/// method of [`PackIngest`] its state, whose reader [`guarded`] takes out for each call into the
/// core; a panic around that leaves the state as it was between calls.
pub(crate) fn unwound<T>(env: Env, f: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or_else(|payload| {
        let message = panic_message(payload.as_ref());
        // Making it can panic as the first did: in a debug build, napi-rs's `debug_assert` that
        // `napi_create_error` succeeded fails when a setter on `Object.prototype` for `code`
        // throws. Then the status `PendingException` alone, which napi's glue throws nothing for
        // (any other status it would make an Error of, with a `code`, and panic outside any
        // catch), so the setter's exception, which V8 holds, is what JavaScript gets.
        let made = catch_unwind(AssertUnwindSafe(|| {
            error(env, PANIC, None, Blame::Host, false, &message, None)
        }));

        Err(made.unwrap_or_else(|_| Error::new(Status::PendingException, message)))
    })
}

/// What a panic said.
pub(crate) fn panic_message(payload: &(dyn Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| String::from(*s))
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| String::from("a panic with no message"))
}

/// The JavaScript `Error` a core error becomes. Every export sends its errors through here, or
/// through [`coded`].
pub(crate) fn thrown<E: CodedError>(env: Env, e: &E) -> Error {
    coded(env, e, None)
}

/// The JavaScript `Error` a core error becomes, with `spent` (`{ lines, bytes }`) where a
/// reading of a request failed after counting it.
pub(crate) fn coded<E: CodedError>(env: Env, e: &E, spent: Option<pktline::Bound>) -> Error {
    error(
        env,
        e.code(),
        e.cause_code(),
        e.blame(),
        e.is_limit(),
        &e.to_string(),
        spent,
    )
}

/// An `Error` with `code`, `causeCode` (when there is one), `blame`, `isLimit`, `message` and
/// `spent` (when there is one), which the generated glue throws as it is. If even making it
/// fails, that failure is returned instead: napi then throws an `Error` whose code is napi's
/// status.
pub(crate) fn error(
    env: Env,
    code: &str,
    cause: Option<&str>,
    blame: Blame,
    limit: bool,
    message: &str,
    spent: Option<pktline::Bound>,
) -> Error {
    let made = (|| {
        let plain = JsError::from(Error::new(String::from(code), message));
        let mut object = plain.into_unknown(env).coerce_to_object()?;

        if let Some(cause) = cause {
            object.set_named_property("causeCode", env.create_string(cause)?)?;
        }

        object.set_named_property("blame", env.create_string(blame.name())?)?;
        object.set_named_property("isLimit", env.get_boolean(limit)?)?;

        if let Some(spent) = spent {
            object.set_named_property("spent", js_spent(env, spent)?)?;
        }

        Ok::<JsUnknown, Error>(object.into_unknown())
    })();

    match made {
        // An Error made from a JavaScript value holds that value, and the glue throws it as it is.
        Ok(object) => Error::from(object),
        Err(e) => e,
    }
}
