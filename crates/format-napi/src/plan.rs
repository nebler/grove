use super::bytes::with_borrowed_bytes;
use super::errors::{Fault, catching_panics, thrown};
use super::handle::{
    ByteCountOverflow, CallError, CallOutcome, HandleCell, HandleState, ManagedHandle, Refusal,
    run_refusable,
};
use super::select::{SelectWalk, Selecting};
use super::values::{js_number, js_size, size};
use super::walk::{ID_HEX_LEN, hex_of, valid_hex};
use grove_format::object::ObjectId;
use grove_format::walk::{Entry, Plan, PlanStep};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, JsNumber, JsString, JsTypedArray, Result};
use napi_derive::napi;
use std::panic::{AssertUnwindSafe, catch_unwind};

type StdResult<T, E> = std::result::Result<T, E>;

const PAIR_RECORD_LEN: usize = 2 * ID_HEX_LEN;
const ENTRY_RECORD_LEN: usize = PAIR_RECORD_LEN + 1;

const NO_BASE: [u8; ID_HEX_LEN] = [b'0'; ID_HEX_LEN];

#[napi(custom_finalize)]
pub struct PlanWalk {
    handle: HandleCell<Planning>,
}

struct Planning {
    plan: Plan,
    handed: Handed,
}

enum Handed {
    Nothing,
    Ids(Vec<u8>),
    Entries(Vec<u8>),
}

impl ManagedHandle for Planning {
    const CLASS: &'static str = "PlanWalk";
    const POISONED: Fault =
        Fault::Poisoned("this PlanWalk panicked or lost a batch before, and was thrown away");

    fn held_bytes(&self) -> StdResult<usize, ByteCountOverflow> {
        let handed = match &self.handed {
            Handed::Nothing => 0,
            Handed::Ids(v) | Handed::Entries(v) => v.capacity(),
        };

        self.plan
            .bytes()
            .checked_add(handed)
            .ok_or(ByteCountOverflow)
    }
}

impl PlanWalk {
    pub(super) fn of(env: Env, selection: &SelectWalk, thin: bool) -> Result<Self> {
        let mut from = selection.handle.borrow_mut_or_busy(env)?;
        let outcome = planned(&mut from, thin);
        let plan = selection.handle.finish_call(env, &mut from, outcome)?;
        let walk = Planning {
            plan,
            handed: Handed::Nothing,
        };

        Ok(Self {
            handle: HandleCell::new(env, walk)?,
        })
    }
}

#[napi]
impl PlanWalk {
    #[napi]
    pub fn step(&self, env: Env, max_ids: f64) -> Result<JsString> {
        catching_panics(env, || {
            let max_ids = size(max_ids, "maxIds").map_err(|e| thrown(env, &e))?;
            self.handle.step(env, |w| plan_step(w, max_ids))
        })
    }

    #[napi]
    pub fn ids(&self, env: Env, take: Option<bool>) -> Result<JsTypedArray> {
        catching_panics(env, || {
            self.handle
                .packed(env, take.unwrap_or(false), |w| match &mut w.handed {
                    Handed::Ids(ids) => Some(ids),
                    Handed::Nothing | Handed::Entries(_) => None,
                })
        })
    }

    #[napi]
    pub fn entries(&self, env: Env, take: Option<bool>) -> Result<JsTypedArray> {
        catching_panics(env, || {
            self.handle
                .packed(env, take.unwrap_or(false), |w| match &mut w.handed {
                    Handed::Entries(entries) => Some(entries),
                    Handed::Nothing | Handed::Ids(_) => None,
                })
        })
    }

    #[napi]
    pub fn answer(&self, env: Env, bases: JsTypedArray) -> Result<()> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(bases, |bases| {
                run_refusable(&mut state, |w| bases_all(&mut w.plan, bases))
            })?;

