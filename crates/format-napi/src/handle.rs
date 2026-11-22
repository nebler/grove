use super::StdResult;
use super::bytes::{into_js_uint8_array, try_copy_bytes};
use super::errors::{Fault, thrown};
use super::values::key;
use grove_format::pack::IngestError;
use grove_format::walk::WalkError;
use napi::{Env, Error, JsString, JsTypedArray, Result};
use std::cell::{Cell, Ref, RefCell, RefMut};
use std::convert::Infallible;
use std::panic::{AssertUnwindSafe, catch_unwind};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct ByteCountOverflow;

pub(super) trait ManagedHandle {
    const CLASS: &'static str;
    const BUSY: Fault = Fault::Busy(Self::CLASS);
    const CLOSED: Fault = Fault::Closed(Self::CLASS);
    const BYTES_NAME: &'static str = "the walk's bytes";
    const POISONED: Fault;
    fn held_bytes(&self) -> StdResult<usize, ByteCountOverflow>;
}

pub(super) enum HandleState<W> {
    Open(W),
    Poisoned,
    Closed,
}

impl<W> HandleState<W> {
    pub(super) fn take_open_or_poison<T, E>(&mut self) -> StdResult<W, CallOutcome<T, E>> {
        match std::mem::replace(self, Self::Poisoned) {
            Self::Open(inner) => Ok(inner),
            Self::Poisoned => Err(CallOutcome::Poisoned),
            Self::Closed => {
                *self = Self::Closed;
                Err(CallOutcome::Closed)
            }
        }
    }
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
pub(super) enum CallError<E> {
    Refused(Refusal),
    OutputLost(E),
}

impl<E> From<Refusal> for CallError<E> {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum CallOutcome<T, E = Infallible> {
    Returned(StdResult<T, CallError<E>>),
    Panicked(String),
    Poisoned,
    Closed,
}

pub(super) struct HandleCell<W> {
    state: RefCell<HandleState<W>>,
    reported_external_bytes: Cell<i64>,
}

impl<W: ManagedHandle> HandleCell<W> {
    pub(super) fn new(env: Env, inner: W) -> Result<Self> {
        let cell = Self {
            state: RefCell::new(HandleState::Open(inner)),
            reported_external_bytes: Cell::new(0),
        };

        cell.report_external_memory(env, &*cell.borrow_mut_or_busy(env)?)?;

        Ok(cell)
    }

    pub(super) fn borrow_mut_or_busy(&self, env: Env) -> Result<RefMut<'_, HandleState<W>>> {
        self.state
            .try_borrow_mut()
            .map_err(|_| thrown(env, &W::BUSY))
    }

    pub(super) fn borrow_or_busy(&self, env: Env) -> Result<Ref<'_, HandleState<W>>> {
        self.state.try_borrow().map_err(|_| thrown(env, &W::BUSY))
    }

    pub(super) fn call<T>(
        &self,
        env: Env,
        state: &mut HandleState<W>,
        call: impl FnOnce(&mut W) -> StdResult<T, Refusal>,
    ) -> Result<T> {
        let outcome = run_refusable(state, call);

        self.finish_call(env, state, outcome)
    }

    pub(super) fn step(
        &self,
        env: Env,
        call: impl FnOnce(&mut W) -> StdResult<&'static str, CallError<Fault>>,
    ) -> Result<JsString> {
        let mut state = self.borrow_mut_or_busy(env)?;
        let outcome = run_or_poison(&mut state, |inner| match call(inner) {
            Ok(name) => key(env, name).map_err(CallError::OutputLost),
            Err(CallError::Refused(e)) => Err(CallError::Refused(e)),
            Err(CallError::OutputLost(e)) => Err(CallError::OutputLost(thrown(env, &e))),
        });

        self.finish_call(env, &mut state, outcome)
    }

