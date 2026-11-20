//! A fetch's selection and the plan of its pack, kept between calls: [`SelectWalk`] and
//! [`PlanWalk`], by the rules a [`ReachWalk`](super::walk::ReachWalk) keeps: `&self` and a
//! `RefCell` (`wasm.busy`), every byte array copied in once. The ids or entries a step hands out
//! are kept beside the walk until the next step, as in the addon, so nothing is lost: neither is
//! ever poisoned (a panic here is a trap, after which the loader throws the instance away). What
//! needs no JavaScript is in `crate::select`.

use super::Call;
use super::bytes::{bytes, copied, length, uint8_array};
use super::errors::{INVALID_ARG, bad_argument, thrown};
use super::values::{boolean, field, number};
use super::walk::refused;
use crate::select::{self, Handed};
use crate::walk::{Refusal, hex_of, ids_of};
use crate::{Fault, js_number, js_size, size};
use grove_format::walk::{Limits, Page, Plan, Select};
use js_sys::{Float64Array, Uint8Array};
use std::cell::{RefCell, RefMut};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

/// Which objects a fetch sends: the core's [`Select`], kept between calls.
#[wasm_bindgen]
pub struct SelectWalk {
    state: RefCell<Kept<Selecting>>,
}

/// The plan of a fetch's pack: the core's [`Plan`], kept between calls.
#[wasm_bindgen]
pub struct PlanWalk {
    state: RefCell<Kept<Planning>>,
}

struct Selecting {
    select: Select,
    handed: Vec<u8>,
}

struct Planning {
    plan: Plan,
    handed: Handed,
}

/// Whether a walk can be called: open, freed by `close` (or, a selection, taken by its plan), or,
/// a selection, thrown away by a plan that could not be made of it, which `close` then frees.
enum Kept<W> {
    Open(W),
    Closed,
    ThrownAway,
}

#[wasm_bindgen]
impl SelectWalk {
    /// A selection of what `wants` reach beyond `common` (each packed), with include-tag's tags
    /// where `include_tag`, within `limits`, the loader's object of `maxBytes` alone. As in the
    /// addon: the arguments' types, then the limit's number, then the ids, which are refused by
    /// their lengths before they are copied in.
    #[wasm_bindgen(constructor)]
    pub fn new(
        limits: &JsValue,
        wants: &JsValue,
        wants_len: f64,
        common: &JsValue,
        common_len: f64,
        include_tag: &JsValue,
    ) -> Result<SelectWalk, JsValue> {
        let _call = Call::enter()?;

        if !limits.is_object() {
            return Err(bad_argument(INVALID_ARG, "the limits must be an object"));
        }

        let max_bytes = field(limits, "maxBytes")?;
        let (wants, common) = (uint8_array(wants)?, uint8_array(common)?);
        let include_tag = boolean(include_tag)?;
        let limits = Limits {
            max_bytes: size(max_bytes, "maxBytes").map_err(|e| thrown(&e))?,
        };
        let (wants_len, common_len) = (length(wants_len)?, length(common_len)?);

        select::check_ids_len(wants_len, common_len, limits).map_err(refused)?;

        let (wants, common) = (copied(&wants, wants_len)?, copied(&common, common_len)?);
        let select = select::selection(&wants, &common, include_tag, limits).map_err(refused)?;

        Ok(Self {
            state: RefCell::new(Kept::Open(Selecting {
                select,
                handed: Vec::new(),
            })),
        })
    }

    /// What the selection needs next, by name; its ids, if any, are kept for `ids`.
    pub fn step(&self, max_ids: &JsValue) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let max_ids = number(max_ids).and_then(|n| size(n, "maxIds").map_err(|e| thrown(&e)))?;
        let mut state = self.entered()?;
        let w = open(&mut state, Fault::SelectClosed)?;

        w.handed.clear();

        let (name, ids) = select::select_step(&mut w.select, max_ids).map_err(refused)?;

        w.handed = ids;

