//! The module's exports, as `#[wasm_bindgen]` makes them: for each `pub(crate)` function and
//! method marked here, wasm-bindgen generates an exported function of the module that takes and
//! returns numbers (an index into its table of JavaScript values, a pointer into linear memory),
//! and the JavaScript glue that `wasm-bindgen` the command writes around it (`pkg/`), which the
//! loader (`instance.js`) wraps. Every argument is a `&JsValue`, a JavaScript value the glue
//! lends for the call, read here with `js_sys`, but for the length of each byte array, which the
//! loader read with the engine's own getter and passes beside it as an `f64`; every answer is a
//! `JsValue` built here, or a `Result` whose error the glue throws.

use self::bytes::{bytes, copied, length, uint8_array};
use self::errors::{INVALID_ARG, STRING_EXPECTED, bad_argument, thrown};
use self::values::{field, number, special_named};
use crate::walk::{self, Refusal};
use crate::{Fault, check, js_number, kind_of, size};
use grove_format::walk::{Ask, Check, CheckStep, Keep, Limits, Reach, SpecialFound, WalkError};
use js_sys::Uint8Array;
use std::cell::{RefCell, RefMut};
use std::sync::atomic::{AtomicU32, Ordering};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

pub mod bytes;
pub mod errors;
pub mod objects;
pub mod pack;
pub mod requests;
pub mod values;

/// How many calls into this instance's exports are running: one more as each is entered, one less
/// as it returns. A call that traps, or that a JavaScript exception crosses, never returns, and
/// leaves it higher.
static OPEN: AtomicU32 = AtomicU32::new(0);

/// [`OPEN`] as it was when the call returning an error took that error from a caller's code (a
/// setter or a getter, through `Reflect.set` or `Reflect.get`), or 0: every export sets it to 0 as
/// it is entered. The loader reads it in the module's memory, without calling into the instance,
/// when a call throws a `WebAssembly.RuntimeError`: one thrown while it is the loader's own count
/// of the calls running is a caller's, returned as any error is, and any other a trap. Between
/// taking a caller's error and returning it, a call allocates nothing, so cannot trap.
static CALLER_ERROR_AT: AtomicU32 = AtomicU32::new(0);

/// A call into an export, from [`Call::enter`] until it is dropped, as the export returns.
struct Call;

impl Call {
    /// Counts a call in [`OPEN`], and clears [`CALLER_ERROR_AT`]. Every export makes one first.
    fn enter() -> Result<Self, JsValue> {
        let open = OPEN
            .load(Ordering::Relaxed)
            .checked_add(1)
            .ok_or_else(|| thrown(&Fault::Invariant("2^32 calls running at once")))?;

        OPEN.store(open, Ordering::Relaxed);
        CALLER_ERROR_AT.store(0, Ordering::Relaxed);

        Ok(Self)
    }
}

impl Drop for Call {
    fn drop(&mut self) {
        // `enter` counted this call, so there is one to take back. Were there none, the count would
        // be left as it is, higher than the calls running, and the loader would take a caller's
        // error for a trap: an instance thrown away, never a trap kept.
        if let Some(open) = OPEN.load(Ordering::Relaxed).checked_sub(1) {
            OPEN.store(open, Ordering::Relaxed);
        }
    }
}

/// `e`, an exception a caller's code threw, marked as the caller's for the loader
/// ([`CALLER_ERROR_AT`]): it is what the call returns.
fn callers(e: JsValue) -> JsValue {
    CALLER_ERROR_AT.store(OPEN.load(Ordering::Relaxed), Ordering::Relaxed);

    e
}

/// The address of [`CALLER_ERROR_AT`] in the module's memory, where the loader reads it as a
/// little-endian `u32`: the same in every instance of the module.
#[wasm_bindgen(js_name = callerErrorMark)]
pub fn caller_error_mark() -> Result<u32, JsValue> {
    let _call = Call::enter()?;

    u32::try_from(CALLER_ERROR_AT.as_ptr().addr())
        .map_err(|_| thrown(&Fault::Invariant("an address past 4 GiB")))
}

/// In the test build only: a panic, which on this target is a trap.
#[cfg(feature = "trapping")]
#[wasm_bindgen]
#[expect(
    clippy::panic,
    reason = "the one export of the test build, which panics on purpose so that a test sees the loader throw the instance away"
)]
pub fn trap() -> Result<(), JsValue> {
    let _call = Call::enter()?;

    panic!("a panic on purpose, in the trapping build");
}