    pub(super) fn packed(
        &self,
        env: Env,
        take: bool,
        batch: impl FnOnce(&mut W) -> Option<&mut Vec<u8>>,
    ) -> Result<JsTypedArray> {
        let mut state = self.borrow_mut_or_busy(env)?;

        if take {
            let outcome = run_or_poison(&mut state, |inner| {
                let out = batch(inner).map(std::mem::take).unwrap_or_default();
                into_js_uint8_array(env, out).map_err(CallError::OutputLost)
            });
            return self.finish_call(env, &mut state, outcome);
        }

        let out = self.call(env, &mut state, |inner| match batch(inner) {
            Some(data) => Ok(try_copy_bytes(data)?),
            None => Ok(Vec::new()),
        })?;

        into_js_uint8_array(env, out)
    }

    pub(super) fn finish_call<T, E: Into<Error>>(
        &self,
        env: Env,
        state: &mut HandleState<W>,
        outcome: CallOutcome<T, E>,
    ) -> Result<T> {
        if let Err(e) = self.report_external_memory(env, state) {
            *state = HandleState::Poisoned;
            return Err(e);
        }

        match outcome {
            CallOutcome::Returned(Ok(value)) => Ok(value),
            CallOutcome::Returned(Err(CallError::Refused(e))) => Err(e.thrown(env)),
            CallOutcome::Returned(Err(CallError::OutputLost(e))) => Err(e.into()),
            CallOutcome::Panicked(message) => Err(super::errors::build_js_error(
                env,
                super::errors::PANIC,
                None,
                grove_format::Blame::Host,
                false,
                &message,
                None,
            )),
            CallOutcome::Poisoned => Err(thrown(env, &W::POISONED)),
            CallOutcome::Closed => Err(thrown(env, &W::CLOSED)),
        }
    }

    pub(super) fn poison_on_lost_output(
        &self,
        env: Env,
        state: &mut HandleState<W>,
        error: Error,
    ) -> Error {
        *state = HandleState::Poisoned;

        match self.report_external_memory(env, state) {
            Ok(()) => error,
            Err(told) => told,
        }
    }

    pub(super) fn close(&self, env: Env) -> Result<()> {
        let mut state = self.borrow_mut_or_busy(env)?;

        match std::mem::replace(&mut *state, HandleState::Closed) {
            HandleState::Open(_) | HandleState::Poisoned => {
                self.report_external_memory(env, &state)
            }
            HandleState::Closed => Err(thrown(env, &W::CLOSED)),
        }
    }

    fn report_external_memory(&self, env: Env, state: &HandleState<W>) -> Result<()> {
        let held = match state {
            HandleState::Open(inner) => inner.held_bytes(),
            HandleState::Poisoned | HandleState::Closed => Ok(0),
        };
        let bad = || {
            thrown(
                env,
                &Fault::BadNumber {
                    name: W::BYTES_NAME,
                },
            )
        };
        let held = held
            .ok()
            .and_then(|h| i64::try_from(h).ok())
            .ok_or_else(bad)?;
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

pub(super) fn run_or_poison<W, T, E>(
    state: &mut HandleState<W>,
    call: impl FnOnce(&mut W) -> StdResult<T, CallError<E>>,
) -> CallOutcome<T, E> {
    let mut inner = match state.take_open_or_poison() {
        Ok(inner) => inner,
        Err(outcome) => return outcome,
    };
    let ran = catch_unwind(AssertUnwindSafe(move || {
        let result = call(&mut inner);

        (inner, result)
    }));

    match ran {
        Ok((inner, result)) => {
            if !matches!(result, Err(CallError::OutputLost(_))) {
                *state = HandleState::Open(inner);
            }

            CallOutcome::Returned(result)
        }
        Err(payload) => CallOutcome::Panicked(super::errors::panic_message(payload.as_ref())),
    }
}

pub(super) fn run_refusable<W, T>(
    state: &mut HandleState<W>,
    call: impl FnOnce(&mut W) -> StdResult<T, Refusal>,
) -> CallOutcome<T> {
    run_or_poison(state, |inner| call(inner).map_err(CallError::Refused))
}
