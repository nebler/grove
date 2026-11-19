//! `grove-format` as a Node addon. Each export translates JavaScript's values into the core's,
//! calls the core, and translates the answer back: no check, no limit and no decision lives
//! here, so the WebAssembly binding to come behaves the same.
//!
//! An error reaches JavaScript as an `Error` with the core's `code`, `causeCode` when it wraps
//! another error, `isLimit`, and the core's message (its `Display`), all made by [`thrown`]. A
//! panic does not reach Node: each export runs the core inside [`unwound`], and a panic becomes
//! an `Error` whose code is [`PANIC`].
//!
//! [`PackIngest`] is the one value JavaScript keeps between calls: it owns its reader, which
//! owns a copy of the pack, and it is freed when JavaScript collects it. A method of it that
//! panics leaves it poisoned: every later call throws [`Fault::Poisoned`]'s code.
//!
//! Bytes JavaScript hands in are read where they lie, during the call, and copied by the core
//! where it keeps them (the pack, a base given). Bytes going out are moved: each `Vec` the core
//! returns becomes the memory of a JavaScript `Uint8Array`, which frees it when collected.

use grove_format::CodedError;
use grove_format::fsck::{self, Special};
use grove_format::object::{ObjectType, hash};
use grove_format::pack::{Batch, Content, Ingest, IngestError, Ingested, Limits, Next};
use napi::bindgen_prelude::{Either3, Uint8Array};
use napi::{Env, Error, JsError, JsUnknown, Result};
use napi_derive::napi;
use std::any::Any;
use std::fmt;
use std::panic::{AssertUnwindSafe, UnwindSafe, catch_unwind};

/// The code of the error a panic in the core becomes. No input should reach one; if one does,
/// JavaScript sees this code rather than the process aborting.
const PANIC: &str = "napi.panic";

/// The largest whole number a JavaScript number holds exactly: 2^53 - 1.
const MAX_SAFE: u64 = (1 << 53) - 1;

/// The id of an object of type `kind` (`blob`, `tree`, `commit` or `tag`) with content `data`,
/// as 40 lowercase hex digits. `data` is borrowed for this call only: the core reads it where
/// JavaScript holds it, and nothing keeps it.
#[napi]
pub fn hash_object(env: Env, kind: String, data: Uint8Array) -> Result<String> {
    let kind = ObjectType::try_from(kind.as_bytes()).map_err(|e| thrown(env, &e))?;
    let data: &[u8] = &data;

    unwound(env, || hash(kind, data).to_hex())
}

/// Checks the object `data` of type `kind` as `git fsck --strict` does; throws the first
/// problem. A blob is any bytes. `data` is read where it lies.
#[napi]
pub fn check_object(env: Env, kind: String, data: Uint8Array) -> Result<()> {
    let kind = ObjectType::try_from(kind.as_bytes()).map_err(|e| thrown(env, &e))?;
    let data: &[u8] = &data;

    unwound(env, || fsck::check(kind, data))?.map_err(|e| thrown(env, &e))
}

/// A blob a tree names as a special file: its id, and which file.
#[napi(object)]
pub struct SpecialFile {
    pub id: String,
    pub kind: String,
}

/// The blobs the tree `tree` names `.gitmodules` or `.gitattributes`, in the tree's order.
#[napi]
pub fn special_files(env: Env, tree: Uint8Array) -> Result<Vec<SpecialFile>> {
    let tree: &[u8] = &tree;

    unwound(env, || {
        fsck::special_files(tree)
            .map(|f| SpecialFile {
                id: f.id.to_hex(),
                kind: String::from(special_name(f.kind)),
            })
            .collect()
    })
}

/// Checks `blob` as the special file `kind` (`gitmodules` or `gitattributes`); throws the first
/// problem.
#[napi]
pub fn check_special(env: Env, kind: String, blob: Uint8Array) -> Result<()> {
    let kind = special_of(&kind).map_err(|e| thrown(env, &e))?;
    let blob: &[u8] = &blob;

    unwound(env, || fsck::check_special(kind, blob))?.map_err(|e| thrown(env, &e))
}

/// Whether a filesystem reads `name` as `.git`.
#[napi]
pub fn is_dot_git(env: Env, name: Uint8Array) -> Result<bool> {
    let name: &[u8] = &name;

    unwound(env, || fsck::is_dot_git(name))
}

/// The limits of a read, each a whole number from 0 to 2^53 - 1 that fits the core's field:
/// [`Limits`], field for field.
#[napi(object)]
pub struct PackLimits {
    pub max_pack_bytes: f64,
    pub max_object_bytes: f64,
    pub max_objects: f64,
    pub max_total_bytes: f64,
    pub max_base_bytes: f64,
}

