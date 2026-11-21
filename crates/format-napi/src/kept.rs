use super::StdResult;
use super::bytes::{into_js_uint8_array, try_copy_bytes};
use super::errors::{Fault, thrown};
use grove_format::pack::IngestError;
use grove_format::walk::WalkError;
use napi::{Env, Error, JsTypedArray, Result};
use std::cell::{Cell, Ref, RefCell, RefMut};
use std::convert::Infallible;
use std::panic::{AssertUnwindSafe, catch_unwind};

pub(super) trait Held {
    const CLASS: &'static str;
    const BUSY: Fault = Fault::Busy(Self::CLASS);
    const CLOSED: Fault = Fault::Closed(Self::CLASS);
    const BYTES_NAME: &'static str = "the walk's bytes";
    const POISONED: Fault;
    fn bytes(&self) -> Option<usize>;
}

pub(super) enum State<W> {
    Open(W),
    Poisoned,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Refusal {
    Walk(WalkError),
    Pack(IngestError),
    Addon(Fault),
}

impl From<WalkError> for Refusal {
    fn from(e: WalkError) -> Self {
        Self::Walk(e)
    }
}

impl From<Fault> for Refusal {
    fn from(e: Fault) -> Self {
        Self::Addon(e)
    }
}

impl Refusal {
    pub(super) fn thrown(self, env: Env) -> Error {
        match self {
            Self::Walk(e) => thrown(env, &e),
            Self::Pack(e) => thrown(env, &e),
            Self::Addon(e) => thrown(env, &e),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Failed<E> {
    Refused(Refusal),
    Lost(E),
}

impl<E> From<Refusal> for Failed<E> {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Called<T, E = Infallible> {
    Returned(StdResult<T, Failed<E>>),
    Panicked(String),
    Poisoned,
    Closed,
}

pub(super) struct Kept<W> {
    state: RefCell<State<W>>,
    reported_external_bytes: Cell<i64>,
}

impl<W: Held> Kept<W> {
    pub(super) fn new(env: Env, walk: W) -> Result<Self> {
        let kept = Self {
            state: RefCell::new(State::Open(walk)),
            reported_external_bytes: Cell::new(0),
        };

        kept.report_external_memory(env, &*kept.borrow_mut_or_busy(env)?)?;

        Ok(kept)
    }

    pub(super) fn borrow_mut_or_busy(&self, env: Env) -> Result<RefMut<'_, State<W>>> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(env, &W::BUSY))
    }

    pub(super) fn borrow_or_busy(&self, env: Env) -> Result<Ref<'_, State<W>>> {
        self.state.try_borrow().map_err(|_| thrown(env, &W::BUSY))
    }

    pub(super) fn call<T>(
        &self,
        env: Env,
        state: &mut State<W>,
        call: impl FnOnce(&mut W) -> StdResult<T, Refusal>,
    ) -> Result<T> {
        let called = refusing(state, call);

        self.finish_call(env, state, called)
    }

    pub(super) fn packed(
        &self,
        env: Env,
        take: bool,
        batch: impl FnOnce(&mut W) -> Option<&mut Vec<u8>>,
    ) -> Result<JsTypedArray> {
        let mut state = self.borrow_mut_or_busy(env)?;

        if take {
            let called = guarded(&mut state, |walk| {
                let out = batch(walk).map(std::mem::take).unwrap_or_default();
                into_js_uint8_array(env, out).map_err(Failed::Lost)
            });
            return self.finish_call(env, &mut state, called);
        }

        let out = self.call(env, &mut state, |walk| match batch(walk) {
            Some(data) => Ok(try_copy_bytes(data)?),
            None => Ok(Vec::new()),
        })?;

        into_js_uint8_array(env, out)
    }

    pub(super) fn finish_call<T, E: Into<Error>>(
        &self,
        env: Env,
        state: &mut State<W>,
        called: Called<T, E>,
    ) -> Result<T> {
        if let Err(e) = self.report_external_memory(env, state) {
            *state = State::Poisoned;
            return Err(e);
        }

        match called {
            Called::Returned(Ok(value)) => Ok(value),
            Called::Returned(Err(Failed::Refused(e))) => Err(e.thrown(env)),
            Called::Returned(Err(Failed::Lost(e))) => Err(e.into()),
            Called::Panicked(message) => Err(super::errors::build_js_error(
                env,
                super::errors::PANIC,
                None,
                grove_format::Blame::Host,
                false,
                &message,
                None,
            )),
            Called::Poisoned => Err(thrown(env, &W::POISONED)),
            Called::Closed => Err(thrown(env, &W::CLOSED)),
        }
    }

    pub(super) fn poison_on_lost_output(
        &self,
        env: Env,
        state: &mut State<W>,
        error: Error,
    ) -> Error {
        *state = State::Poisoned;

        match self.report_external_memory(env, state) {
            Ok(()) => error,
            Err(told) => told,
        }
    }

    pub(super) fn close(&self, env: Env) -> Result<()> {
        let mut state = self.borrow_mut_or_busy(env)?;

        match std::mem::replace(&mut *state, State::Closed) {
            State::Open(_) | State::Poisoned => self.report_external_memory(env, &state),
            State::Closed => Err(thrown(env, &W::CLOSED)),
        }
    }

    fn report_external_memory(&self, env: Env, state: &State<W>) -> Result<()> {
        let held = match state {
            State::Open(walk) => walk.bytes(),
            State::Poisoned | State::Closed => Some(0),
        };
        let bad = || {
            thrown(
                env,
                &Fault::BadNumber {
                    name: W::BYTES_NAME,
                },
            )
        };
        let held = held.and_then(|h| i64::try_from(h).ok()).ok_or_else(bad)?;
        let change = held
            .checked_sub(self.reported_external_bytes.get())
            .ok_or_else(bad)?;

        if change != 0 {
            let mut env = env;

            env.adjust_external_memory(change)?;
            self.reported_external_bytes.set(held);
        }

        Ok(())
    }

    pub(super) fn finalize(&self, mut env: Env) -> Result<()> {
        let reported = self.reported_external_bytes.get();

        if reported != 0 {
            let gone = reported
                .checked_neg()
                .ok_or_else(|| Error::from_reason("the bytes told cannot be negated"))?;

            env.adjust_external_memory(gone)?;
        }

        Ok(())
    }
}

pub(super) fn guarded<W, T, E>(
    state: &mut State<W>,
    call: impl FnOnce(&mut W) -> StdResult<T, Failed<E>>,
) -> Called<T, E> {
    let mut walk = match std::mem::replace(state, State::Poisoned) {
        State::Open(walk) => walk,
        State::Poisoned => return Called::Poisoned,
        State::Closed => {
            *state = State::Closed;
            return Called::Closed;
        }
    };
    let ran = catch_unwind(AssertUnwindSafe(move || {
        let result = call(&mut walk);

        (walk, result)
    }));

    match ran {
        Ok((walk, result)) => {
            if !matches!(result, Err(Failed::Lost(_))) {
                *state = State::Open(walk);
            }

            Called::Returned(result)
        }
        Err(payload) => Called::Panicked(super::errors::panic_message(payload.as_ref())),
    }
}

pub(super) fn refusing<W, T>(
    state: &mut State<W>,
    call: impl FnOnce(&mut W) -> StdResult<T, Refusal>,
) -> Called<T> {
    guarded(state, |walk| call(walk).map_err(Failed::Refused))
}