/// Which of some targets the refs reach, through commits and tags, or everything they reach: the
/// core's [`Reach`] in `Scope::History` or `Scope::Everything`, kept between calls as a
/// [`PackIngest`] is, by the same rules: `&self` and a
/// `RefCell` (`wasm.busy`), and a state thrown away when the ids a step handed out could not be
/// made JavaScript values. Every byte array is copied in once; the answers' bodies are read from
/// that copy.
#[wasm_bindgen]
pub struct ReachWalk {
    state: RefCell<WalkState>,
}

/// Whether a [`ReachWalk`] has a walk to call.
enum WalkState {
    Open(Reach),
    /// The ids a step handed out could not be made JavaScript values: the walk is thrown away.
    Poisoned,
    /// [`ReachWalk::close`] freed the walk.
    Closed,
}

/// How a call on a kept walk failed.
enum WalkFailed {
    /// The core or the binding refused; the walk is kept (the core's error breaks it for good).
    Refused(Refusal),
    /// The ids a step handed out could not be made JavaScript values, for this error.
    Lost(JsValue),
}

#[wasm_bindgen]
impl ReachWalk {
    /// A walk in `scope` (`history`, or none, or `everything`, a name the loader bounded as
    /// `named` says) that looks for `targets` (packed ids), within `limits`, the loader's object
    /// of the one value it read, `maxBytes`, before it read the targets. As in the addon, whose
    /// glue converts the arguments first: a scope that is not a string, then the limits, then the
    /// scope's name. Targets the core would refuse by their count, or that are no whole number of
    /// ids, are refused by their length before they are copied in, as the addon refuses them once
    /// read.
    #[wasm_bindgen(constructor)]
    pub fn new(
        limits: &JsValue,
        targets: &JsValue,
        len: f64,
        scope: &JsValue,
    ) -> Result<ReachWalk, JsValue> {
        let _call = Call::enter()?;

        if !limits.is_object() {
            return Err(bad_argument(INVALID_ARG, "the limits must be an object"));
        }

        let max_bytes = field(limits, "maxBytes")?;
        let scope = if scope.is_undefined() || scope.is_null() {
            None
        } else {
            Some(
                scope
                    .as_string()
                    .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))?,
            )
        };
        let limits = Limits {
            max_bytes: size(max_bytes, "maxBytes").map_err(|e| thrown(&e))?,
        };
        let scope = walk::scope_of(scope.as_deref()).map_err(|e| thrown(&e))?;
        let array = uint8_array(targets)?;
        let len = length(len)?;

        walk::check_targets_len(len, limits).map_err(refused)?;

        let targets = copied(&array, len)?;
        let reach = walk::made(&targets, limits, scope).map_err(refused)?;

        Ok(Self {
            state: RefCell::new(WalkState::Open(reach)),
        })
    }

    /// Takes a page of the refs' ids, packed; true where the driver may stop reading refs.
    pub fn tips(&self, page: &JsValue, len: f64) -> Result<bool, JsValue> {
        let _call = Call::enter()?;

        // Taken before the bytes are, as in the addon.
        let mut state = self.entered()?;
        let page = bytes(page, len)?;

        walk_run(&mut state, |reach| {
            reach
                .check_unbroken()
                .map_err(|e| WalkFailed::Refused(Refusal::Walk(e)))?;

            let ids = walk::ids_of(&page).map_err(|e| WalkFailed::Refused(Refusal::Binding(e)))?;

            reach
                .tips(&ids)
                .map_err(|e| WalkFailed::Refused(Refusal::Walk(e)))
        })
    }

    /// What the walk needs next: at most `max_ids` ids to look up (packed), `"wait"`, or
    /// `"done"`.
    pub fn step(&self, max_ids: &JsValue) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let max_ids = number(max_ids).and_then(|n| size(n, "maxIds").map_err(|e| thrown(&e)))?;
        let mut state = self.entered()?;

        walk_run(&mut state, |reach| match reach.step(max_ids) {
            Ok(Ask::Look(ids)) => {
                let hex = walk::hex_of(ids).map_err(|e| WalkFailed::Lost(thrown(&e)))?;

                Ok(Uint8Array::from(hex.as_slice()).into())
            }
            Ok(Ask::Wait) => Ok(JsValue::from_str("wait")),
            Ok(Ask::Done) => Ok(JsValue::from_str("done")),
            Err(e) => Err(WalkFailed::Refused(Refusal::Walk(e))),
        })
    }

    /// Answers a batch of ids the walk handed out, packed, in one call: the buffer is copied in
    /// once, and the bodies read from the copy.
    pub fn answer(&self, answers: &JsValue, len: f64) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let answers = bytes(answers, len)?;

        walk_run(&mut state, |reach| {
            walk::answer_all(reach, &answers).map_err(WalkFailed::Refused)
        })
    }

    /// For each of `ids` (packed), whether the walk reached it: a byte each, 1 or 0.
    pub fn reached(&self, ids: &JsValue, len: f64) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let ids = bytes(ids, len)?;
        let flags = walk_run(&mut state, |reach| {
            walk::flags(reach, &ids).map_err(WalkFailed::Refused)
        })?;

        Ok(Uint8Array::from(flags.as_slice()).into())
    }

    /// gc's verdict on each of `stored` (packed): a byte each, 1 to keep it, 0 to delete it.
    pub fn mark(&self, stored: &JsValue, len: f64) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let stored = bytes(stored, len)?;
        let verdicts = walk_run(&mut state, |reach| {
            walk::verdicts(reach, &stored).map_err(WalkFailed::Refused)
        })?;

        Ok(Uint8Array::from(verdicts.as_slice()).into())
    }

    /// The work the walk has done.
    pub fn work(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let work = walk_run(&mut state, |reach| Ok(reach.work()))?;

        js_number(work, "work").map_err(|e| thrown(&e))
    }

    /// Frees the walk now. Every later call, `close` too, throws `wasm.closed`; closing one
    /// thrown away does not.
    pub fn close(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        match std::mem::replace(&mut *state, WalkState::Closed) {
            WalkState::Open(_) | WalkState::Poisoned => Ok(()),
            WalkState::Closed => Err(thrown(&Fault::WalkClosed)),
        }
    }
}

