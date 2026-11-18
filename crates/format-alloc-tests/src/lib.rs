//! An allocator that refuses when asked to, for the tests in `tests/`: they check that
//! `grove-format` reports memory it cannot have as an out-of-memory error rather than aborting.
//!
//! Such a test needs an allocator that fails on purpose, and no allocator can be written without
//! `unsafe`, which `grove-format` forbids in every target. So it lives in this crate of its own,
//! which is never published and holds nothing but these tests. The [`GlobalAlloc`] below is the
//! only `unsafe` in grove's Rust.
//!
//! A refusal is in force on one thread only, the test's own, and only while [`refusing`] runs
//! the call under test: the test harness, other tests and the test's own asserts allocate as
//! usual.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

/// What this thread refuses: allocations of at least `at_least` bytes, once `pass` of them have
/// been let through.
#[derive(Clone, Copy)]
struct Refusal {
    at_least: usize,
    pass: usize,
}

thread_local! {
    /// The refusal in force on this thread, if any. A `Cell` of a `Copy` value with a constant
    /// start: reading it allocates nothing, so the allocator can read it.
    static REFUSAL: Cell<Option<Refusal>> = const { Cell::new(None) };
}

/// The system's allocator, but for what the refusal in force on the calling thread refuses.
struct Refusing;

#[global_allocator]
static ALLOCATOR: Refusing = Refusing;

#[expect(
    unsafe_code,
    reason = "a global allocator is an unsafe trait; this is the only unsafe in grove's Rust"
)]
// SAFETY: every allocation is the system allocator's, made with the layout it is asked for, or
// none at all (a null pointer, which `GlobalAlloc::alloc` may return to say it failed); every
// deallocation goes back to the system allocator with the layout it was made with. The default
// `realloc` and `alloc_zeroed` call `alloc`, so they are refused alike.
unsafe impl GlobalAlloc for Refusing {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if refuses(layout.size()) {
            return std::ptr::null_mut();
        }

        // SAFETY: the caller upholds `alloc`'s contract (a layout of non-zero size), which is
        // `System.alloc`'s.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        // SAFETY: `ptr` was allocated by `alloc` above, which only hands out `System`'s
        // allocations, with this `layout`.
        unsafe { System.dealloc(ptr, layout) }
    }
}

/// Whether the refusal in force on this thread refuses an allocation of `size` bytes, counting
/// it if it is let through. Without a refusal, or while the thread is being torn down, nothing
/// is refused.
fn refuses(size: usize) -> bool {
    REFUSAL
        .try_with(|refusal| match refusal.get() {
            Some(r) if size >= r.at_least => match r.pass.checked_sub(1) {
                Some(pass) => {
                    refusal.set(Some(Refusal { pass, ..r }));
                    false
                }
                None => true,
            },
            Some(_) | None => false,
        })
        .unwrap_or(false)
}

/// Runs `call` with allocations of at least `at_least` bytes refused on this thread, once
/// `pass` of them have been let through, and returns what it returns. The refusal is lifted
/// before this returns, or unwinds, so what the caller does with the result allocates as usual.
pub fn refusing<T>(at_least: usize, pass: usize, call: impl FnOnce() -> T) -> T {
    /// Lifts the refusal when dropped, on return and on unwinding alike.
    struct Lift;

    impl Drop for Lift {
        fn drop(&mut self) {
            REFUSAL.set(None);
        }
    }

    REFUSAL.set(Some(Refusal { at_least, pass }));

    let _lift = Lift;

    call()
}
