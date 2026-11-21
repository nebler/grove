//! A push's pack, read for a store a batch at a time by a reader JavaScript keeps between
//! calls: [`PackIngest`], and the second catch, `guarded`, which throws a reader away.

use super::StdResult;
use super::bytes::{into_js_uint8_array, with_borrowed_bytes};
use super::errors::{Fault, thrown, unwound};
use super::kept::{Called, Failed, Held, Kept, Refusal, State};
use super::values::{index, js_number, js_size, key, kind_of, whole};
use super::walk::ID_HEX_LEN;
use grove_format::pack::{Arrival, Batch, Content, Ingest, IngestError, Ingested, Limits, Next};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, Error, JsNumber, JsObject, JsString, JsTypedArray, Result};
use napi_derive::napi;
use std::cell::Cell;
use std::convert::Infallible;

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

/// A push's pack, read for a store a batch at a time: the core's [`Ingest`], kept between
/// calls.
#[napi(custom_finalize)]
pub struct PackIngest {
    kept: Kept<Ingest>,
    /// What the reader had charged when a call into it last returned: kept here, not only in the
    /// reader, so that a reader thrown away still says what its read cost up to the call that
    /// threw it away. Set while the reader is borrowed.
    charged: Cell<u64>,
}

impl Held for Ingest {
    const CLASS: &'static str = "PackIngest";
    const BYTES_NAME: &'static str = "the pack's length";
    const POISONED: Fault =
        Fault::Poisoned("this PackIngest panicked or lost a batch before, and was thrown away");

    fn bytes(&self) -> Option<usize> {
        Ingest::bytes(self)
    }
}

#[napi]
impl PackIngest {
    /// Checks `pack` against `limits` and finds its entries. The buffer JavaScript handed in is
    /// read during the call and not kept: every step is handed the same bytes. A pack the core
    /// refuses is not thrown here: the first step throws its error, and `charged` says what the
    /// first pass had cost by then. Only a limit the addon cannot take, or a panic, throws from
    /// the constructor.
    ///
    /// The limits come first: napi's glue converts the arguments in order, and reading the
    /// limits object may run the caller's getters, which could transfer the pack's buffer. Taken
    /// after them, the pack's address is read when no JavaScript can run before the first pass
    /// ends: a buffer transferred by then reads as empty.
    #[napi(constructor)]
    pub fn new(env: Env, limits: PackLimits, pack: JsTypedArray) -> Result<Self> {
        unwound(env, || {
            let limits = core_limits(&limits).map_err(|e| thrown(env, &e))?;
            let ingest = with_borrowed_bytes(pack, |pack| Ingest::new(pack, limits))?;
            Ok(Self {
                charged: Cell::new(ingest.charged()),
                kept: Kept::new(env, ingest)?,
            })
        })
    }

    /// The next batch of `pack`, the bytes the constructor was handed: its objects cost at most
    /// `budget` bytes, unless it is one object. The batch is made JavaScript values once the pack
    /// is no longer borrowed; a batch that cannot be made throws the reader away.
    #[napi]
    pub fn step(&self, env: Env, pack: JsTypedArray, budget: f64) -> Result<JsObject> {
        unwound(env, || {
            let budget = whole(budget, "budget")
                .and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name: "budget" }))
                .map_err(|e| thrown(env, &e))?;
            // Held to the end: JavaScript that runs as the batch is made, and calls this reader,
            // finds it taken.
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let called = with_borrowed_bytes(pack, |pack| {
                self.run(&mut state, |ingest| {
                    core_step(ingest, pack, budget)
                        .map_err(Refusal::Pack)
                        .map_err(Failed::<Infallible>::Refused)
                })
            })?;
            let batch = self.kept.finish_call(env, &mut state, called)?;

