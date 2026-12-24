use super::StdResult;
use super::bytes::{into_js_uint8_array, with_borrowed_bytes};
use super::errors::{Fault, catching_panics, thrown};
use super::handle::{
    ByteCountOverflow, CallError, CallOutcome, HandleCell, HandleState, ManagedHandle, Refusal,
};
use super::values::{index, js_number, js_size, key, kind_of, size, whole};
use super::walk::{ID_HEX_LEN, hex_of};
use grove_format::pack::{Batch, Counts, DeltaBase, IngestError, Ingested, Limits, Next, Stream};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{
    Env, Error, JsArrayBuffer, JsNumber, JsObject, JsString, JsTypedArray, Ref, Result,
    TypedArrayType,
};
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
pub struct PackStream {
    handle: HandleCell<Stream>,
    charged: Cell<u64>,
}

impl ManagedHandle for Stream {
    const CLASS: &'static str = "PackStream";
    const BYTES_NAME: &'static str = "what the stream holds";
    const POISONED: Fault =
        Fault::Poisoned("this PackStream panicked or lost a batch before, and was thrown away");

    fn held_bytes(&self) -> StdResult<usize, ByteCountOverflow> {
        Stream::bytes(self).ok_or(ByteCountOverflow)
    }
}

#[napi]
impl PackStream {
    #[napi(constructor)]
    pub fn new(env: Env, limits: PackLimits) -> Result<Self> {
        catching_panics(env, || {
            let limits = core_limits(&limits).map_err(|e| thrown(env, &e))?;

            Ok(Self {
                charged: Cell::new(0),
                handle: HandleCell::new(env, Stream::new(limits))?,
            })
        })
    }

    #[napi]
    pub fn feed(&self, env: Env, bytes: JsTypedArray, budget: f64) -> Result<JsObject> {
        catching_panics(env, || {
            let budget = budget_of(env, budget)?;
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(bytes, |bytes| {
                self.run(&mut state, |stream| {
                    core_feed(stream, bytes, budget)
                        .map_err(Refusal::Pack)
                        .map_err(CallError::<Infallible>::Refused)
                })
            })?;
            let batch = self.handle.finish_call(env, &mut state, outcome)?;

            js_batch(env, batch).map_err(|e| self.handle.poison_on_lost_output(env, &mut state, e))
        })
    }

    #[napi]
    pub fn finish(&self, env: Env, budget: f64) -> Result<JsObject> {
        catching_panics(env, || {
            let budget = budget_of(env, budget)?;
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = self.run(&mut state, |stream| {
                core_finish(stream, budget)
                    .map_err(Refusal::Pack)
                    .map_err(CallError::<Infallible>::Refused)
            });
            let batch = self.handle.finish_call(env, &mut state, outcome)?;

            js_batch(env, batch).map_err(|e| self.handle.poison_on_lost_output(env, &mut state, e))
        })
    }

    #[napi]
    pub fn read(&self, env: Env, bytes: JsTypedArray) -> Result<()> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(bytes, |bytes| {
                self.run(&mut state, |stream| {
                    stream
                        .read(bytes)
                        .map_err(Refusal::Pack)
                        .map_err(CallError::<Infallible>::Refused)
                })
            })?;

