//! The addon's [`PlanWalk`]: the core's [`Plan`] of a fetch's pack, which of what was selected
//! goes as its stored delta and in what order, kept between calls by the rules of
//! [`super::select::SelectWalk`] (`select.rs` says them, how its bases and entries cross, and what
//! it allocates). It is made only by a finished selection's `plan`, which it takes: it has no
//! constructor, and `new` of its class throws.

use super::bytes::with_borrowed_bytes;
use super::errors::{Fault, thrown, unwound};
use super::kept::{Called, Held, Kept, Refusal, State, refusing};
use super::select::{SelectWalk, Selecting};
use super::values::{js_number, js_size, key, size};
use super::walk::{ID_HEX_LEN, hex_of, valid_hex};
use grove_format::object::ObjectId;
use grove_format::walk::{Entry, Plan, PlanStep};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, JsNumber, JsString, JsTypedArray, Result};
use napi_derive::napi;
use std::panic::{AssertUnwindSafe, catch_unwind};

type StdResult<T, E> = std::result::Result<T, E>;

/// A plan's base or entry as it crosses: an id, then its base's id or zeros.
const PAIR_RECORD_LEN: usize = 2 * ID_HEX_LEN;

/// The id that stands for no base.
const ZERO_OID_HEX: [u8; ID_HEX_LEN] = [b'0'; ID_HEX_LEN];

/// The plan of a fetch's pack: the core's [`Plan`], kept between calls.
#[napi(custom_finalize)]
pub struct PlanWalk {
    kept: Kept<Planning>,
}

/// A plan, and the ids or entries its last step handed out, packed.
struct Planning {
    plan: Plan,
    handed: Handed,
}

enum Handed {
    Nothing,
    Ids(Vec<u8>),
    Entries(Vec<u8>),
}

impl Held for Planning {
    const CLASS: &'static str = "PlanWalk";
    const POISONED: Fault = Fault::Poisoned("this PlanWalk panicked before, and was thrown away");

    fn bytes(&self) -> Option<usize> {
        let handed = match &self.handed {
            Handed::Nothing => 0,
            Handed::Ids(v) | Handed::Entries(v) => v.capacity(),
        };

        self.plan.bytes().checked_add(handed)
    }
}

impl PlanWalk {
    /// The plan of `selection`, which [`SelectWalk::plan`] takes: the one way to make a
    /// `PlanWalk`, so that no export takes one of the addon's classes as an argument (napi-rs 2
    /// unwraps one without checking its class).
    pub(super) fn of(env: Env, selection: &SelectWalk, thin: bool) -> Result<Self> {
        let mut from = selection.kept.borrow_mut_or_busy(env)?;
        let called = planned(&mut from, thin);
        let plan = selection.kept.finish_call(env, &mut from, called)?;
        let walk = Planning {
            plan,
            handed: Handed::Nothing,
        };

        Ok(Self {
            kept: Kept::new(env, walk)?,
        })
    }
}

#[napi]
impl PlanWalk {
    /// What the plan needs next, by name: `bases` (at most `max_ids` ids, which `ids` gives),
    /// `wait`, `send` (at most `max_ids` entries, which `entries` gives) or `done`.
    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsString> {
        unwound(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let name = self.kept.call(env, &mut state, |w| plan_step(w, max_ids))?;

            key(env, name)
        })
    }

    /// The ids the last step said `bases` for, packed. Pass `take` to consume the batch.
    #[napi]
    pub fn ids(&self, env: Env, take: Option<bool>) -> Result<JsTypedArray> {
        unwound(env, || {
            self.kept
                .packed(env, take.unwrap_or(false), |w| match &mut w.handed {
                    Handed::Ids(ids) => Some(ids),
                    Handed::Nothing | Handed::Entries(_) => None,
                })
        })
    }

    /// The entries the last step said `send` for, packed. Pass `take` to consume the batch.
    #[napi]
    pub fn entries(&self, env: Env, take: Option<bool>) -> Result<JsTypedArray> {
        unwound(env, || {
            self.kept
                .packed(env, take.unwrap_or(false), |w| match &mut w.handed {
                    Handed::Entries(entries) => Some(entries),
                    Handed::Nothing | Handed::Ids(_) => None,
                })
        })
    }

    /// Answers a batch of the ids handed out with their bases, packed as the module says.
    #[napi]
    pub fn answer(&self, env: Env, bases: JsTypedArray) -> Result<()> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(bases, |bases| {
                refusing(&mut state, |w| bases_all(&mut w.plan, bases))
            })?;

            self.kept.finish_call(env, &mut state, called)
        })
    }

    /// How many objects the pack holds; once every base is answered.
    #[napi]
    pub fn objects(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let n = self.kept.call(env, &mut state, |w| Ok(w.plan.objects()?))?;

            env.create_double(js_size(n, "objects").map_err(|e| thrown(env, &e))?)
        })
    }

    /// How many of the pack's objects go as deltas; once every base is answered.
    #[napi]
    pub fn deltas(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let n = self.kept.call(env, &mut state, |w| Ok(w.plan.deltas()?))?;

            env.create_double(js_size(n, "deltas").map_err(|e| thrown(env, &e))?)
        })
    }

    /// The work done, the selection's included ([`Plan::work`]).
    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let work = self.kept.call(env, &mut state, |w| Ok(w.plan.work()))?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

    /// Frees the plan now. Every later call, `close` too, throws `napi.closed`.
    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        unwound(env, || self.kept.close(env))
    }
}