            js_batch(env, batch).map_err(|e| self.kept.poison_on_lost_output(env, &mut state, e))
        })
    }

    /// Answers a need: the base is the object of type `kind` with content `data`, which the core
    /// copies.
    #[napi]
    pub fn give_base(&self, env: Env, kind: String, data: JsTypedArray) -> Result<()> {
        unwound(env, || {
            let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;
            // Taken before the bytes are, so that a busy reader's error is made with no borrow
            // of them, and held to the end, as in `call`.
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            // The core copies what it keeps; its error is made a JavaScript `Error` after.
            let called = with_borrowed_bytes(data, |data| {
                self.run(&mut state, |ingest| {
                    ingest
                        .give_base(kind, data)
                        .map_err(Refusal::Pack)
                        .map_err(Failed::<Infallible>::Refused)
                })
            })?;

            self.kept.finish_call(env, &mut state, called)
        })
    }

    /// Answers a need: there is no such object.
    #[napi]
    pub fn no_base(&self, env: Env) -> Result<()> {
        unwound(env, || {
            self.call(env, |ingest| {
                ingest
                    .no_base()
                    .map_err(Refusal::Pack)
                    .map_err(Failed::Refused)
            })
        })
    }

    /// The bytes the read has cost so far, as the core's `Limits::max_total_bytes` counts them,
    /// when a call into the reader last returned. A reader thrown away or closed says it too: a
    /// call that panicked is the one whose charges it cannot say. Called while another call on
    /// this reader runs, it throws `Fault::Busy`'s code, as every method does.
    #[napi]
    pub fn charged(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let _entered = self.kept.borrow_or_busy(env)?;
            let charged = js_number(self.charged.get(), "charged").map_err(|e| thrown(env, &e))?;

            env.create_double(charged)
        })
    }

    /// The most bytes of delta bases the read has held at once, as the core's
    /// `Limits::max_base_bytes` counts them.
    #[napi]
    pub fn peak_base_bytes(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let mut state = self.kept.borrow_mut_or_busy(env)?;
            let peak = self
                .kept
                .call(env, &mut state, |ingest| Ok(ingest.peak_base_bytes()))?;

            env.create_double(js_size(peak, "peakBaseBytes").map_err(|e| thrown(env, &e))?)
        })
    }

    /// Frees the reader now, rather than when JavaScript collects this
    /// object. Every later call but `charged`, `close` too, throws `Fault::Closed`'s code. A
    /// reader thrown away after a panic is closed without complaint: there is nothing left to
    /// free, and a caller closing it in a `finally` must not hide the panic's error.
    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        unwound(env, || self.kept.close(env))
    }

    fn call<T>(
        &self,
        env: Env,
        call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<Error>>,
    ) -> Result<T> {
        // Held to the end: JavaScript that runs below (as the batch or an error is made) and
        // calls this reader finds it taken.
        let mut state = self.kept.borrow_mut_or_busy(env)?;
        let called = self.run(&mut state, call);

        self.kept.finish_call(env, &mut state, called)
    }

    /// Runs `call` on the reader in `state`, this object's, which the caller has borrowed, in
    /// [`guarded`], and keeps what the reader has charged. Makes no JavaScript value of its own,
    /// so it can run while bytes JavaScript handed in are borrowed (`give_base`).
    fn run<T, E>(
        &self,
        state: &mut State<Ingest>,
        call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<E>>,
    ) -> Called<T, E> {
        let mut charged = self.charged.get();
        let called = guarded(state, &mut charged, call);

        self.charged.set(charged);

        called
    }
}

impl ObjectFinalize for PackIngest {
    fn finalize(self, env: Env) -> Result<()> {
        self.kept.finalize(env)
    }
}

/// The core's step. The counting build leaves what it allocates out of the count: that is the
/// core's own account (AGENTS.md), and the count is of what the addon and napi's glue add.
#[cfg(feature = "counting")]
fn core_step(ingest: &mut Ingest, pack: &[u8], budget: usize) -> StdResult<Batch, IngestError> {
    grove_format_alloc_tests::uncounted(|| ingest.step(pack, budget))
}

/// The core's step.
#[cfg(not(feature = "counting"))]
fn core_step(ingest: &mut Ingest, pack: &[u8], budget: usize) -> StdResult<Batch, IngestError> {
    ingest.step(pack, budget)
}

/// In the counting build only: what Rust allocated and freed on this thread since the last call,
/// and the most it held at once, in bytes (`{ allocated, freed, peak }`), leaving out the core's
/// steps; then it counts again from nothing. The first call, with nothing counted yet, gives
/// zeros. The count is read before anything of this call's own is made, and started again after.
#[cfg(feature = "counting")]
#[napi]
pub fn recount(env: Env) -> Result<JsObject> {
    use grove_format_alloc_tests::{Count, recount, uncounted};

    unwound(env, || {
        let count = recount().unwrap_or(Count {
            allocated: 0,
            freed: 0,
            peak: 0,
        });

        // Made uncounted: the next count is of what JavaScript calls next.
        uncounted(|| {
            let mut out = env.create_object()?;

            for (name, n) in [
                ("allocated", count.allocated),
                ("freed", count.freed),
                ("peak", count.peak),
            ] {
                let n = js_size(n, name).map_err(|e| thrown(env, &e))?;

                out.set_property(key(env, name)?, env.create_double(n)?)?;
            }

            Ok(out)
        })
    })
}

/// Keeps the last completed call's charge even when its answer cannot cross to JavaScript.
pub(super) fn guarded<T, E>(
    state: &mut State<Ingest>,
    charged: &mut u64,
    call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<E>>,
) -> Called<T, E> {
    super::kept::guarded(state, |ingest| {
        let result = call(ingest);

        *charged = ingest.charged();
        result
    })
}

