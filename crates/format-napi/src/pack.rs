use super::StdResult;
use super::bytes::{into_js_uint8_array, with_borrowed_bytes};
use super::errors::{Fault, catching_panics, thrown};
use super::handle::{
    ByteCountOverflow, CallError, CallOutcome, HandleCell, HandleState, ManagedHandle, Refusal,
};
use super::values::{index, js_number, js_size, key, kind_of, whole};
use super::walk::ID_HEX_LEN;
use grove_format::pack::{Batch, Content, DeltaBase, Ingest, IngestError, Ingested, Limits, Next};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, Error, JsNumber, JsObject, JsString, JsTypedArray, Result};
use napi_derive::napi;
use std::cell::Cell;
use std::convert::Infallible;

#[napi(object)]
pub struct PackLimits {
    pub max_pack_bytes: f64,
    pub max_object_bytes: f64,
    pub max_objects: f64,
    pub max_total_bytes: f64,
    pub max_base_bytes: f64,
}

#[napi(custom_finalize)]
pub struct PackIngest {
    handle: HandleCell<Ingest>,
    charged: Cell<u64>,
}

impl ManagedHandle for Ingest {
    const CLASS: &'static str = "PackIngest";
    const BYTES_NAME: &'static str = "the pack's length";
    const POISONED: Fault =
        Fault::Poisoned("this PackIngest panicked or lost a batch before, and was thrown away");

    fn held_bytes(&self) -> StdResult<usize, ByteCountOverflow> {
        Ingest::bytes(self).ok_or(ByteCountOverflow)
    }
}

#[napi]
impl PackIngest {
    #[napi(constructor)]
    pub fn new(env: Env, limits: PackLimits, pack: JsTypedArray) -> Result<Self> {
        catching_panics(env, || {
            let limits = core_limits(&limits).map_err(|e| thrown(env, &e))?;
            let ingest = with_borrowed_bytes(pack, |pack| Ingest::new(pack, limits))?;
            Ok(Self {
                charged: Cell::new(ingest.charged()),
                handle: HandleCell::new(env, ingest)?,
            })
        })
    }

    #[napi]
    pub fn step(&self, env: Env, pack: JsTypedArray, budget: f64) -> Result<JsObject> {
        catching_panics(env, || {
            let budget = whole(budget, "budget")
                .and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name: "budget" }))
                .map_err(|e| thrown(env, &e))?;
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(pack, |pack| {
                self.run(&mut state, |ingest| {
                    core_step(ingest, pack, budget)
                        .map_err(Refusal::Pack)
                        .map_err(CallError::<Infallible>::Refused)
                })
            })?;
            let batch = self.handle.finish_call(env, &mut state, outcome)?;

            js_batch(env, batch).map_err(|e| self.handle.poison_on_lost_output(env, &mut state, e))
        })
    }

    #[napi]
    pub fn give_base(&self, env: Env, kind: String, data: JsTypedArray) -> Result<()> {
        catching_panics(env, || {
            let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(data, |data| {
                self.run(&mut state, |ingest| {
                    ingest
                        .give_base(kind, data)
                        .map_err(Refusal::Pack)
                        .map_err(CallError::<Infallible>::Refused)
                })
            })?;

            self.handle.finish_call(env, &mut state, outcome)
        })
    }

    #[napi]
    pub fn no_base(&self, env: Env) -> Result<()> {
        catching_panics(env, || {
            self.call(env, |ingest| {
                ingest
                    .no_base()
                    .map_err(Refusal::Pack)
                    .map_err(CallError::Refused)
            })
        })
    }

    #[napi]
    pub fn charged(&self, env: Env) -> Result<JsNumber> {
        catching_panics(env, || {
            let _entered = self.handle.borrow_or_busy(env)?;
            let charged = js_number(self.charged.get(), "charged").map_err(|e| thrown(env, &e))?;

            env.create_double(charged)
        })
    }

    #[napi]
    pub fn peak_base_bytes(&self, env: Env) -> Result<JsNumber> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let peak = self
                .handle
                .call(env, &mut state, |ingest| Ok(ingest.peak_base_bytes()))?;

            env.create_double(js_size(peak, "peakBaseBytes").map_err(|e| thrown(env, &e))?)
        })
    }

    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        catching_panics(env, || self.handle.close(env))
    }

    fn call<T>(
        &self,
        env: Env,
        call: impl FnOnce(&mut Ingest) -> StdResult<T, CallError<Error>>,
    ) -> Result<T> {
        let mut state = self.handle.borrow_mut_or_busy(env)?;
        let outcome = self.run(&mut state, call);

        self.handle.finish_call(env, &mut state, outcome)
    }

    fn run<T, E>(
        &self,
        state: &mut HandleState<Ingest>,
        call: impl FnOnce(&mut Ingest) -> StdResult<T, CallError<E>>,
    ) -> CallOutcome<T, E> {
        let mut charged = self.charged.get();
        let outcome = run_and_record_charge(state, &mut charged, call);

        self.charged.set(charged);

        outcome
    }
}