            self.handle.finish_call(env, &mut state, outcome)
        })
    }

    #[napi]
    pub fn objects(&self, env: Env) -> Result<JsNumber> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let n = self
                .handle
                .call(env, &mut state, |w| Ok(w.plan.objects()?))?;

            env.create_double(js_size(n, "objects").map_err(|e| thrown(env, &e))?)
        })
    }

    #[napi]
    pub fn deltas(&self, env: Env) -> Result<JsNumber> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let n = self
                .handle
                .call(env, &mut state, |w| Ok(w.plan.deltas()?))?;

            env.create_double(js_size(n, "deltas").map_err(|e| thrown(env, &e))?)
        })
    }

    #[napi]
    pub fn work(&self, env: Env) -> Result<JsNumber> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let work = self.handle.call(env, &mut state, |w| Ok(w.plan.work()))?;

            env.create_double(js_number(work, "work").map_err(|e| thrown(env, &e))?)
        })
    }

    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        catching_panics(env, || self.handle.close(env))
    }
}

impl ObjectFinalize for PlanWalk {
    fn finalize(self, env: Env) -> Result<()> {
        self.handle.finalize(env)
    }
}

fn planned(state: &mut HandleState<Selecting>, thin: bool) -> CallOutcome<Plan> {
    let walk = match state.take_open_or_poison() {
        Ok(walk) => walk,
        Err(outcome) => return outcome,
    };

    if let Err(e) = walk.select.check_finished() {
        *state = HandleState::Open(walk);
        return CallOutcome::Returned(Err(Refusal::Walk(e).into()));
    }

    let ran = catch_unwind(AssertUnwindSafe(move || walk.select.plan(thin)));

    match ran {
        Ok(Ok(plan)) => {
            *state = HandleState::Closed;
            CallOutcome::Returned(Ok(plan))
        }
        Ok(Err(e)) => CallOutcome::Returned(Err(Refusal::Walk(e).into())),
        Err(payload) => CallOutcome::Panicked(super::errors::panic_message(payload.as_ref())),
    }
}

fn plan_step(w: &mut Planning, max_ids: usize) -> StdResult<&'static str, CallError<Fault>> {
    w.handed = Handed::Nothing;

    match w.plan.step(max_ids).map_err(Refusal::Walk)? {
        PlanStep::Bases(ids) => {
            w.handed = Handed::Ids(hex_of(ids).map_err(CallError::OutputLost)?);
            Ok("bases")
        }
        PlanStep::Send(entries) => {
            w.handed = Handed::Entries(entries_of(entries).map_err(CallError::OutputLost)?);
            Ok("send")
        }
        PlanStep::Wait => Ok("wait"),
        PlanStep::Done => Ok("done"),
    }
}

fn entries_of(entries: &[Entry]) -> StdResult<Vec<u8>, Fault> {
    let len = entries
        .len()
        .checked_mul(ENTRY_RECORD_LEN)
        .ok_or(Fault::OutOfMemory)?;
    let mut out = Vec::new();

    out.try_reserve_exact(len).map_err(|_| Fault::OutOfMemory)?;

    for e in entries {
        out.extend_from_slice(&e.id.hex());
        out.extend_from_slice(&e.base.map_or(NO_BASE, |b| b.hex()));
        out.push(if e.is_base { b'1' } else { b'0' });
    }

    Ok(out)
}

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