            self.handle.finish_call(env, &mut state, outcome)
        })
    }

    #[napi]
    pub fn give_base(&self, env: Env, kind: String, data: JsTypedArray) -> Result<()> {
        catching_panics(env, || {
            let kind = kind_of(&kind).map_err(|e| thrown(env, &e))?;
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let outcome = with_borrowed_bytes(data, |data| {
                self.run(&mut state, |stream| {
                    stream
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
            self.call(env, |stream| {
                stream
                    .no_base()
                    .map_err(Refusal::Pack)
                    .map_err(CallError::Refused)
            })
        })
    }

    #[napi]
    pub fn next_bases(&self, env: Env, most: f64) -> Result<JsTypedArray> {
        catching_panics(env, || {
            let most = size(most, "most").map_err(|e| thrown(env, &e))?;
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let bases = self
                .handle
                .call(env, &mut state, |stream| Ok(stream.next_bases(most)))?;
            let packed = hex_of(&bases).map_err(|e| thrown(env, &e))?;

            into_js_uint8_array(env, packed)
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
    pub fn counts(&self, env: Env) -> Result<JsObject> {
        catching_panics(env, || {
            let mut state = self.handle.borrow_mut_or_busy(env)?;
            let counts = self
                .handle
                .call(env, &mut state, |stream| Ok(stream.counts()))?;

            js_counts(env, counts)
        })
    }

    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        catching_panics(env, || self.handle.close(env))
    }

    fn call<T>(
        &self,
        env: Env,
        call: impl FnOnce(&mut Stream) -> StdResult<T, CallError<Error>>,
    ) -> Result<T> {
        let mut state = self.handle.borrow_mut_or_busy(env)?;
        let outcome = self.run(&mut state, call);

        self.handle.finish_call(env, &mut state, outcome)
    }

    fn run<T, E>(
        &self,
        state: &mut HandleState<Stream>,
        call: impl FnOnce(&mut Stream) -> StdResult<T, CallError<E>>,
    ) -> CallOutcome<T, E> {
        let mut charged = self.charged.get();
        let outcome = run_and_record_charge(state, &mut charged, call);

        self.charged.set(charged);

        outcome
    }
}

impl ObjectFinalize for PackStream {
    fn finalize(self, env: Env) -> Result<()> {
        self.handle.finalize(env)
    }
}

fn budget_of(env: Env, budget: f64) -> Result<usize> {
    whole(budget, "budget")
        .and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name: "budget" }))
        .map_err(|e| thrown(env, &e))
}

fn js_counts(env: Env, counts: Counts) -> Result<JsObject> {
    let mut out = env.create_object()?;
    let numbers = [
        (
            "peakBaseBytes",
            js_size(counts.peak_base_bytes, "peakBaseBytes"),
        ),
        ("rereads", js_number(counts.rereads, "rereads")),
        ("rereadBytes", js_number(counts.reread_bytes, "rereadBytes")),
    ];

    for (name, n) in numbers {
        let n = n.map_err(|e| thrown(env, &e))?;

        out.set_property(key(env, name)?, env.create_double(n)?)?;
    }

    Ok(out)
}

#[cfg(feature = "counting")]
fn core_feed(stream: &mut Stream, bytes: &[u8], budget: usize) -> StdResult<Batch, IngestError> {
    grove_format_alloc_tests::uncounted(|| stream.feed(bytes, budget))
}

#[cfg(not(feature = "counting"))]
fn core_feed(stream: &mut Stream, bytes: &[u8], budget: usize) -> StdResult<Batch, IngestError> {
    stream.feed(bytes, budget)
}

#[cfg(feature = "counting")]
fn core_finish(stream: &mut Stream, budget: usize) -> StdResult<Batch, IngestError> {
    grove_format_alloc_tests::uncounted(|| stream.finish(budget))
}

#[cfg(not(feature = "counting"))]
fn core_finish(stream: &mut Stream, budget: usize) -> StdResult<Batch, IngestError> {
    stream.finish(budget)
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
    state: &mut HandleState<Stream>,
    charged: &mut u64,
    call: impl FnOnce(&mut Stream) -> StdResult<T, CallError<E>>,
) -> CallOutcome<T, E> {
    super::handle::run_or_poison(state, |stream| {
        let result = call(stream);

        *charged = stream.counts().charged;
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
        Next::Read { at, len } => {
            let at = js_size(at, "at").map_err(|e| thrown(env, &e))?;
            let len = js_size(len, "len").map_err(|e| thrown(env, &e))?;

            next.set_property(key(env, "read")?, env.create_double(at)?)?;
            next.set_property(key(env, "len")?, env.create_double(len)?)?;
        }
        Next::NeedBase(id) => {
            next.set_property(key(env, "need")?, env.create_string_latin1(&id.hex())?)?;
        }
        Next::Done(count) => next.set_property(key(env, "done")?, env.create_uint32(count)?)?,
    }

    let mut bodies = Bodies::of(env, &batch.objects)?;
    let objects = js_objects(env, &keys, &mut bodies, &batch.objects);
    let released = bodies.release(env);
    let objects = objects?;

    released?;

    let used = js_size(batch.used, "used").map_err(|e| thrown(env, &e))?;
    let mut out = env.create_object()?;

    out.set_property(key(env, "objects")?, objects)?;
    out.set_property(key(env, "used")?, env.create_double(used)?)?;
    out.set_property(key(env, "next")?, next)?;

    Ok(out)
}

fn js_objects(
    env: Env,
    keys: &IngestedKeys,
    bodies: &mut Bodies,
    ingested: &[Ingested],
) -> Result<JsObject> {
    let mut objects = env.create_empty_array()?;

    for (at, o) in ingested.iter().enumerate() {
        objects.set_element(index(env, at)?, js_ingested(env, keys, bodies, o)?)?;
    }

    Ok(objects)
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

struct Bodies {
    shared: Option<(Ref<()>, usize)>,
}

impl Bodies {
    fn of(env: Env, objects: &[Ingested]) -> Result<Self> {
        let lost = || thrown(env, &Fault::BadNumber { name: "bodies" });
        let mut total = 0_usize;

        for data in objects.iter().filter_map(|o| o.content.data()) {
            total = total.checked_add(data.len()).ok_or_else(lost)?;
        }

        if total == 0 {
            return Ok(Self { shared: None });
        }

        let mut buffer = env.create_arraybuffer(total)?;
        let mut at = 0_usize;

        for data in objects.iter().filter_map(|o| o.content.data()) {
            let end = at.checked_add(data.len()).ok_or_else(lost)?;

            buffer
                .as_mut()
                .get_mut(at..end)
                .ok_or_else(lost)?
                .copy_from_slice(data);
            at = end;
        }

        Ok(Self {
            shared: Some((env.create_reference(buffer.into_raw())?, 0)),
        })
    }

    fn next(&mut self, env: Env, len: usize) -> Result<JsTypedArray> {
        match &mut self.shared {
            None => into_js_uint8_array(env, Vec::new()),
            Some((buffer, at)) => {
                let start = *at;

                *at = start
                    .checked_add(len)
                    .ok_or_else(|| thrown(env, &Fault::BadNumber { name: "bodies" }))?;

                env.get_reference_value::<JsArrayBuffer>(buffer)?
                    .into_typedarray(TypedArrayType::Uint8, len, start)
            }
        }
    }

    fn release(self, env: Env) -> Result<()> {
        match self.shared {
            None => Ok(()),
            Some((mut buffer, _)) => buffer.unref(env).map(|_| ()),
        }
    }
}

fn js_ingested(
    env: Env,
    keys: &IngestedKeys,
    bodies: &mut Bodies,
    o: &Ingested,
) -> Result<JsObject> {
    let meta = object_metadata(o).map_err(|e| thrown(env, &e))?;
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

    if let Some(data) = o.content.data() {
        out.set_property(keys.data, bodies.next(env, data.len())?)?;
    }

    Ok(out)
}