impl ObjectFinalize for PackIngest {
    fn finalize(self, env: Env) -> Result<()> {
        self.handle.finalize(env)
    }
}

#[cfg(feature = "counting")]
fn core_step(ingest: &mut Ingest, pack: &[u8], budget: usize) -> StdResult<Batch, IngestError> {
    grove_format_alloc_tests::uncounted(|| ingest.step(pack, budget))
}

#[cfg(not(feature = "counting"))]
fn core_step(ingest: &mut Ingest, pack: &[u8], budget: usize) -> StdResult<Batch, IngestError> {
    ingest.step(pack, budget)
}

#[cfg(feature = "counting")]
#[napi]
pub fn recount(env: Env) -> Result<JsObject> {
    use grove_format_alloc_tests::{Count, recount, uncounted};

    catching_panics(env, || {
        let count = recount().unwrap_or(Count {
            allocated: 0,
            freed: 0,
            peak: 0,
        });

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

pub(super) fn run_and_record_charge<T, E>(
    state: &mut HandleState<Ingest>,
    charged: &mut u64,
    call: impl FnOnce(&mut Ingest) -> StdResult<T, CallError<E>>,
) -> CallOutcome<T, E> {
    super::handle::run_or_poison(state, |ingest| {
        let result = call(ingest);

        *charged = ingest.charged();
        result
    })
}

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

struct IngestedKeys {
    id: JsString,
    kind: JsString,
    size: JsString,
    at: JsString,
    len: JsString,
    base_at: JsString,
    base_id: JsString,
    data: JsString,
}

impl IngestedKeys {
    fn new(env: Env) -> Result<Self> {
        Ok(Self {
            id: key(env, "id")?,
            kind: key(env, "kind")?,
            size: key(env, "size")?,
            at: key(env, "at")?,
            len: key(env, "len")?,
            base_at: key(env, "baseAt")?,
            base_id: key(env, "baseId")?,
            data: key(env, "data")?,
        })
    }
}

#[derive(Debug, PartialEq)]
pub(crate) enum MetadataBase {
    At(f64),
    Id([u8; ID_HEX_LEN]),
}

#[derive(Debug, PartialEq)]
pub(crate) struct ObjectMetadata {
    pub(crate) id: [u8; ID_HEX_LEN],
    pub(crate) kind: &'static str,
    pub(crate) size: f64,
    pub(crate) at: f64,
    pub(crate) len: f64,
    pub(crate) base: Option<MetadataBase>,
}

pub(crate) fn object_metadata(o: &Ingested) -> StdResult<ObjectMetadata, Fault> {
    let len = o
        .entry
        .end
        .checked_sub(o.entry.start)
        .ok_or(Fault::BadNumber { name: "len" })?;
    let base = match o.base {
        Some(DeltaBase::At(at)) => Some(MetadataBase::At(js_size(at, "baseAt")?)),
        Some(DeltaBase::Id(id)) => Some(MetadataBase::Id(id.hex())),
        None => None,
    };

    Ok(ObjectMetadata {
        id: o.id.hex(),
        kind: o.content.kind().name(),
        size: js_size(o.size, "size")?,
        at: js_size(o.entry.start, "at")?,
        len: js_size(len, "len")?,
        base,
    })
}

fn js_ingested(env: Env, keys: &IngestedKeys, o: Ingested) -> Result<JsObject> {
    let meta = object_metadata(&o).map_err(|e| thrown(env, &e))?;
    let mut out = env.create_object()?;

    out.set_property(keys.id, env.create_string_latin1(&meta.id)?)?;
    out.set_property(keys.kind, key(env, meta.kind)?)?;
    out.set_property(keys.size, env.create_double(meta.size)?)?;
    out.set_property(keys.at, env.create_double(meta.at)?)?;
    out.set_property(keys.len, env.create_double(meta.len)?)?;

    match meta.base {
        Some(MetadataBase::At(at)) => out.set_property(keys.base_at, env.create_double(at)?)?,
        Some(MetadataBase::Id(id)) => {
            out.set_property(keys.base_id, env.create_string_latin1(&id)?)?;
        }
        None => {}
    }

    match o.content {
        Content::Blob => {}
        Content::Commit(data) | Content::Tree(data) | Content::Tag(data) => {
            out.set_property(keys.data, into_js_uint8_array(env, data)?)?;
        }
    }

    Ok(out)
}
