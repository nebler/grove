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
//!
//! It also counts, while [`counting`] runs a call, the bytes the call allocates and frees on
//! the test's thread, and the most it held at once, so a test can check what a value the call
//! returns holds and what the call needed on its way. The Node addon's counting build
//! (`crates/format-napi`, feature `counting`) has it as its global allocator too: JavaScript's
//! calls cannot be handed to [`counting`] as a closure, so [`recount`] starts and reads a count
//! between them, and [`uncounted`] leaves out what a call within one does.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

/// What this thread refuses: allocations of at least `at_least` bytes, once `pass` of them have
/// been let through.
#[derive(Clone, Copy)]
struct Refusal {
    at_least: usize,
    pass: usize,
}

/// The bytes allocated and freed on a thread while [`counting`] runs, and the most allocated
/// and not yet freed at any moment (`peak`), counted from the start: what the call held at
/// once, less what it freed of memory allocated before it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Count {
    pub allocated: usize,
    pub freed: usize,
    pub peak: usize,
}

thread_local! {
    /// The refusal in force on this thread, if any. A `Cell` of a `Copy` value with a constant
    /// start: reading it allocates nothing, so the allocator can read it.
    static REFUSAL: Cell<Option<Refusal>> = const { Cell::new(None) };
    /// The count kept on this thread, if one is: a `Cell` as `REFUSAL` is, for the same reason.
    static COUNT: Cell<Option<Count>> = const { Cell::new(None) };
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

        count(|c| {
            let allocated = c.allocated.wrapping_add(layout.size());

            Count {
                allocated,
                // Nothing held when more was freed than allocated: memory from before the count.
                peak: c.peak.max(allocated.saturating_sub(c.freed)),
                ..c
            }
        });

        // SAFETY: the caller upholds `alloc`'s contract (a layout of non-zero size), which is
        // `System.alloc`'s.
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        count(|c| Count {
            freed: c.freed.wrapping_add(layout.size()),
            ..c
        });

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

/// Updates the count kept on this thread with `change`, if one is kept. Not while the thread is
/// being torn down. The sums wrap rather than panic, which an allocator must not; no test
/// allocates 2^64 bytes.
fn count(change: impl FnOnce(Count) -> Count) {
    COUNT
        .try_with(|count| {
            if let Some(c) = count.get() {
                count.set(Some(change(c)));
            }
        })
        .unwrap_or(());
}

/// Runs `call`, and returns what it returns and the bytes it allocated and freed on this
/// thread. The count stops before this returns, or unwinds.
pub fn counting<T>(call: impl FnOnce() -> T) -> (T, Count) {
    /// Stops the count when dropped, on return and on unwinding alike.
    struct Stop;

    impl Drop for Stop {
        fn drop(&mut self) {
            COUNT.set(None);
        }
    }

    COUNT.set(Some(Count {
        allocated: 0,
        freed: 0,
        peak: 0,
    }));

    let stop = Stop;
    let value = call();
    let count = COUNT
        .get()
        .expect("the count is kept until `stop` is dropped");

    drop(stop);

    (value, count)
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

/// Starts a count on this thread from nothing, as [`counting`] does, and returns the one it
/// replaces, if one was kept: for calls that cannot be run inside [`counting`], such as
/// JavaScript's calls into the addon, counted from one call of this to the next.
pub fn recount() -> Option<Count> {
    COUNT.replace(Some(Count {
        allocated: 0,
        freed: 0,
        peak: 0,
    }))
}

/// Runs `call` with the count on this thread, if one is kept, left as it was: what `call`
/// allocates and frees is not in it. The count is put back before this returns, or unwinds.
pub fn uncounted<T>(call: impl FnOnce() -> T) -> T {
    /// Puts the count back when dropped, on return and on unwinding alike.
    struct Resume(Option<Count>);

    impl Drop for Resume {
        fn drop(&mut self) {
            COUNT.set(self.0);
        }
    }

    let _resume = Resume(COUNT.take());

    call()
}

#[cfg(test)]
mod tests {
    use super::{COUNT, Count, recount, uncounted};

    #[test]
    fn recount_counts_from_one_call_to_the_next_and_uncounted_leaves_its_call_out() {
        // A test's thread starts with no count.
        let none = recount();
        let kept = vec![1u8; 100];
        let left_out = uncounted(|| vec![1u8; 1000]);
        let counted = recount();

        COUNT.set(None);

        let expected = Count {
            allocated: 100,
            freed: 0,
            peak: 100,
        };

        assert_eq!((none, counted), (None, Some(expected)));
        drop((kept, left_out));
    }
}
