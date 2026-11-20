//! Walks over a repository's objects that the caller looks up. Nothing here reads a store: a
//! walk names the ids it needs, the caller looks each one up and answers it, and the walk goes
//! on from the answers. The bodies the caller hands in are borrowed for one call and never
//! kept; a walk keeps ids and its own small records, every byte of them counted against the
//! caller's [`Limits`].
//!
//! [`IdMap`] is the set of ids a walk has met.

mod idmap;

pub use idmap::{IdMap, Iter};

use std::fmt;

/// The most memory a walk may hold of its own: its ids, its lists and its scratch space.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub max_bytes: usize,
}

/// Why a walk stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WalkError {
    /// Holding more would take the walk past `max` bytes, the caller's limit.
    TooLarge { max: usize },
    /// No memory could be had for `size` more bytes, within the limit.
    OutOfMemory { size: usize },
    /// The walk found its own records broken: a bug here, not the input's fault.
    Invariant(&'static str),
}

impl WalkError {
    /// A stable name for this error, the module first, which a binding hands to JavaScript
    /// unchanged.
    pub fn code(&self) -> &'static str {
        match self {
            Self::TooLarge { .. } => "walk.too_large",
            Self::OutOfMemory { .. } => "walk.out_of_memory",
            Self::Invariant(_) => "walk.invariant",
        }
    }
}

impl fmt::Display for WalkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge { max } => write!(f, "the walk would hold over {max} bytes"),
            Self::OutOfMemory { size } => write!(f, "no memory for {size} bytes for the walk"),
            Self::Invariant(what) => write!(f, "the walk is broken: {what}"),
        }
    }
}

impl std::error::Error for WalkError {}

// None of these wraps another error.
impl crate::CodedError for WalkError {
    fn code(&self) -> &'static str {
        WalkError::code(self)
    }

    fn cause_code(&self) -> Option<&'static str> {
        None
    }

    fn is_limit(&self) -> bool {
        match self {
            Self::TooLarge { .. } => true,
            Self::OutOfMemory { .. } | Self::Invariant(_) => false,
        }
    }

    fn blame(&self) -> crate::Blame {
        match self {
            Self::TooLarge { .. } => crate::Blame::Limit,
            Self::OutOfMemory { .. } | Self::Invariant(_) => crate::Blame::Host,
        }
    }
}

/// What a walk holds against its limit. Every vector a walk grows is grown through it, so the
/// count is of what was allocated (capacity, not length) and a refusal leaves the vector as it
/// was.
pub(crate) struct Budget {
    max: usize,
    held: usize,
}

impl Budget {
    pub(crate) fn new(limits: Limits) -> Self {
        Self {
            max: limits.max_bytes,
            held: 0,
        }
    }

    /// The bytes held now.
    pub(crate) fn held(&self) -> usize {
        self.held
    }

    /// The limit.
    pub(crate) fn max(&self) -> usize {
        self.max
    }

    /// Room in `v` for `additional` more, at least doubling its capacity where the limit lets
    /// it, so a vector pushed to one batch at a time is not copied each time.
    pub(crate) fn reserve<T>(
        &mut self,
        v: &mut Vec<T>,
        additional: usize,
    ) -> Result<(), WalkError> {
        let want = self.wanted(v, additional)?;

        if want <= v.capacity() {
            return Ok(());
        }

        let doubled = v.capacity().checked_mul(2).unwrap_or(want).max(want);

        if self.fits(v, doubled) {
            self.grow(v, doubled)
        } else {
            self.grow(v, want)
        }
    }

    /// Room in `v` for exactly `additional` more: for a vector whose length is final.
    pub(crate) fn reserve_exact<T>(
        &mut self,
        v: &mut Vec<T>,
        additional: usize,
    ) -> Result<(), WalkError> {
        let want = self.wanted(v, additional)?;

        if want <= v.capacity() {
            return Ok(());
        }

        self.grow(v, want)
    }

    /// Frees `v` and what it held.
    pub(crate) fn free<T>(&mut self, v: Vec<T>) -> Result<(), WalkError> {
        let bytes = bytes_of::<T>(v.capacity())?;

        self.held = self.held.checked_sub(bytes).ok_or(WalkError::Invariant(
            "a vector freed that was never counted",
        ))?;

        Ok(())
    }

    /// The capacity `v` needs for `additional` more.
    fn wanted<T>(&self, v: &[T], additional: usize) -> Result<usize, WalkError> {
        v.len()
            .checked_add(additional)
            .ok_or(WalkError::TooLarge { max: self.max })
    }

    /// Whether growing `v` to `capacity` stays within the limit.
    fn fits<T>(&self, v: &Vec<T>, capacity: usize) -> bool {
        self.after(v, capacity).is_some_and(|held| held <= self.max)
    }

    /// What would be held with `v` at `capacity`; `None` past the address space.
    fn after<T>(&self, v: &Vec<T>, capacity: usize) -> Option<usize> {
        let now = bytes_of::<T>(v.capacity()).ok()?;

        self.held
            .checked_sub(now)?
            .checked_add(bytes_of::<T>(capacity).ok()?)
    }

    fn grow<T>(&mut self, v: &mut Vec<T>, capacity: usize) -> Result<(), WalkError> {
        let too_large = WalkError::TooLarge { max: self.max };
        let held = self.after(v, capacity).ok_or(too_large)?;

        if held > self.max {
            return Err(too_large);
        }

        let additional = capacity
            .checked_sub(v.len())
            .ok_or(WalkError::Invariant("a vector grown to less than it holds"))?;

        v.try_reserve_exact(additional)
            .map_err(|_| WalkError::OutOfMemory {
                size: bytes_of::<T>(additional).unwrap_or(usize::MAX),
            })?;

        // The allocator may give more than was asked for; what it gave is what is held.
        let given = bytes_of::<T>(v.capacity())?;
        let before = bytes_of::<T>(capacity)?;

        self.held = held
            .checked_sub(before)
            .and_then(|h| h.checked_add(given))
            .ok_or(WalkError::Invariant("a count past the address space"))?;

        Ok(())
    }
}

/// The bytes `capacity` values of `T` take.
fn bytes_of<T>(capacity: usize) -> Result<usize, WalkError> {
    capacity
        .checked_mul(size_of::<T>())
        .ok_or(WalkError::Invariant("a vector past the address space"))
}