/// What a step read: [`Batch`], translated.
#[napi(object, js_name = "Batch")]
pub struct JsBatch {
    pub objects: Vec<JsIngested>,
    pub next: Either3<More, Need, Done>,
}

/// [`Next::More`]: `{ more: true }`.
#[napi(object)]
pub struct More {
    pub more: bool,
}

/// [`Next::NeedBase`]: `{ need: id }`.
#[napi(object)]
pub struct Need {
    pub need: String,
}

/// [`Next::Done`]: `{ done: count }`.
#[napi(object)]
pub struct Done {
    pub done: u32,
}

/// One object as a store keeps it: [`Ingested`], translated; its bytes moved, not copied.
#[napi(object, js_name = "Ingested")]
pub struct JsIngested {
    pub id: String,
    pub kind: String,
    pub size: f64,
    pub body: Uint8Array,
    pub delta: Option<JsDelta>,
    pub data: Option<Uint8Array>,
}

/// The delta an object arrived as.
#[napi(object, js_name = "Delta")]
pub struct JsDelta {
    pub base: String,
    pub size: f64,
    pub body: Uint8Array,
}

/// A push's pack, read for a store a batch at a time: the core's [`Ingest`], kept between
/// calls. `None` once a method has panicked: it is thrown away, never used again.
#[napi]
pub struct PackIngest {
    ingest: Option<Ingest>,
}

#[napi]
impl PackIngest {
    /// Checks `pack` against `limits` and finds its entries. The core copies the pack; the
    /// buffer JavaScript handed in is not kept.
    #[napi(constructor)]
    pub fn new(env: Env, pack: Uint8Array, limits: PackLimits) -> Result<Self> {
        let limits = core_limits(&limits).map_err(|e| thrown(env, &e))?;
        let pack: &[u8] = &pack;
        let ingest = unwound(env, || Ingest::new(pack, limits))?.map_err(|e| thrown(env, &e))?;

        Ok(Self {
            ingest: Some(ingest),
        })
    }

    /// The next batch, of at most `budget` bytes unless it is one object.
    #[napi]
    pub fn step(&mut self, env: Env, budget: f64) -> Result<JsBatch> {
        let budget = whole(budget, "budget")
            .and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name: "budget" }))
            .map_err(|e| thrown(env, &e))?;
        let batch = self.call(env, |ingest| ingest.step(budget))?;

        js_batch(batch).map_err(|e| thrown(env, &e))
    }

    /// Answers a need: the base is the object of type `kind` with content `data`, which the core
    /// copies.
    #[napi]
    pub fn give_base(&mut self, env: Env, kind: String, data: Uint8Array) -> Result<()> {
        let kind = ObjectType::try_from(kind.as_bytes()).map_err(|e| thrown(env, &e))?;
        let data: &[u8] = &data;

        self.call(env, |ingest| ingest.give_base(kind, data))
    }

    /// Answers a need: there is no such object.
    #[napi]
    pub fn no_base(&mut self, env: Env) -> Result<()> {
        self.call(env, Ingest::no_base)
    }

    /// The bytes the read has cost so far, as the core's `Limits::max_total_bytes` counts them.
    #[napi]
    pub fn charged(&mut self, env: Env) -> Result<f64> {
        let charged = self.call(env, |ingest| Ok(ingest.charged()))?;

        js_number(charged, "charged").map_err(|e| thrown(env, &e))
    }

    /// Runs `call` on the kept reader, translating its error, a panic in it and a reader thrown
    /// away into JavaScript errors.
    fn call<T>(
        &mut self,
        env: Env,
        call: impl FnOnce(&mut Ingest) -> std::result::Result<T, IngestError>,
    ) -> Result<T> {
        match guarded(&mut self.ingest, call) {
            Called::Returned(Ok(value)) => Ok(value),
            Called::Returned(Err(e)) => Err(thrown(env, &e)),
            Called::Panicked(message) => Err(error(env, PANIC, None, false, &message)),
            Called::Poisoned => Err(thrown(env, &Fault::Poisoned)),
        }
    }
}

/// What a call on a kept reader came to, before it is a JavaScript value.
#[derive(Debug, PartialEq, Eq)]
enum Called<T> {
    Returned(std::result::Result<T, IngestError>),
    /// The call panicked, with this message; the reader is thrown away.
    Panicked(String),
    /// A call before this one panicked: there is no reader to call.
    Poisoned,
}

