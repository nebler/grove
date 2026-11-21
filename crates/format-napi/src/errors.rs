use super::requests::js_spent;
use grove_format::pktline;
use grove_format::{Blame, CodedError};
use napi::{Env, Error, JsError, JsUnknown, Result, Status};
use std::any::Any;
use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};

pub(crate) const PANIC: &str = "napi.panic";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Fault {
    BadNumber { name: &'static str },
    BadKind,
    BadSpecial,
    Poisoned(&'static str),
    Closed(&'static str),
    Busy(&'static str),
    SelectionTaken,
    OutOfMemory,
    BadService,
    BadRefs,
    BadNames,
    NotLsRefs,
    BadIds,
    BadAnswers,
    BadScope,
    BadStored,
    BadText,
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
            Self::Poisoned(message) => f.write_str(message),
            Self::Closed(class) => write!(f, "this {class} was closed"),
            Self::Busy(class) => write!(
                f,
                "this {class} was called while a call on it was still running"
            ),
            Self::SelectionTaken => {
                write!(f, "this SelectWalk was closed, or a plan was made of it")
            }
            Self::OutOfMemory => write!(f, "no memory for what the addon copies or lists"),
            Self::BadService => write!(f, "a service is git-upload-pack or git-receive-pack"),
            Self::BadRefs => write!(
                f,
                "refs to advertise are packed as docs/development.md says"
            ),
            Self::BadNames => write!(f, "ref names to match each end with a NUL"),
            Self::NotLsRefs => write!(f, "only an ls-refs asks for refs"),
            Self::BadIds => write!(f, "ids are 40 lowercase hex digits each, one after another"),
            Self::BadAnswers => {
                write!(f, "a walk's answers are packed as docs/development.md says")
            }
            Self::BadScope => write!(f, "a walk's scope is history or everything"),
            Self::BadStored => {
                write!(
                    f,
                    "stored objects to mark are packed as docs/development.md says"
                )
            }
            Self::BadText => write!(f, "a kept verdict's text is UTF-8"),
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
            Self::Poisoned(_) => "napi.poisoned",
            Self::Closed(_) | Self::SelectionTaken => "napi.closed",
            Self::Busy(_) => "napi.busy",
            Self::OutOfMemory => "napi.out_of_memory",
            Self::BadService => "napi.bad_service",
            Self::BadRefs => "napi.bad_refs",
            Self::BadNames => "napi.bad_names",
            Self::NotLsRefs => "napi.not_ls_refs",
            Self::BadIds => "napi.bad_ids",
            Self::BadAnswers => "napi.bad_answers",
            Self::BadScope => "napi.bad_scope",
            Self::BadStored => "napi.bad_stored",
            Self::BadText => "napi.bad_text",
        }
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn blame(&self) -> Blame {
        match self {
            Self::BadNumber { .. }
            | Self::BadKind
            | Self::BadSpecial
            | Self::Poisoned(_)
            | Self::Closed(_)
            | Self::SelectionTaken
            | Self::Busy(_)
            | Self::OutOfMemory
            | Self::BadService
            | Self::BadRefs
            | Self::BadNames
            | Self::NotLsRefs
            | Self::BadIds
            | Self::BadAnswers
            | Self::BadScope
            | Self::BadStored
            | Self::BadText => Blame::Host,
        }
    }
}

pub(crate) fn catching_panics<T>(env: Env, f: impl FnOnce() -> Result<T>) -> Result<T> {
    catch_unwind(AssertUnwindSafe(f)).unwrap_or_else(|payload| {
        let message = panic_message(payload.as_ref());
        let made = catch_unwind(AssertUnwindSafe(|| {
            build_js_error(env, PANIC, None, Blame::Host, false, &message, None)
        }));

        Err(made.unwrap_or_else(|_| Error::new(Status::PendingException, message)))
    })
}

pub(crate) fn panic_message(payload: &(dyn Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| String::from(*s))
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| String::from("a panic with no message"))
}

pub(crate) fn thrown<E: CodedError>(env: Env, e: &E) -> Error {
    thrown_with_spent(env, e, None)
}

pub(crate) fn thrown_with_spent<E: CodedError>(
    env: Env,
    e: &E,
    spent: Option<pktline::Bound>,
) -> Error {
    build_js_error(
        env,
        e.code(),
        e.cause_code(),
        e.blame(),
        e.is_limit(),
        &e.to_string(),
        spent,
    )
}

pub(crate) fn build_js_error(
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
        Ok(object) => Error::from(object),
        Err(e) => e,
    }
}
