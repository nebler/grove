//! A push's pack, read for a store a batch at a time by a reader JavaScript keeps between
//! calls: [`PackIngest`].

use super::bytes::{copy_from, length, uint8_array};
use super::errors::{INVALID_ARG, NUMBER_EXPECTED, bad_argument, thrown};
use super::values::{hex, index, kind_named, number, set};
use super::{Call, callers};
use crate::{Fault, js_number, js_size, size, whole};
use grove_format::pack::{Arrival, Batch, Content, Ingest, IngestError, Ingested, Next};
use js_sys::{Array, Object, Reflect, Uint8Array};
use std::cell::{Cell, RefCell, RefMut};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

/// A push's pack, read for a store a batch at a time: the core's [`Ingest`], kept between
/// calls. wasm-bindgen keeps it in the module's memory, behind an `Rc` and a `WasmRefCell` of
/// its own, and gives JavaScript an object holding its address; the generated class's `free`
/// drops it, and so does a `FinalizationRegistry` when V8 collects that object.
#[wasm_bindgen]
pub struct PackIngest {
    /// Borrowed by each method for its whole length (mutably by all but `charged`), so that a
    /// call JavaScript makes on this reader while one runs finds it taken and throws
    /// [`Fault::Busy`].
    state: RefCell<State>,
    /// What the reader had charged when a call into it last returned, kept so that a reader
    /// thrown away for a lost batch, or closed, still says what its read cost.
    charged: Cell<u64>,
}

/// Whether a [`PackIngest`] has a reader to call.
#[expect(
    clippy::large_enum_variant,
    reason = "one per read, which wasm-bindgen boxes whole; boxing the reader too would add an allocation that traps when it fails"
)]
enum State {
    Open(Ingest),
    /// A batch could not be made JavaScript values: the reader is thrown away.
    Poisoned,
    /// [`PackIngest::close`] freed the reader.
    Closed,
}

/// How a call on a kept reader failed.
enum Failed {
    /// The core refused. The read ends with that error, which it returns again: the reader is
    /// kept.
    Core(IngestError),
    /// The core answered, but its answer could not be made JavaScript values, for this error:
    /// what the reader handed on is lost, so the reader is thrown away.
    Handing(JsValue),
}

#[wasm_bindgen]
impl PackIngest {
    /// Checks `pack` against `limits` and finds its entries: the pack is copied once, into the
    /// reader's own copy. The loader has read the limits' fields before the pack, as the addon
    /// does, so that a getter that transfers the pack's buffer leaves an empty pack. A pack the
    /// core refuses is not thrown here, one over its limit by its length included, however long:
    /// the first step throws its error.
    #[wasm_bindgen(constructor)]
    pub fn new(limits: &JsValue, pack: &JsValue, len: f64) -> Result<PackIngest, JsValue> {
        let _call = Call::enter()?;

        let limits = core_limits(limits)?;
        let pack = uint8_array(pack)?;
        let len = length(len)?;
        let ingest = Ingest::new_filled(len, limits, |copy| copy_from(&pack, copy));

        Ok(Self {
            charged: Cell::new(ingest.charged()),
            state: RefCell::new(State::Open(ingest)),
        })
    }

    /// The next batch: its objects cost at most `budget` bytes, unless it is one object.
    pub fn step(&self, budget: &JsValue) -> Result<JsValue, JsValue> {
        let _call = Call::enter()?;

        let budget = number(budget).and_then(|n| size(n, "budget").map_err(|e| thrown(&e)))?;

        self.call(|ingest| {
            let batch = ingest.step(budget).map_err(Failed::Core)?;

            js_batch(batch).map_err(Failed::Handing)
        })
    }

    /// Answers a need: the base is the object of type `kind` with content `data`. The core checks
    /// what it can of the base by its length (that one was asked for, the total and the room)
    /// before it reserves the vector it keeps, which the base is then copied into, once: a base
    /// refused for its length is never copied, however long, as in the addon, which reads it in
    /// place. Returns what the reader has charged ([`PackIngest::charged`]), which the loader
    /// keeps, so that it can say it once the instance is gone; the interface returns nothing.
    #[wasm_bindgen(js_name = giveBase)]
    pub fn give_base(&self, kind: &JsValue, data: &JsValue, len: f64) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let kind = kind_named(kind)?;
        // Taken before the bytes are, as in the addon.
        let mut state = self.entered()?;
        let data = uint8_array(data)?;
        let len = length(len)?;