/// Runs `call` on the reader in `slot`, which is taken out for the call and put back only if
/// the call returns: a reader whose call panicked may be half way through a change, so it is
/// dropped, and `slot` stays empty for good.
fn guarded<T>(
    slot: &mut Option<Ingest>,
    call: impl FnOnce(&mut Ingest) -> std::result::Result<T, IngestError>,
) -> Called<T> {
    let Some(mut ingest) = slot.take() else {
        return Called::Poisoned;
    };
    // Unwind safety is what the slot gives: after a panic nothing sees the reader again.
    let ran = catch_unwind(AssertUnwindSafe(move || {
        let result = call(&mut ingest);

        (ingest, result)
    }));

    match ran {
        Ok((ingest, result)) => {
            *slot = Some(ingest);
            Called::Returned(result)
        }
        Err(payload) => Called::Panicked(panic_message(payload.as_ref())),
    }
}

/// The core's limits from JavaScript's: each a whole number from 0 to 2^53 - 1, which must also
/// fit its field (a `u32` for the count, a `usize`, 32 bits on wasm32, for the byte limits).
fn core_limits(limits: &PackLimits) -> std::result::Result<Limits, Fault> {
    let size = |n: f64, name| {
        whole(n, name).and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name }))
    };

    Ok(Limits {
        max_pack_bytes: size(limits.max_pack_bytes, "maxPackBytes")?,
        max_object_bytes: size(limits.max_object_bytes, "maxObjectBytes")?,
        max_objects: whole(limits.max_objects, "maxObjects")
            .and_then(|n| u32::try_from(n).map_err(|_| Fault::BadNumber { name: "maxObjects" }))?,
        max_total_bytes: whole(limits.max_total_bytes, "maxTotalBytes")?,
        max_base_bytes: size(limits.max_base_bytes, "maxBaseBytes")?,
    })
}

/// `n` as a `u64` if it is a whole number from 0 to 2^53 - 1: not NaN, an infinity, negative or
/// fractional.
fn whole(n: f64, name: &'static str) -> std::result::Result<u64, Fault> {
    #[expect(
        clippy::cast_precision_loss,
        reason = "2^53 - 1 is a whole number an f64 holds exactly"
    )]
    let max = MAX_SAFE as f64;

    if n.is_finite() && n >= 0.0 && n <= max && n.fract() == 0.0 {
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "checked just above: a whole number from 0 to 2^53 - 1, which a u64 holds"
        )]
        Ok(n as u64)
    } else {
        Err(Fault::BadNumber { name })
    }
}

/// `n` as a JavaScript number, if it is one exactly.
fn js_number(n: u64, name: &'static str) -> std::result::Result<f64, Fault> {
    if n <= MAX_SAFE {
        #[expect(
            clippy::cast_precision_loss,
            reason = "checked just above: at most 2^53 - 1, which an f64 holds exactly"
        )]
        Ok(n as f64)
    } else {
        Err(Fault::BadNumber { name })
    }
}

/// A size as a JavaScript number. The core's sizes are at most its limits, which came from
/// JavaScript numbers; past 2^53 - 1 is refused all the same.
fn js_size(n: usize, name: &'static str) -> std::result::Result<f64, Fault> {
    u64::try_from(n)
        .map_err(|_| Fault::BadNumber { name })
        .and_then(|n| js_number(n, name))
}

/// A batch as JavaScript sees it; every byte vector moved into a `Uint8Array`.
fn js_batch(batch: Batch) -> std::result::Result<JsBatch, Fault> {
    let next = match batch.next {
        Next::More => Either3::A(More { more: true }),
        Next::NeedBase(id) => Either3::B(Need { need: id.to_hex() }),
        Next::Done(count) => Either3::C(Done { done: count }),
    };
    let objects = batch
        .objects
        .into_iter()
        .map(js_ingested)
        .collect::<std::result::Result<Vec<_>, Fault>>()?;

    Ok(JsBatch { objects, next })
}

fn js_ingested(o: Ingested) -> std::result::Result<JsIngested, Fault> {
    let kind = o.content.kind();
    let data = match o.content {
        Content::Blob => None,
        Content::Commit(data) | Content::Tree(data) | Content::Tag(data) => {
            Some(Uint8Array::new(data))
        }
    };
    let delta = match o.delta {
        Some(d) => Some(JsDelta {
            base: d.base.to_hex(),
            size: js_size(d.size, "size")?,
            body: Uint8Array::new(d.z),
        }),
        None => None,
    };

    Ok(JsIngested {
        id: o.id.to_hex(),
        kind: String::from(kind.name()),
        size: js_size(o.size, "size")?,
        body: Uint8Array::new(o.z),
        delta,
        data,
    })
}

/// The special file named `name`.
fn special_of(name: &str) -> std::result::Result<Special, Fault> {
    match name {
        "gitmodules" => Ok(Special::Gitmodules),
        "gitattributes" => Ok(Special::Gitattributes),
        _ => Err(Fault::BadSpecial),
    }
}

