//! A push's check, kept between calls: [`CheckWalk`]. What needs no JavaScript is in
//! `crate::check`.

use super::Call;
use super::bytes::{bytes, copied, length, uint8_array};
use super::errors::{INVALID_ARG, STRING_EXPECTED, bad_argument, thrown};
use super::values::{field, number, special_named};
use super::walk::refused;
use crate::walk::{self, Refusal};
use crate::{Fault, check, js_number, kind_of, size};
use grove_format::walk::{Check, CheckStep, Keep, Limits, SpecialFound, WalkError};
use js_sys::Uint8Array;
use std::cell::{RefCell, RefMut};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

/// The check of a push's ref moves, one root after another on one graph: the core's [`Check`],
/// kept between calls as a [`ReachWalk`](super::walk::ReachWalk) is, by the same rules: `&self` and a `RefCell`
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
