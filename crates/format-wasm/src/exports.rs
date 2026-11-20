//! The module's exports, as `#[wasm_bindgen]` makes them: for each `pub(crate)` function and
//! method marked here, wasm-bindgen generates an exported function of the module that takes and
//! returns numbers (an index into its table of JavaScript values, a pointer into linear memory),
//! and the JavaScript glue that `wasm-bindgen` the command writes around it (`pkg/`), which the
//! loader (`instance.js`) wraps. Every argument is a `&JsValue`, a JavaScript value the glue
//! lends for the call, read here with `js_sys`, but for the length of each byte array, which the
//! loader read with the engine's own getter and passes beside it as an `f64`; every answer is a
//! `JsValue` built here, or a `Result` whose error the glue throws.

use self::errors::thrown;
use crate::Fault;
use std::sync::atomic::{AtomicU32, Ordering};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

pub mod bytes;
pub mod check;
pub mod errors;
pub mod objects;
pub mod pack;
pub mod requests;
pub mod select;
pub mod values;
pub mod walk;

/// How many calls into this instance's exports are running: one more as each is entered, one less
/// as it returns. A call that traps, or that a JavaScript exception crosses, never returns, and
/// leaves it higher.
static OPEN: AtomicU32 = AtomicU32::new(0);

/// [`OPEN`] as it was when the call returning an error took that error from a caller's code (a
/// setter or a getter, through `Reflect.set` or `Reflect.get`), or 0: every export sets it to 0 as
/// it is entered. The loader reads it in the module's memory, without calling into the instance,
/// when a call throws a `WebAssembly.RuntimeError`: one thrown while it is the loader's own count
/// of the calls running is a caller's, returned as any error is, and any other a trap. Between
/// taking a caller's error and returning it, a call allocates nothing, so cannot trap.
static CALLER_ERROR_AT: AtomicU32 = AtomicU32::new(0);

/// A call into an export, from [`Call::enter`] until it is dropped, as the export returns.
struct Call;

impl Call {
    /// Counts a call in [`OPEN`], and clears [`CALLER_ERROR_AT`]. Every export makes one first.
    fn enter() -> Result<Self, JsValue> {
        let open = OPEN
            .load(Ordering::Relaxed)
            .checked_add(1)
            .ok_or_else(|| thrown(&Fault::Invariant("2^32 calls running at once")))?;

        OPEN.store(open, Ordering::Relaxed);
        CALLER_ERROR_AT.store(0, Ordering::Relaxed);

        Ok(Self)
    }
}

impl Drop for Call {
    fn drop(&mut self) {
        // `enter` counted this call, so there is one to take back. Were there none, the count would
        // be left as it is, higher than the calls running, and the loader would take a caller's
        // error for a trap: an instance thrown away, never a trap kept.
        if let Some(open) = OPEN.load(Ordering::Relaxed).checked_sub(1) {
            OPEN.store(open, Ordering::Relaxed);
        }
    }
}

/// `e`, an exception a caller's code threw, marked as the caller's for the loader
/// ([`CALLER_ERROR_AT`]): it is what the call returns.
fn callers(e: JsValue) -> JsValue {
    CALLER_ERROR_AT.store(OPEN.load(Ordering::Relaxed), Ordering::Relaxed);

    e
}

/// The address of `CALLER_ERROR_AT` in the module's memory, where the loader reads it as a
/// little-endian `u32`: the same in every instance of the module.
#[wasm_bindgen(js_name = callerErrorMark)]
pub fn caller_error_mark() -> Result<u32, JsValue> {
    let _call = Call::enter()?;

    u32::try_from(CALLER_ERROR_AT.as_ptr().addr())
        .map_err(|_| thrown(&Fault::Invariant("an address past 4 GiB")))
}

/// In the test build only: a panic, which on this target is a trap.
#[cfg(feature = "trapping")]
#[wasm_bindgen]
#[expect(
    clippy::panic,
    reason = "the one export of the test build, which panics on purpose so that a test sees the loader throw the instance away"
)]
pub fn trap() -> Result<(), JsValue> {
    let _call = Call::enter()?;

    panic!("a panic on purpose, in the trapping build");
}