impl ReachWalk {
    fn entered(&self) -> Result<RefMut<'_, WalkState>, JsValue> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(&Fault::WalkBusy))
    }
}

/// Runs `call` on the walk in `state`, which the caller has borrowed; throws the walk away if
/// the ids it handed out were lost; and makes an `Error` of a refusal.
fn walk_run<T>(
    state: &mut WalkState,
    call: impl FnOnce(&mut Reach) -> Result<T, WalkFailed>,
) -> Result<T, JsValue> {
    let reach = match state {
        WalkState::Open(reach) => reach,
        WalkState::Poisoned => return Err(thrown(&Fault::WalkPoisoned)),
        WalkState::Closed => return Err(thrown(&Fault::WalkClosed)),
    };

    match call(reach) {
        Ok(value) => Ok(value),
        Err(WalkFailed::Refused(e)) => Err(refused(e)),
        Err(WalkFailed::Lost(e)) => {
            *state = WalkState::Poisoned;
            Err(e)
        }
    }
}

/// The `Error` of what the core or the binding refused of a walk.
fn refused(refusal: Refusal) -> JsValue {
    match refusal {
        Refusal::Walk(e) => thrown(&e),
        Refusal::Binding(e) => thrown(&e),
    }
}

/// The check of a push's ref moves, one root after another on one graph: the core's [`Check`],
/// kept between calls as a [`ReachWalk`] is, by the same rules: `&self` and a `RefCell`
/// (`wasm.busy`), and a state thrown away when the ids a step handed out could not be made
/// JavaScript values. Every byte array is copied in once, but a special file's blob that the core
/// refuses by its length alone, which is never copied ([`Check::special_by_len`]).
#[wasm_bindgen]
pub struct CheckWalk {
    state: RefCell<CheckState>,
}

/// Whether a [`CheckWalk`] has a check to call.
#[expect(
    clippy::large_enum_variant,
    reason = "one per check, which wasm-bindgen boxes whole; boxing the check too would add an allocation that aborts when it fails"
)]
enum CheckState {
    Open(Check),
    /// The ids a step handed out could not be made JavaScript values: the check is thrown away.
    Poisoned,
    /// [`CheckWalk::close`] freed the check.
    Closed,
}