        Ok(JsValue::from_str(name))
    }

    /// The ids the last step handed out, packed.
    pub fn ids(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::SelectClosed)?;

        Ok(Uint8Array::from(w.handed.as_slice()).into())
    }

    /// Answers a batch of ids the selection handed out, packed, from one copy of the buffer.
    pub fn answer(&self, answers: &JsValue, len: f64) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let answers = bytes(answers, len)?;
        let w = open(&mut state, Fault::SelectClosed)?;

        select::answer_all(&mut w.select, &answers).map_err(refused)
    }

    /// A page of an expansion's rows or of the tag refs' ids, packed; `last` for the last.
    pub fn page(&self, ids: &JsValue, len: f64, last: &JsValue) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let last = boolean(last)?;
        let mut state = self.entered()?;
        let ids = bytes(ids, len)?;
        let w = open(&mut state, Fault::SelectClosed)?;

        w.select
            .check_unbroken()
            .map_err(|e| refused(Refusal::Walk(e)))?;

        let ids = ids_of(&ids).map_err(|e| thrown(&e))?;
        let page = if last {
            Page::Last(&ids)
        } else {
            Page::More(&ids)
        };

        w.select.page(page).map_err(|e| thrown(&e))
    }

    /// What the fetch sends, packed, in order.
    pub fn selected(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::SelectClosed)?;
        let ids = w.select.selected().map_err(|e| thrown(&e))?;
        let hex = hex_of(ids).map_err(|e| thrown(&e))?;

        Ok(Uint8Array::from(hex.as_slice()).into())
    }

    /// The trees and blobs the client has, packed, in the order of the ids.
    pub fn known(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::SelectClosed)?;
        let hex = select::known_of(&w.select).map_err(refused)?;

        Ok(Uint8Array::from(hex.as_slice()).into())
    }

    /// The plan of the pack of what was selected, a thin pack's where `thin`. It takes the
    /// selection once it is done, which is closed from then on; one not done is refused and
    /// kept, as in the addon. A plan has no constructor: this is the one way to make one.
    pub fn plan(&self, thin: &JsValue) -> Result<PlanWalk, JsValue> {
        let _call = Call::enter()?;

        let thin = boolean(thin)?;
        let mut from = self.entered()?;
        let w = open(&mut from, Fault::SelectClosed)?;

        w.select.selected().map_err(|e| thrown(&e))?;

        let Kept::Open(w) = std::mem::replace(&mut *from, Kept::Closed) else {
            return Err(thrown(&Fault::SelectClosed));
        };
        let plan = w.select.plan(thin).map_err(|e| {
            *from = Kept::ThrownAway;
            thrown(&e)
        })?;

        Ok(PlanWalk {
            state: RefCell::new(Kept::Open(Planning {
                plan,
                handed: Handed::Nothing,
            })),
        })
    }

    /// How many ids `selected` and `known` would copy out, as two numbers, without copying them.
    pub fn counts(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::SelectClosed)?;
        let selected = w.select.selected().map_err(|e| thrown(&e))?.len();
        let known = w.select.known().map_err(|e| thrown(&e))?.count();
        let number = |n: usize| js_size(n, "a count").map_err(|e| thrown(&e));

        Ok(Float64Array::from([number(selected)?, number(known)?].as_slice()).into())
    }

    /// The work the selection has done.
    pub fn work(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::SelectClosed)?;

        js_number(w.select.work(), "work").map_err(|e| thrown(&e))
    }

    /// Frees the selection now. Every later call, `close` too, throws `wasm.closed`.
    pub fn close(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        match std::mem::replace(&mut *state, Kept::Closed) {
            Kept::Open(_) | Kept::ThrownAway => Ok(()),
            Kept::Closed => Err(thrown(&Fault::SelectClosed)),
        }
    }
}

impl SelectWalk {
    fn entered(&self) -> Result<RefMut<'_, Kept<Selecting>>, JsValue> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(&Fault::SelectBusy))
    }
}

#[wasm_bindgen]
impl PlanWalk {
    /// What the plan needs next, by name; its ids or entries, if any, are kept.
    pub fn step(&self, max_ids: &JsValue) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let max_ids = number(max_ids).and_then(|n| size(n, "maxIds").map_err(|e| thrown(&e)))?;
        let mut state = self.entered()?;
        let w = open(&mut state, Fault::PlanClosed)?;

        w.handed = Handed::Nothing;

        let (name, handed) = select::plan_step(&mut w.plan, max_ids).map_err(refused)?;

        w.handed = handed;

        Ok(JsValue::from_str(name))
    }

    /// The ids the last step said `bases` for, packed.
    pub fn ids(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::PlanClosed)?;
        let ids: &[u8] = match &w.handed {
            Handed::Ids(ids) => ids,
            Handed::Nothing | Handed::Entries(_) => &[],
        };

        Ok(Uint8Array::from(ids).into())
    }

    /// The entries the last step said `send` for, packed.
    pub fn entries(&self) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::PlanClosed)?;
        let entries: &[u8] = match &w.handed {
            Handed::Entries(entries) => entries,
            Handed::Nothing | Handed::Ids(_) => &[],
        };

        Ok(Uint8Array::from(entries).into())
    }

    /// Answers a batch of the ids handed out with their bases, packed, from one copy.
    pub fn answer(&self, bases: &JsValue, len: f64) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let bases = bytes(bases, len)?;
        let w = open(&mut state, Fault::PlanClosed)?;

        select::bases_all(&mut w.plan, &bases).map_err(refused)
    }

    /// How many objects the pack holds.
    pub fn objects(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::PlanClosed)?;
        let n = w.plan.objects().map_err(|e| thrown(&e))?;

        js_size(n, "objects").map_err(|e| thrown(&e))
    }

    /// How many of them go as deltas.
    pub fn deltas(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::PlanClosed)?;
        let n = w.plan.deltas().map_err(|e| thrown(&e))?;

        js_size(n, "deltas").map_err(|e| thrown(&e))
    }

    /// The work done, the selection's included.
    pub fn work(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;
        let w = open(&mut state, Fault::PlanClosed)?;

        js_number(w.plan.work(), "work").map_err(|e| thrown(&e))
    }

    /// Frees the plan now. Every later call, `close` too, throws `wasm.closed`.
    pub fn close(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        match std::mem::replace(&mut *state, Kept::Closed) {
            Kept::Open(_) | Kept::ThrownAway => Ok(()),
            Kept::Closed => Err(thrown(&Fault::PlanClosed)),
        }
    }
}

impl PlanWalk {
    fn entered(&self) -> Result<RefMut<'_, Kept<Planning>>, JsValue> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(&Fault::PlanBusy))
    }
}

/// The walk in `state`, or `closed`'s error, or the error of a selection thrown away.
fn open<W>(state: &mut Kept<W>, closed: Fault) -> Result<&mut W, JsValue> {
    match state {
        Kept::Open(w) => Ok(w),
        Kept::Closed => Err(thrown(&closed)),
        Kept::ThrownAway => Err(thrown(&Fault::SelectPoisoned)),
    }
}