        self.run(&mut state, |ingest| {
            ingest
                .give_base_filled(kind, len, |copy| copy_from(&data, copy))
                .map_err(Failed::Core)
        })?;

        self.charged_now()
    }

    /// Answers a need: there is no such object. Returns what the reader has charged, as
    /// `give_base` does.
    #[wasm_bindgen(js_name = noBase)]
    pub fn no_base(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        self.call(|ingest| ingest.no_base().map_err(Failed::Core))?;

        self.charged_now()
    }

    /// The bytes the read has cost so far, as the core's `Limits::max_total_bytes` counts them,
    /// when a call into the reader last returned. A reader thrown away or closed says it too.
    pub fn charged(&self) -> Result<f64, JsValue> {
        let _call = Call::enter()?;

        let _entered = self.state.try_borrow().map_err(|_| thrown(&Fault::Busy))?;

        self.charged_now()
    }

    /// Frees the reader and its copy of the pack now. Every later call but `charged`, `close`
    /// too, throws [`Fault::Closed`]'s code. A reader thrown away is closed without complaint.
    pub fn close(&self) -> Result<(), JsValue> {
        let _call = Call::enter()?;

        let mut state = self.entered()?;

        match std::mem::replace(&mut *state, State::Closed) {
            State::Open(_) | State::Poisoned => Ok(()),
            State::Closed => Err(thrown(&Fault::Closed)),
        }
    }
}

impl PackIngest {
    /// What the reader had charged when a call into it last returned, as a JavaScript number.
    fn charged_now(&self) -> Result<f64, JsValue> {
        js_number(self.charged.get(), "charged").map_err(|e| thrown(&e))
    }

    /// The reader's state, borrowed mutably until what is returned is dropped; [`Fault::Busy`]
    /// thrown if a call on this reader is running.
    fn entered(&self) -> Result<RefMut<'_, State>, JsValue> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(&Fault::Busy))
    }

    /// Runs `call` on the kept reader with its state borrowed for the whole call, JavaScript
    /// values made included.
    fn call<T>(&self, call: impl FnOnce(&mut Ingest) -> Result<T, Failed>) -> Result<T, JsValue> {
        let mut state = self.entered()?;

        self.run(&mut state, call)
    }

    /// Runs `call` on the reader in `state`, this object's, which the caller has borrowed; keeps
    /// what the reader has charged; throws the reader away if its answer was lost; and makes an
    /// `Error` of a refusal.
    fn run<T>(
        &self,
        state: &mut State,
        call: impl FnOnce(&mut Ingest) -> Result<T, Failed>,
    ) -> Result<T, JsValue> {
        let ingest = match state {
            State::Open(ingest) => ingest,
            State::Poisoned => return Err(thrown(&Fault::Poisoned)),
            State::Closed => return Err(thrown(&Fault::Closed)),
        };
        let result = call(ingest);

        self.charged.set(ingest.charged());

        match result {
            Ok(value) => Ok(value),
            Err(Failed::Core(e)) => Err(thrown(&e)),
            Err(Failed::Handing(e)) => {
                *state = State::Poisoned;
                Err(e)
            }
        }
    }
}