/// The core's limits from JavaScript's: each a whole number from 0 to 2^53 - 1, which must also
/// fit its field (a `u32` for the count, a `usize` for the byte limits).
fn core_limits(limits: &PackLimits) -> StdResult<Limits, Fault> {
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

/// A batch as JavaScript sees it, `{ objects, next }`, made here rather than by napi's glue, so
/// that a failure to make it is the step's to handle. It is built property by property: napi's
/// `#[napi(object)]` would allocate a C string in Rust for every field of every object. Each id
/// and type name is written from the stack ([`Told`]), and every byte vector is moved into an
/// `ArrayBuffer`, not copied.
fn js_batch(env: Env, batch: Batch) -> Result<JsObject> {
    let keys = IngestedKeys::new(env)?;
    let mut next = env.create_object()?;

    match batch.next {
        Next::More => next.set_property(key(env, "more")?, env.get_boolean(true)?)?,
        Next::NeedBase(id) => {
            next.set_property(key(env, "need")?, env.create_string_latin1(&id.hex())?)?;
        }
        Next::Done(count) => next.set_property(key(env, "done")?, env.create_uint32(count)?)?,
    }

    let mut objects = env.create_empty_array()?;

    for (at, o) in batch.objects.into_iter().enumerate() {
        objects.set_element(index(env, at)?, js_ingested(env, &keys, o)?)?;
    }

    let mut out = env.create_object()?;

    out.set_property(key(env, "objects")?, objects)?;
    out.set_property(key(env, "next")?, next)?;

    Ok(out)
}

/// The keys of an object's properties, made once a batch.
struct IngestedKeys {
    id: JsString,
    kind: JsString,
    size: JsString,
    body: JsString,
    whole: JsString,
    delta: JsString,
    data: JsString,
    base: JsString,
}

impl IngestedKeys {
    fn new(env: Env) -> Result<Self> {
        Ok(Self {
            id: key(env, "id")?,
            kind: key(env, "kind")?,
            size: key(env, "size")?,
            body: key(env, "body")?,
            whole: key(env, "whole")?,
            delta: key(env, "delta")?,
            data: key(env, "data")?,
            base: key(env, "base")?,
        })
    }
}

/// What JavaScript is told of an object beside its bytes, with nothing on the heap: its id and
/// its delta's base in hex on the stack, its type's static name, and its sizes as JavaScript
/// numbers.
#[derive(Debug, PartialEq)]
pub(crate) struct ObjectMetadata {
    pub(crate) id: [u8; ID_HEX_LEN],
    pub(crate) kind: &'static str,
    pub(crate) size: f64,
    pub(crate) whole: bool,
    /// The delta it arrived as, if one is kept: its base's id and the delta's size.
    pub(crate) delta: Option<([u8; ID_HEX_LEN], f64)>,
}

pub(crate) fn object_metadata(o: &Ingested) -> StdResult<ObjectMetadata, Fault> {
    let delta = match o.arrival.kept() {
        Some(d) => Some((d.base.hex(), js_size(d.size, "size")?)),
        None => None,
    };

    Ok(ObjectMetadata {
        id: o.id.hex(),
        kind: o.content.kind().name(),
        size: js_size(o.size, "size")?,
        whole: matches!(o.arrival, Arrival::Whole),
        delta,
    })
}

/// One object as a store keeps it, `{ id, kind, size, body, whole, delta?, data? }`: [`Ingested`],
/// translated, its bytes moved.
fn js_ingested(env: Env, keys: &IngestedKeys, o: Ingested) -> Result<JsObject> {
    let meta = object_metadata(&o).map_err(|e| thrown(env, &e))?;
    let mut out = env.create_object()?;

    out.set_property(keys.id, env.create_string_latin1(&meta.id)?)?;
    out.set_property(keys.kind, key(env, meta.kind)?)?;
    out.set_property(keys.size, env.create_double(meta.size)?)?;
    out.set_property(keys.body, into_js_uint8_array(env, o.z)?)?;
    out.set_property(keys.whole, env.get_boolean(meta.whole)?)?;

    if let (Arrival::Delta(d), Some((base, size))) = (o.arrival, meta.delta) {
        let mut delta = env.create_object()?;

        delta.set_property(keys.base, env.create_string_latin1(&base)?)?;
        delta.set_property(keys.size, env.create_double(size)?)?;
        delta.set_property(keys.body, into_js_uint8_array(env, d.z)?)?;
        out.set_property(keys.delta, delta)?;
    }

    match o.content {
        Content::Blob => {}
        Content::Commit(data) | Content::Tree(data) | Content::Tag(data) => {
            out.set_property(keys.data, into_js_uint8_array(env, data)?)?;
        }
    }

    Ok(out)
}