#[wasm_bindgen]
impl CheckWalk {
    /// A check within `limits`, the loader's object of the one value it read, `maxBytes`.
    #[wasm_bindgen(constructor)]
    pub fn new(limits: &JsValue) -> Result<CheckWalk, JsValue> {
        let _call = Call::enter()?;

        if !limits.is_object() {
            return Err(bad_argument(INVALID_ARG, "the limits must be an object"));
        }

        let max_bytes = field(limits, "maxBytes")?;
        let limits = Limits {
            max_bytes: size(max_bytes, "maxBytes").map_err(|e| thrown(&e))?,
        };

        Ok(Self {
            state: RefCell::new(CheckState::Open(Check::new(limits))),
        })
    }

    /// Hands in the next root, `id` (packed), which must be a `must_be` (a name the loader
    /// bounded) where that is given. As in the addon, whose glue converts the arguments first: a
    /// type's name that is not a string, then the name, then the id.
    pub fn root(&self, id: &JsValue, len: f64, must_be: &JsValue) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let must_be = if must_be.is_undefined() || must_be.is_null() {
            None
        } else {
            let name = must_be
                .as_string()
                .ok_or_else(|| bad_argument(STRING_EXPECTED, "expected a string"))?;

            Some(kind_of(&name).map_err(|e| thrown(&e))?)
        };
        let mut state = self.entered()?;
        let id = bytes(id, len)?;

        check_run(&mut state, |check| {
            check
                .check_unbroken()
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))?;

            let id = check::one_id(&id).map_err(|e| CheckFailed::Refused(Refusal::Binding(e)))?;

            check
                .root(id, must_be)
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))
        })
    }

    /// What the walk needs next: at most `max_ids` ids to look up (packed), `"wait"`,
    /// `"special"` or `"settled"`.
    pub fn step(&self, max_ids: &JsValue) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let max_ids = number(max_ids).and_then(|n| size(n, "maxIds").map_err(|e| thrown(&e)))?;
        let mut state = self.entered()?;

        check_run(&mut state, |check| match check.step(max_ids) {
            Ok(CheckStep::Look(ids)) => {
                let hex = walk::hex_of(ids).map_err(|e| CheckFailed::Lost(thrown(&e)))?;

                Ok(Uint8Array::from(hex.as_slice()).into())
            }
            Ok(CheckStep::Wait) => Ok(JsValue::from_str("wait")),
            Ok(CheckStep::Special(_)) => Ok(JsValue::from_str("special")),
            Ok(CheckStep::Settled(_)) => Ok(JsValue::from_str("settled")),
            Err(e) => Err(CheckFailed::Refused(Refusal::Walk(e))),
        })
    }

    /// Answers a batch of ids the walk handed out, packed, in one call: the buffer is copied in
    /// once, and the bodies read from the copy.
    pub fn answer(&self, answers: &JsValue, len: f64) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let answers = bytes(answers, len)?;

        check_run(&mut state, |check| {
            check::answer_all(check, &answers).map_err(CheckFailed::Refused)
        })
    }

    /// The special files the last step handed out, packed.
    pub fn specials(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let packed = check_run(&mut state, |check| {
            let files = check
                .special_files()
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))?;

            check::packed_specials(files).map_err(|e| CheckFailed::Refused(Refusal::Binding(e)))
        })?;

        Ok(Uint8Array::from(packed.as_slice()).into())
    }

    /// Answers the special file `id` as `kind` with the verdict the store keeps: `problem`'s
    /// text (UTF-8) where one was `given`, or no problem where the caller passed null or
    /// undefined. The loader tells the two apart, since it hands on what is not a `Uint8Array` as
    /// null: a problem given that is not one is refused as an argument of the wrong type, as the
    /// addon refuses it, never taken for no problem.
    pub fn kept(
        &self,
        id: &JsValue,
        len: f64,
        kind: &JsValue,
        given: bool,
        problem: &JsValue,
        problem_len: f64,
    ) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let kind = special_named(kind)?;
        let mut state = self.entered()?;
        let id = bytes(id, len)?;
        let problem = if given {
            Some(bytes(problem, problem_len)?)
        } else {
            None
        };

        check_run(&mut state, |check| {
            check::kept(check, &id, kind, problem.as_deref()).map_err(CheckFailed::Refused)
        })
    }

    /// Answers the special file `id` as `kind` with the blob's bytes: what the store is to keep,
    /// null for no problem or the problem's text. A blob the core refuses by its length alone is
    /// not copied in.
    pub fn judge(
        &self,
        id: &JsValue,
        len: f64,
        kind: &JsValue,
        blob: &JsValue,
        blob_len: f64,
    ) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let kind = special_named(kind)?;
        let mut state = self.entered()?;
        let id = bytes(id, len)?;
        let array = uint8_array(blob)?;
        let blob_len = length(blob_len)?;
        let keep = check_run(&mut state, |check| {
            let refused = |e| CheckFailed::Refused(Refusal::Walk(e));

            check.check_unbroken().map_err(refused)?;

            let id = check::one_id(&id).map_err(|e| CheckFailed::Refused(Refusal::Binding(e)))?;

            if let Some(keep) = check.special_by_len(id, kind, blob_len).map_err(refused)? {
                return Ok(keep);
            }

            let blob = copied(&array, blob_len).map_err(CheckFailed::Copy)?;

            check
                .special(id, kind, SpecialFound::Body(&blob))
                .map_err(refused)
        })?;

        match keep {
            Keep::NoProblem => Ok(JsValue::NULL),
            Keep::Problem(e) => Ok(JsValue::from_str(&e.to_string())),
            // Bytes checked always say what to keep.
            Keep::Nothing => Err(thrown(&WalkError::Invariant(
                "bytes checked with nothing to keep",
            ))),
        }
    }

    /// The settled root's refusal, as a pusher is told it, or null where it is whole.
    pub fn refusal(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let text = check_run(&mut state, |check| {
            check
                .verdict()
                .map(|v| v.err().map(|r| r.to_string()))
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))
        })?;

        Ok(text.map_or(JsValue::NULL, |t| JsValue::from_str(&t)))
    }

    /// What the settled root takes out of quarantine, packed, in the order found.
    pub fn checked(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let packed = check_run(&mut state, |check| {
            let ids = check
                .checked()
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))?;

            walk::hex_of(ids).map_err(|e| CheckFailed::Refused(Refusal::Binding(e)))
        })?;

        Ok(Uint8Array::from(packed.as_slice()).into())
    }

    /// For each of `ids` (packed), whether the settled root reached it: a byte each, 1 or 0.
    pub fn reached(&self, ids: &JsValue, len: f64) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let ids = bytes(ids, len)?;
        let flags = check_run(&mut state, |check| {
            check::flags(check, &ids).map_err(CheckFailed::Refused)
        })?;

        Ok(Uint8Array::from(flags.as_slice()).into())
    }

    /// Forgets everything the check met.
    pub fn forget(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        check_run(&mut state, |check| {
            check
                .forget()
                .map_err(|e| CheckFailed::Refused(Refusal::Walk(e)))
        })
    }

    /// The work the check has done.
    pub fn work(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let work = check_run(&mut state, |check| Ok(check.work()))?;

        js_number(work, "work").map_err(|e| thrown(&e))
    }

    /// Frees the check now. Every later call, `close` too, throws `wasm.closed`; closing one
    /// thrown away does not.
    pub fn close(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        match std::mem::replace(&mut *state, CheckState::Closed) {
            CheckState::Open(_) | CheckState::Poisoned => Ok(()),
            CheckState::Closed => Err(thrown(&Fault::CheckClosed)),
        }
    }
}