fn pair(record: &[u8; PAIR_RECORD_LEN]) -> Option<(ObjectId, Option<ObjectId>)> {
    let (id, base) = record.split_at(ID_HEX_LEN);
    let id = ObjectId::from_hex(id)?;

    if base == NO_BASE {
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
        let whole: [u8; PAIR_RECORD_LEN] = [A.hex(), NO_BASE].concat().try_into().unwrap();
        let delta: [u8; PAIR_RECORD_LEN] = [A.hex(), B.hex()].concat().try_into().unwrap();

        assert_eq!(pair(&whole), Some((A, None)));
        assert_eq!(pair(&delta), Some((A, Some(B))));
        assert_eq!(
            entries_of(&[
                Entry {
                    id: A,
                    base: None,
                    is_base: true
                },
                Entry {
                    id: B,
                    base: Some(A),
                    is_base: false,
                }
            ]),
            Ok([whole.as_slice(), b"1", &B.hex(), &A.hex(), b"0"].concat())
        );

        let mut upper = delta;

        upper.make_ascii_uppercase();

        assert_eq!(pair(&upper), None);
    }

    fn ready_to_ask_bases() -> Planning {
        use grove_format::walk::{Found, Limits, Page, Read, Select, SelectStep};

        let commit = format!(
            "tree {}\nauthor a <a> 0 +0000\ncommitter a <a> 0 +0000\n\nm\n",
            std::str::from_utf8(&B.hex()).unwrap()
        );
        let mut select = Select::new(&[A], &[], false, Limits { max_bytes: 1 << 20 }).unwrap();

        loop {
            match select.step(400).unwrap() {
                SelectStep::Expand(_) => select.page(Page::Last(&[A])).unwrap(),
                SelectStep::TagRefs => select.page(Page::Last(&[])).unwrap(),
                SelectStep::Look(ids)
                | SelectStep::Commits(ids)
                | SelectStep::Trees(ids)
                | SelectStep::Tags(ids) => {
                    let ids: Vec<_> = ids.to_vec();

                    for id in ids {
                        let found = if id == A {
                            Found::Body(Read::Commit, commit.as_bytes())
                        } else if id == B {
                            Found::Body(Read::Tree, b"")
                        } else {
                            Found::Missing
                        };

                        select.answer(id, found).unwrap();
                    }
                }
                SelectStep::Wait => panic!("unexpected wait"),
                SelectStep::Done => break,
            }
        }

        Planning {
            plan: select.plan(false).unwrap(),
            handed: Handed::Nothing,
        }
    }

    #[test]
    fn a_plan_that_cannot_pack_its_step_is_thrown_away() {
        use crate::handle::run_or_poison;
        use grove_format_alloc_tests::refusing;

        let mut state = HandleState::Open(ready_to_ask_bases());
        let refused = refusing(2 * ID_HEX_LEN, 0, || {
            run_or_poison(&mut state, |w| plan_step(w, 400))
        });

        assert_eq!(
            refused,
            CallOutcome::Returned(Err(CallError::OutputLost(Fault::OutOfMemory)))
        );
        assert_eq!(
            run_or_poison(&mut state, |w| plan_step(w, 400)),
            CallOutcome::Poisoned
        );
    }

    #[test]
    fn a_plan_that_cannot_pack_its_send_entries_is_thrown_away() {
        use crate::handle::run_or_poison;
        use grove_format_alloc_tests::refusing;

        let mut w = ready_to_ask_bases();

        assert_eq!(plan_step(&mut w, 2), Ok("bases"));
        w.plan.answer(A, None).unwrap();
        w.plan.answer(B, None).unwrap();
        assert_eq!(plan_step(&mut w, 1), Ok("send"));

        let mut state = HandleState::Open(w);
        let refused = refusing(ENTRY_RECORD_LEN, 0, || {
            run_or_poison(&mut state, |w| plan_step(w, 1))
        });

        assert_eq!(
            refused,
            CallOutcome::Returned(Err(CallError::OutputLost(Fault::OutOfMemory)))
        );
        assert_eq!(
            run_or_poison(&mut state, |w| plan_step(w, 1)),
            CallOutcome::Poisoned
        );
    }

    #[test]
    fn a_plan_wait_step_drops_previous_handed_buffer_capacity() {
        let mut w = ready_to_ask_bases();

        assert_eq!(plan_step(&mut w, 400), Ok("bases"));
        assert!(
            matches!(&w.handed, Handed::Ids(v) if v.len() == 2 * ID_HEX_LEN && v.capacity() == 2 * ID_HEX_LEN)
        );
        assert_eq!(plan_step(&mut w, 400), Ok("wait"));
        assert!(matches!(&w.handed, Handed::Nothing));
        assert_eq!(w.held_bytes(), Ok(w.plan.bytes()));
    }
}
