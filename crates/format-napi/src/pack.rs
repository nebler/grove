//! A push's pack, read for a store a batch at a time by a reader JavaScript keeps between
//! calls: [`PackIngest`], and the second catch, [`guarded`], which throws a reader away.

use super::StdResult;
use super::bytes::{bytes, read};
use super::errors::{Fault, PANIC, error, panic_message, thrown, unwound};
use super::values::{index, js_number, js_size, key, kind_of, whole};
use grove_format::Blame;
use grove_format::pack::{Arrival, Batch, Content, Ingest, IngestError, Ingested, Limits, Next};
use napi::bindgen_prelude::ObjectFinalize;
use napi::{Env, Error, JsNumber, JsObject, JsString, JsTypedArray, Result};
use napi_derive::napi;
use std::cell::{Cell, RefCell, RefMut};
use std::convert::Infallible;
use std::panic::{AssertUnwindSafe, catch_unwind};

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
    /// Borrowed by each method for its whole length (mutably by all but `charged`), so that a
    /// call JavaScript makes on this reader while one runs finds it taken and throws
    /// [`Fault::Busy`]: napi-rs 2 would otherwise make a second `&mut` of one reader. (Its glue
    /// still forms a `Box` of the reader for an instant on each call, a second one on such a
    /// call: every field is a cell and the box is leaked again at once, untouched.)
    state: RefCell<State>,
    /// What the reader had charged when a call into it last returned: kept here, not only in the
    /// reader, so that a reader thrown away still says what its read cost up to the call that
    /// threw it away. Set only while `state` is borrowed mutably.
    charged: Cell<u64>,
    /// The bytes V8 has been told this object holds: the reader's copy of the pack, while it
    /// has one. Set only while `state` is borrowed mutably.
    told: Cell<i64>,
}

/// Whether a [`PackIngest`] has a reader to call.
#[expect(
    clippy::large_enum_variant,
    reason = "one per read, which napi boxes whole; boxing the reader too would add an allocation that aborts when it fails"
)]
pub(crate) enum State {
    Open(Ingest),
    /// A method panicked, or lost a batch it could not make a JavaScript value: the reader is
    /// thrown away, never used again.
    Poisoned,
    /// [`PackIngest::close`] freed the reader.
    Closed,
}

#[napi]
impl PackIngest {
    /// Checks `pack` against `limits` and finds its entries. The core copies the pack; the
    /// buffer JavaScript handed in is not kept. A pack the core refuses is not thrown here: the
    /// first step throws its error, and `charged` says what the first pass had cost by then.
    /// Only a limit the addon cannot take, or a panic, throws from the constructor.
    ///
    /// The limits come first: napi's glue converts the arguments in order, and reading the
    /// limits object may run the caller's getters, which could transfer the pack's buffer. Taken
    /// after them, the pack's address is read when no JavaScript can run before it is copied: a
    /// buffer transferred by then reads as empty.
    #[napi(constructor)]
    pub fn new(env: Env, limits: PackLimits, pack: JsTypedArray) -> Result<Self> {
        unwound(env, || {
            let limits = core_limits(&limits).map_err(|e| thrown(env, &e))?;
            // The core copies the pack before anything else.
            let ingest = read(pack, |pack| Ingest::new(pack, limits))?;
            let this = Self {
                charged: Cell::new(ingest.charged()),
                state: RefCell::new(State::Open(ingest)),
                told: Cell::new(0),
            };

            this.tell(env, &*this.entered(env)?)?;

            Ok(this)
        })
    }