impl CheckWalk {
    fn entered(&self) -> Result<RefMut<'_, CheckState>, JsValue> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(&Fault::CheckBusy))
    }
}

/// How a call on a kept check failed.
enum CheckFailed {
    /// The core or the binding refused; the check is kept (the core's error breaks it for good).
    Refused(Refusal),
    /// A blob could not be copied in, for this error; the check is kept, the special file still
    /// to be answered.
    Copy(JsValue),
    /// The ids a step handed out could not be made JavaScript values, for this error.
    Lost(JsValue),
}

/// Runs `call` on the check in `state`, which the caller has borrowed; throws the check away if
/// the ids it handed out were lost; and makes an `Error` of a refusal.
fn check_run<T>(
    state: &mut CheckState,
    call: impl FnOnce(&mut Check) -> Result<T, CheckFailed>,
) -> Result<T, JsValue> {
    let check = match state {
        CheckState::Open(check) => check,
        CheckState::Poisoned => return Err(thrown(&Fault::CheckPoisoned)),
        CheckState::Closed => return Err(thrown(&Fault::CheckClosed)),
    };

    match call(check) {
        Ok(value) => Ok(value),
        Err(CheckFailed::Refused(e)) => Err(refused(e)),
        Err(CheckFailed::Copy(e)) => Err(e),
        Err(CheckFailed::Lost(e)) => {
            *state = CheckState::Poisoned;
            Err(e)
        }
    }
}