impl ObjectFinalize for PlanWalk {
    fn finalize(self, env: Env) -> Result<()> {
        self.kept.finalize(env)
    }
}

/// The plan of the selection in `state`, which it takes, leaving the state closed. A selection
/// not done (or broken) is refused and kept, so that the refusal loses nothing; one the plan
/// cannot be made of is lost with the plan's error, as the core says, and thrown away (poisoned),
/// so that closing it, as its driver does after the error, succeeds.
fn planned(state: &mut State<Selecting>, thin: bool) -> Called<Plan> {
    let walk = match std::mem::replace(state, State::Poisoned) {
        State::Open(walk) => walk,
        State::Poisoned => return Called::Poisoned,
        State::Closed => {
            *state = State::Closed;
            return Called::Closed;
        }
    };

    if let Err(e) = walk.select.selected() {
        *state = State::Open(walk);
        return Called::Returned(Err(Refusal::Walk(e).into()));
    }

    // Unwind safety: the selection is moved in and never seen again, whatever happens.
    let ran = catch_unwind(AssertUnwindSafe(move || walk.select.plan(thin)));

    match ran {
        Ok(Ok(plan)) => {
            *state = State::Closed;
            Called::Returned(Ok(plan))
        }
        Ok(Err(e)) => Called::Returned(Err(Refusal::Walk(e).into())),
        Err(payload) => Called::Panicked(super::errors::panic_message(payload.as_ref())),
    }
}

/// A plan's next step, its ids or entries kept packed beside it, and the step's name.
fn plan_step(w: &mut Planning, max_ids: usize) -> StdResult<&'static str, Refusal> {
    w.handed = Handed::Nothing;

    match w.plan.step(max_ids)? {
        PlanStep::Bases(ids) => {
            w.handed = Handed::Ids(hex_of(ids)?);
            Ok("bases")
        }
        PlanStep::Send(entries) => {
            w.handed = Handed::Entries(entries_of(entries)?);
            Ok("send")
        }
        PlanStep::Wait => Ok("wait"),
        PlanStep::Done => Ok("done"),
    }
}

/// `entries` packed: each id, then its base's or zeros.
fn entries_of(entries: &[Entry]) -> StdResult<Vec<u8>, Fault> {
    let len = entries
        .len()
        .checked_mul(PAIR_RECORD_LEN)
        .ok_or(Fault::OutOfMemory)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len).map_err(|_| Fault::OutOfMemory)?;

    for e in entries {
        out.extend_from_slice(&e.id.hex());
        out.extend_from_slice(&e.base.map_or(ZERO_OID_HEX, |b| b.hex()));
    }

    Ok(out)
}

/// Gives the plan every base packed in `packed`, once the whole buffer has been read: records
/// of 80 bytes, else [`Fault::BadAnswers`], and none is given. A broken plan refuses any.
fn bases_all(plan: &mut Plan, packed: &[u8]) -> StdResult<(), Refusal> {
    plan.check_unbroken()?;

    let (records, []) = packed.as_chunks::<PAIR_RECORD_LEN>() else {
        return Err(Fault::BadAnswers.into());
    };

    if !records.iter().all(|r| valid_hex(r)) {
        return Err(Fault::BadAnswers.into());
    }

    for r in records {
        let (id, base) = pair(r).ok_or(Fault::BadAnswers)?;

        plan.answer(id, base)?;
    }

    Ok(())
}

/// An id and its base (none for zeros), from a record.
fn pair(record: &[u8; PAIR_RECORD_LEN]) -> Option<(ObjectId, Option<ObjectId>)> {
    let (id, base) = record.split_at(ID_HEX_LEN);
    let id = ObjectId::from_hex(id)?;

    if base == ZERO_OID_HEX {
        return Some((id, None));
    }

    Some((id, Some(ObjectId::from_hex(base)?)))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::disallowed_macros, clippy::disallowed_methods)]

    use super::*;

    const A: ObjectId = ObjectId([0xa0; 20]);
    const B: ObjectId = ObjectId([0xb0; 20]);

    #[test]
    fn a_base_and_an_entry_cross_as_an_id_and_its_base_or_forty_zeros() {
        let whole: [u8; PAIR_RECORD_LEN] = [A.hex(), ZERO_OID_HEX].concat().try_into().unwrap();
        let delta: [u8; PAIR_RECORD_LEN] = [A.hex(), B.hex()].concat().try_into().unwrap();

        assert_eq!(pair(&whole), Some((A, None)));
        assert_eq!(pair(&delta), Some((A, Some(B))));
        assert_eq!(
            entries_of(&[
                Entry { id: A, base: None },
                Entry {
                    id: B,
                    base: Some(A)
                }
            ]),
            Ok([whole, [B.hex(), A.hex()].concat().try_into().unwrap()].concat())
        );

        let mut upper = delta;

        upper.make_ascii_uppercase();

        assert_eq!(pair(&upper), None);
    }
}