    /// The next batch: its objects cost at most `budget` bytes, unless it is one object.
    #[napi]
    pub fn step(&self, env: Env, budget: f64) -> Result<JsObject> {
        unwound(env, || {
            let budget = whole(budget, "budget")
                .and_then(|n| usize::try_from(n).map_err(|_| Fault::BadNumber { name: "budget" }))
                .map_err(|e| thrown(env, &e))?;

            self.call(env, |ingest| {
                let batch = core_step(ingest, budget).map_err(Failed::Core)?;

                js_batch(env, batch).map_err(Failed::Handing)
            })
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
            let mut state = self.entered(env)?;
            // The core copies what it keeps; its error is made a JavaScript `Error` after.
            let called = read(data, |data| {
                self.run(&mut state, |ingest| {
                    ingest
                        .give_base(kind, data)
                        .map_err(Failed::<Infallible>::Core)
                })
            })?;

            self.answer(env, &mut state, called)
        })
    }

    /// Answers a need: there is no such object.
    #[napi]
    pub fn no_base(&self, env: Env) -> Result<()> {
        unwound(env, || {
            self.call(env, |ingest| ingest.no_base().map_err(Failed::Core))
        })
    }

    /// The bytes the read has cost so far, as the core's `Limits::max_total_bytes` counts them,
    /// when a call into the reader last returned. A reader thrown away or closed says it too: a
    /// call that panicked is the one whose charges it cannot say. Called while another call on
    /// this reader runs, it throws [`Fault::Busy`]'s code, as every method does.
    #[napi]
    pub fn charged(&self, env: Env) -> Result<JsNumber> {
        unwound(env, || {
            let _entered = self
                .state
                .try_borrow()
                .map_err(|_| thrown(env, &Fault::Busy))?;
            let charged = js_number(self.charged.get(), "charged").map_err(|e| thrown(env, &e))?;

            env.create_double(charged)
        })
    }

    /// Frees the reader and its copy of the pack now, rather than when JavaScript collects this
    /// object. Every later call but `charged`, `close` too, throws [`Fault::Closed`]'s code. A
    /// reader thrown away after a panic is closed without complaint: there is nothing left to
    /// free, and a caller closing it in a `finally` must not hide the panic's error.
    #[napi]
    pub fn close(&self, env: Env) -> Result<()> {
        unwound(env, || {
            let mut state = self.entered(env)?;

            match std::mem::replace(&mut *state, State::Closed) {
                State::Open(_) | State::Poisoned => self.tell(env, &state),
                State::Closed => Err(thrown(env, &Fault::Closed)),
            }
        })
    }

    /// The reader's state, borrowed mutably until what is returned is dropped; [`Fault::Busy`]
    /// thrown if a call on this reader is running.
    fn entered(&self, env: Env) -> Result<RefMut<'_, State>> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(env, &Fault::Busy))
    }

    /// Runs `call` on the kept reader ([`Self::run`]) and makes what it came to a JavaScript
    /// value or `Error`, its error, a panic in it and a reader thrown away or closed alike
    /// ([`Self::answer`]).
    fn call<T>(
        &self,
        env: Env,
        call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<Error>>,
    ) -> Result<T> {
        // Held to the end: JavaScript that runs below (as the batch or an error is made) and
        // calls this reader finds it taken.
        let mut state = self.entered(env)?;
        let called = self.run(&mut state, call);

        self.answer(env, &mut state, called)
    }

    /// Runs `call` on the reader in `state`, this object's, which the caller has borrowed, in
    /// [`guarded`], and keeps what the reader has charged. Makes no JavaScript value of its own,
    /// so it can run while bytes JavaScript handed in are borrowed (`give_base`).
    fn run<T, E>(
        &self,
        state: &mut State,
        call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<E>>,
    ) -> Called<T, E> {
        let mut charged = self.charged.get();
        let called = guarded(state, &mut charged, call);

        self.charged.set(charged);

        called
    }

    /// What a call on the reader in `state` came to, made a JavaScript value or `Error`; then
    /// tells V8 what is held now, since the read may have ended and the core dropped its copy of
    /// the pack.
    fn answer<T, E: Into<Error>>(
        &self,
        env: Env,
        state: &mut State,
        called: Called<T, E>,
    ) -> Result<T> {
        // V8 is told what the reader holds now before the answer's `Error` is made: making one
        // can run JavaScript, and a failure there must not leave V8 charged for a pack the core
        // has freed. An answer V8 cannot be told of is lost with the call's value: thrown away.
        if let Err(e) = self.tell(env, state) {
            *state = State::Poisoned;
            return Err(e);
        }

        match called {
            Called::Returned(Ok(value)) => Ok(value),
            Called::Returned(Err(Failed::Core(e))) => Err(thrown(env, &e)),
            Called::Returned(Err(Failed::Handing(e))) => Err(e.into()),
            Called::Panicked(message) => {
                Err(error(env, PANIC, None, Blame::Host, false, &message, None))
            }
            Called::Poisoned => Err(thrown(env, &Fault::Poisoned)),
            Called::Closed => Err(thrown(env, &Fault::Closed)),
        }
    }

    /// Tells V8 how much this object holds now, by `state`, this object's, which the caller has
    /// borrowed (the reader's copy of the pack, or nothing), beside what it was told before.
    fn tell(&self, env: Env, state: &State) -> Result<()> {
        let held = match state {
            State::Open(ingest) => ingest.pack_len(),
            State::Poisoned | State::Closed => 0,
        };
        let bad = || {
            thrown(
                env,
                &Fault::BadNumber {
                    name: "the pack's length",
                },
            )
        };
        let held = i64::try_from(held).map_err(|_| bad())?;
        let change = held.checked_sub(self.told.get()).ok_or_else(bad)?;

        if change != 0 {
            let mut env = env;

            env.adjust_external_memory(change)?;
            self.told.set(held);
        }

        Ok(())
    }
}