fn special_name(kind: Special) -> &'static str {
    match kind {
        Special::Gitmodules => "gitmodules",
        Special::Gitattributes => "gitattributes",
    }
}

/// What the addon itself refuses: a value JavaScript gave that has no core value, and a reader
/// thrown away. None is a limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    /// A number that is not a whole number from 0 to 2^53 - 1, or more than its field holds.
    BadNumber { name: &'static str },
    /// A special file's name other than `gitmodules` and `gitattributes`.
    BadSpecial,
    /// A `PackIngest` whose method panicked before.
    Poisoned,
}

impl fmt::Display for Fault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BadNumber { name } => write!(
                f,
                "{name} must be a whole number from 0 to 2^53 - 1 that its field holds"
            ),
            Self::BadSpecial => write!(f, "a special file is gitmodules or gitattributes"),
            Self::Poisoned => write!(f, "this PackIngest panicked before and was thrown away"),
        }
    }
}

impl std::error::Error for Fault {}

impl CodedError for Fault {
    fn code(&self) -> &'static str {
        match self {
            Self::BadNumber { .. } => "napi.bad_number",
            Self::BadSpecial => "napi.bad_special",
            Self::Poisoned => "napi.poisoned",
        }
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        false
    }
}

/// Runs `f`, the core's part of an export, and turns a panic in it into an `Error` whose code is
/// [`PANIC`] and whose message is the panic's, so that a panic never unwinds into Node.
fn unwound<T>(env: Env, f: impl FnOnce() -> T + UnwindSafe) -> Result<T> {
    catch_unwind(f)
        .map_err(|payload| error(env, PANIC, None, false, &panic_message(payload.as_ref())))
}

/// What a panic said.
fn panic_message(payload: &(dyn Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| String::from(*s))
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| String::from("a panic with no message"))
}

/// The JavaScript `Error` a core error becomes. Every export sends its errors through here.
fn thrown<E: CodedError>(env: Env, e: &E) -> Error {
    error(env, e.code(), e.cause_code(), e.is_limit(), &e.to_string())
}

/// An `Error` with `code`, `causeCode` (when there is one), `isLimit` and `message`, which the
/// generated glue throws as it is. If even making it fails, that failure is returned instead:
/// napi then throws an `Error` whose code is napi's status.
fn error(env: Env, code: &str, cause: Option<&str>, limit: bool, message: &str) -> Error {
    let made = (|| {
        let plain = JsError::from(Error::new(String::from(code), message));
        let mut object = plain.into_unknown(env).coerce_to_object()?;

        if let Some(cause) = cause {
            object.set_named_property("causeCode", env.create_string(cause)?)?;
        }

        object.set_named_property("isLimit", env.get_boolean(limit)?)?;

        Ok::<JsUnknown, Error>(object.into_unknown())
    })();

    match made {
        // An Error made from a JavaScript value holds that value, and the glue throws it as it is.
        Ok(object) => Error::from(object),
        Err(e) => e,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;

    #[test]
    fn a_reader_whose_call_panicked_is_thrown_away_and_every_later_call_is_poisoned() {
        let mut slot = Some(
            Ingest::new(
                b"",
                Limits {
                    max_pack_bytes: 0,
                    max_object_bytes: 0,
                    max_objects: 0,
                    max_total_bytes: 0,
                    max_base_bytes: 0,
                },
            )
            .unwrap(),
        );
        let returned = guarded(&mut slot, |ingest| Ok(ingest.charged()));
        let panicked: Called<()> = guarded(&mut slot, |_| panic!("on purpose"));
        let after: Called<u64> = guarded(&mut slot, |ingest| Ok(ingest.charged()));

        assert_eq!(returned, Called::Returned(Ok(0)));
        assert_eq!(panicked, Called::Panicked(String::from("on purpose")));
        assert_eq!(after, Called::Poisoned);
        assert!(slot.is_none());
    }

    #[test]
    fn a_number_is_taken_only_if_it_is_a_whole_number_from_0_to_2_to_the_53_minus_1() {
        let bad = Err(Fault::BadNumber { name: "n" });

        for n in [f64::NAN, f64::INFINITY, -1.0, 0.5, 9_007_199_254_740_992.0] {
            assert_eq!(whole(n, "n"), bad, "{n}");
        }

        assert_eq!(whole(0.0, "n"), Ok(0));
        assert_eq!(whole(9_007_199_254_740_991.0, "n"), Ok(MAX_SAFE));
        assert_eq!(
            js_number(MAX_SAFE + 1, "n"),
            Err(Fault::BadNumber { name: "n" })
        );
    }
}
