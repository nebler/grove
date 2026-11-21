use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

#[derive(Clone, Copy)]
struct Refusal {
    at_least: usize,
    pass: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Count {
    pub allocated: usize,
    pub freed: usize,
    pub peak: usize,
}

thread_local! {
    static REFUSAL: Cell<Option<Refusal>> = const { Cell::new(None) };
    static COUNT: Cell<Option<Count>> = const { Cell::new(None) };
}

struct Refusing;

#[global_allocator]
static ALLOCATOR: Refusing = Refusing;

#[expect(
    unsafe_code,
    reason = "a global allocator is an unsafe trait; this is the only unsafe in grove's Rust"
)]
unsafe impl GlobalAlloc for Refusing {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if refuses(layout.size()) {
            return std::ptr::null_mut();
        }

        count(|c| {
            let allocated = c.allocated.wrapping_add(layout.size());

            Count {
                allocated,
                peak: c.peak.max(allocated.saturating_sub(c.freed)),
                ..c
            }
        });

        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        count(|c| Count {
            freed: c.freed.wrapping_add(layout.size()),
            ..c
        });

        unsafe { System.dealloc(ptr, layout) }
    }
}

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

fn count(change: impl FnOnce(Count) -> Count) {
    COUNT
        .try_with(|count| {
            if let Some(c) = count.get() {
                count.set(Some(change(c)));
            }
        })
        .unwrap_or(());
}

pub fn counting<T>(call: impl FnOnce() -> T) -> (T, Count) {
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

pub fn refusing<T>(at_least: usize, pass: usize, call: impl FnOnce() -> T) -> T {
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

pub fn recount() -> Option<Count> {
    COUNT.replace(Some(Count {
        allocated: 0,
        freed: 0,
        peak: 0,
    }))
}

pub fn uncounted<T>(call: impl FnOnce() -> T) -> T {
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