impl ObjectFinalize for PackIngest {
    /// Tells V8 the memory it was told of is gone, when it collects a `PackIngest` that was
    /// neither closed nor read to its end.
    fn finalize(self, mut env: Env) -> Result<()> {
        let told = self.told.get();

        if told != 0 {
            let gone = told
                .checked_neg()
                .ok_or_else(|| Error::from_reason("the bytes told cannot be negated"))?;

            env.adjust_external_memory(gone)?;
        }

        Ok(())
    }
}

/// The core's step. The counting build leaves what it allocates out of the count: that is the
/// core's own account (AGENTS.md), and the count is of what the addon and napi's glue add.
#[cfg(feature = "counting")]
fn core_step(ingest: &mut Ingest, budget: usize) -> StdResult<Batch, IngestError> {
    grove_format_alloc_tests::uncounted(|| ingest.step(budget))
}

/// The core's step.
#[cfg(not(feature = "counting"))]
fn core_step(ingest: &mut Ingest, budget: usize) -> StdResult<Batch, IngestError> {
    ingest.step(budget)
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

/// How a call on a kept reader failed. Generic over the error only so that the unit tests can
/// compare it with `assert_eq!`: the addon's is napi's `Error`, which has no `PartialEq`.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Failed<E> {
    /// The core refused. The read ends with that error, which it returns again: the reader is
    /// kept.
    Core(IngestError),
    /// The core answered, but its answer could not be made a JavaScript value, for the reason
    /// `E`: what the reader handed on is lost, so the reader is thrown away.
    Handing(E),
}

/// What a call on a kept reader came to, before it is a JavaScript value. Generic only so that
/// the unit tests can compare what [`guarded`] returns: the addon's `E` is napi's `Error`, which
/// has no `PartialEq`.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Called<T, E> {
    Returned(StdResult<T, Failed<E>>),
    /// The call panicked, with this message; the reader is thrown away.
    Panicked(String),
    /// A call before this one panicked or lost a batch: there is no reader to call.
    Poisoned,
    /// The reader was closed.
    Closed,
}