/// The core's limits from JavaScript's: all five read first, each a number, then each a whole
/// number from 0 to 2^53 - 1 that fits its field (a `u32` for the count, a `usize`, 32 bits, for
/// the byte limits), as the addon converts its `PackLimits` and then checks them. `limits` is the
/// loader's object of the values it read, so reading it runs nothing of a caller's.
fn core_limits(limits: &JsValue) -> Result<grove_format::pack::Limits, JsValue> {
    if !limits.is_object() {
        return Err(bad_argument(INVALID_ARG, "the limits must be an object"));
    }

    let read = |name| {
        Reflect::get(limits, &JsValue::from_str(name))
            .map_err(callers)
            .and_then(|value| {
                value.as_f64().ok_or_else(|| {
                    // napi's glue calls a field that is not there missing, and one of another type
                    // not a number.
                    if value.is_undefined() {
                        bad_argument(INVALID_ARG, &format!("{name} is missing"))
                    } else {
                        bad_argument(NUMBER_EXPECTED, &format!("{name} must be a number"))
                    }
                })
            })
    };
    let pack = read("maxPackBytes")?;
    let object = read("maxObjectBytes")?;
    let objects = read("maxObjects")?;
    let total = read("maxTotalBytes")?;
    let base = read("maxBaseBytes")?;
    let checked = || {
        Ok(grove_format::pack::Limits {
            max_pack_bytes: size(pack, "maxPackBytes")?,
            max_object_bytes: size(object, "maxObjectBytes")?,
            max_objects: whole(objects, "maxObjects").and_then(|n| {
                u32::try_from(n).map_err(|_| Fault::BadNumber { name: "maxObjects" })
            })?,
            max_total_bytes: whole(total, "maxTotalBytes")?,
            max_base_bytes: size(base, "maxBaseBytes")?,
        })
    };

    checked().map_err(|e: Fault| thrown(&e))
}

/// A batch as JavaScript sees it, `{ objects, next }`, built property by property in the addon's
/// order. Each object is made and its vectors freed before the next.
fn js_batch(batch: Batch) -> Result<JsValue, JsValue> {
    let keys = Keys::new();
    let next = Object::new();

    match batch.next {
        Next::More => set(&next, &JsValue::from_str("more"), &JsValue::TRUE)?,
        Next::NeedBase(id) => set(&next, &JsValue::from_str("need"), &hex(id)?)?,
        Next::Done(count) => set(&next, &JsValue::from_str("done"), &JsValue::from(count))?,
    }

    let objects = Array::new();

    for (at, o) in batch.objects.into_iter().enumerate() {
        set(&objects, &index(at)?, &js_ingested(&keys, o)?)?;
    }

    let out = Object::new();

    set(&out, &JsValue::from_str("objects"), &objects)?;
    set(&out, &JsValue::from_str("next"), &next)?;

    Ok(out.into())
}

/// The keys of an object's properties, made once a batch.
struct Keys {
    id: JsValue,
    kind: JsValue,
    size: JsValue,
    body: JsValue,
    whole: JsValue,
    delta: JsValue,
    data: JsValue,
    base: JsValue,
}

impl Keys {
    fn new() -> Self {
        Self {
            id: JsValue::from_str("id"),
            kind: JsValue::from_str("kind"),
            size: JsValue::from_str("size"),
            body: JsValue::from_str("body"),
            whole: JsValue::from_str("whole"),
            delta: JsValue::from_str("delta"),
            data: JsValue::from_str("data"),
            base: JsValue::from_str("base"),
        }
    }
}

/// One object as a store keeps it, `{ id, kind, size, body, whole, delta?, data? }`: [`Ingested`],
/// translated, each byte vector copied into a new `Uint8Array` and then freed.
fn js_ingested(keys: &Keys, o: Ingested) -> Result<JsValue, JsValue> {
    let size = js_size(o.size, "size").map_err(|e| thrown(&e))?;
    let out = Object::new();

    set(&out, &keys.id, &hex(o.id)?)?;
    set(
        &out,
        &keys.kind,
        &JsValue::from_str(o.content.kind().name()),
    )?;
    set(&out, &keys.size, &JsValue::from_f64(size))?;
    set(&out, &keys.body, &Uint8Array::from(o.z.as_slice()))?;
    set(
        &out,
        &keys.whole,
        &JsValue::from_bool(matches!(o.arrival, Arrival::Whole)),
    )?;

    if let Arrival::Delta(d) = o.arrival {
        let delta = Object::new();
        let size = js_size(d.size, "size").map_err(|e| thrown(&e))?;

        set(&delta, &keys.base, &hex(d.base)?)?;
        set(&delta, &keys.size, &JsValue::from_f64(size))?;
        set(&delta, &keys.body, &Uint8Array::from(d.z.as_slice()))?;
        set(&out, &keys.delta, &delta)?;
    }

    match o.content {
        Content::Blob => {}
        Content::Commit(data) | Content::Tree(data) | Content::Tag(data) => {
            set(&out, &keys.data, &Uint8Array::from(data.as_slice()))?;
        }
    }

    Ok(out.into())
}