/// The second catch, inside [`unwound`]'s: the one that throws the reader away. Runs `call` on
/// the reader in `state`, which is taken out for the call. The reader is put back only if the
/// call returns without losing what it handed on: a reader whose call panicked may be half way
/// through a change, and one whose batch was lost would go on past objects nobody stored. Either
/// is dropped, and `state` stays poisoned for good. When the call returns, `charged` is set to
/// what the reader has charged, before the reader can be dropped.
pub(crate) fn guarded<T, E>(
    state: &mut State,
    charged: &mut u64,
    call: impl FnOnce(&mut Ingest) -> StdResult<T, Failed<E>>,
) -> Called<T, E> {
    let mut ingest = match std::mem::replace(state, State::Poisoned) {
        State::Open(ingest) => ingest,
        State::Poisoned => return Called::Poisoned,
        State::Closed => {
            *state = State::Closed;
            return Called::Closed;
        }
    };
    // The reader is moved into the closure, not borrowed, and moved back out with the result
    // only if the call returns. A panic drops it as the closure unwinds, so no reader that may
    // be half way through a change is ever reachable again, and `state`, poisoned above, never
    // holds one. Unwind safety is what that gives: after a panic nothing sees the reader again.
    let ran = catch_unwind(AssertUnwindSafe(move || {
        let result = call(&mut ingest);

        (ingest, result)
    }));

    match ran {
        Ok((ingest, result)) => {
            *charged = ingest.charged();

            if !matches!(result, Err(Failed::Handing(_))) {
                *state = State::Open(ingest);
            }

            Called::Returned(result)
        }
        Err(payload) => Called::Panicked(panic_message(payload.as_ref())),
    }
}

/// The core's limits from JavaScript's: each a whole number from 0 to 2^53 - 1, which must also
/// fit its field (a `u32` for the count, a `usize`, 32 bits on wasm32, for the byte limits).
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
    let keys = Keys::new(env)?;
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
struct Keys {
    id: JsString,
    kind: JsString,
    size: JsString,
    body: JsString,
    whole: JsString,
    delta: JsString,
    data: JsString,
    base: JsString,
}

impl Keys {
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
pub(crate) struct Told {
    pub(crate) id: [u8; 40],
    pub(crate) kind: &'static str,
    pub(crate) size: f64,
    pub(crate) whole: bool,
    /// The delta it arrived as, if one is kept: its base's id and the delta's size.
    pub(crate) delta: Option<([u8; 40], f64)>,
}

pub(crate) fn told(o: &Ingested) -> StdResult<Told, Fault> {
    let delta = match o.arrival.kept() {
        Some(d) => Some((d.base.hex(), js_size(d.size, "size")?)),
        None => None,
    };

    Ok(Told {
        id: o.id.hex(),
        kind: o.content.kind().name(),
        size: js_size(o.size, "size")?,
        whole: matches!(o.arrival, Arrival::Whole),
        delta,
    })
}

/// One object as a store keeps it, `{ id, kind, size, body, whole, delta?, data? }`: [`Ingested`],
/// translated, its bytes moved.
fn js_ingested(env: Env, keys: &Keys, o: Ingested) -> Result<JsObject> {
    let told = told(&o).map_err(|e| thrown(env, &e))?;
    let mut out = env.create_object()?;

    out.set_property(keys.id, env.create_string_latin1(&told.id)?)?;
    out.set_property(keys.kind, key(env, told.kind)?)?;
    out.set_property(keys.size, env.create_double(told.size)?)?;
    out.set_property(keys.body, bytes(env, o.z)?)?;
    out.set_property(keys.whole, env.get_boolean(told.whole)?)?;

    if let (Arrival::Delta(d), Some((base, size))) = (o.arrival, told.delta) {
        let mut delta = env.create_object()?;

        delta.set_property(keys.base, env.create_string_latin1(&base)?)?;
        delta.set_property(keys.size, env.create_double(size)?)?;
        delta.set_property(keys.body, bytes(env, d.z)?)?;
        out.set_property(keys.delta, delta)?;
    }

    match o.content {
        Content::Blob => {}
        Content::Commit(data) | Content::Tree(data) | Content::Tag(data) => {
            out.set_property(keys.data, bytes(env, data)?)?;
        }
    }

    Ok(out)
}
