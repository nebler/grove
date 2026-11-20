//! Which ids the refs reach: a breadth-first walk down from the refs' ids, a level at a time.
//!
//! The refs come first, a page at a time ([`Reach::tips`]): they are the first level. Each
//! level is handed out in the order its ids were met, `max_ids` at a time, and the next level
//! is the ids the answers name that no level had, in the order the answers came and the
//! objects name them. A level is handed out whole before the next starts, however many ids a
//! step may take: so a caller that answers each step's ids in the order its query returns
//! them, and charges each body to a budget before it is read, meets the same ids in the same
//! order as grove's TypeScript (`reached` in `packages/store/src/select.ts`), and its budget
//! runs out at the same object. Where it runs out the caller answers [`Found::Spent`], and the
//! walk stops: what it met is reached, the rest is not.
//!
//! In [`Scope::History`] the walk stops too once every target is met. In
//! [`Scope::Everything`] it goes on to the end, and asks for no blob: a blob that a tree or
//! tag names is met without being looked up.
//!
//! An id counts as reached once something names it, whether or not the caller has it: a ref
//! at a missing object reaches it, and nothing below it.

use super::names::{self, Name};
use super::{Ask, Found, IdMap, Limits, Read, Scope, WalkError};
use crate::object::{ObjectId, ObjectType};

/// A walk down from the refs, to find which of some targets they reach, or to meet
/// everything they reach. It owns everything it holds; bodies handed in are read during the
/// call and not kept.
///
/// After an error it is not to be driven further.
pub struct Reach {
    scope: Scope,
    /// Every id met, with the order it was met in, which `ranks` lists for a level.
    seen: IdMap,
    /// The ids asked about, sorted, each once.
    targets: Vec<ObjectId>,
    /// How many of `targets` are not met yet.
    left: usize,
    /// The level being handed out, in the order its ids were met, and the number `seen`
    /// keeps for each: rising, since both are the order of meeting.
    level: Vec<ObjectId>,
    ranks: Vec<u32>,
    /// How many of `level` have been handed out, and of those, a bit for each answered.
    handed: usize,
    answered: Vec<u64>,
    /// Handed out and not answered yet.
    out: usize,
    /// The level after this one, as the answers make it.
    next: Vec<ObjectId>,
    next_ranks: Vec<u32>,
    /// What the last body named, split into what the walk asks for and blobs it does not.
    names: Vec<Name>,
    follow: Vec<ObjectId>,
    blobs: Vec<ObjectId>,
    started: bool,
    spent: bool,
    work: u64,
}

impl Reach {
    /// A walk that looks for `targets` (any number of times each) in `scope`, holding at
    /// most `limits.max_bytes` bytes.
    ///
    /// # Errors
    ///
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if the targets cannot be held.
    pub fn new(targets: &[ObjectId], scope: Scope, limits: Limits) -> Result<Self, WalkError> {
        let mut seen = IdMap::new(limits);
        let mut sorted = Vec::new();

        seen.budget().reserve_exact(&mut sorted, targets.len())?;
        sorted.extend_from_slice(targets);
        sorted.sort_unstable();
        sorted.dedup();

        Ok(Self {
            scope,
            seen,
            left: sorted.len(),
            targets: sorted,
            level: Vec::new(),
            ranks: Vec::new(),
            handed: 0,
            answered: Vec::new(),
            out: 0,
            next: Vec::new(),
            next_ranks: Vec::new(),
            names: Vec::new(),
            follow: Vec::new(),
            blobs: Vec::new(),
            started: false,
            spent: false,
            work: 0,
        })
    }

    /// Takes a page of the refs' ids, in the order the refs are listed; true once every
    /// target is among the ids met, so the caller can stop reading refs. With no targets,
    /// true at once.
    ///
    /// # Errors
    ///
    /// [`WalkError::LateTips`] once [`Reach::step`] has been called, and
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if the ids cannot be held.
    pub fn tips(&mut self, page: &[ObjectId]) -> Result<bool, WalkError> {
        if self.started {
            return Err(WalkError::LateTips);
        }

        meet(
            &mut self.seen,
            &self.targets,
            &mut self.left,
            page,
            Some((&mut self.level, &mut self.ranks)),
        )?;
        self.count(page.len())?;

        Ok(self.left == 0)
    }

    /// What the walk needs next: at most `max_ids` ids to look up (at least one), to wait
    /// for answers, or nothing more.
    ///
    /// # Errors
    ///
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if the walk cannot hold its
    /// record of which ids are answered.
    pub fn step(&mut self, max_ids: usize) -> Result<Ask<'_>, WalkError> {
        let broken = WalkError::Invariant("a level handed out past its end");

        self.started = true;

        if self.finished() {
            return Ok(Ask::Done);
        }

        // The next level once this one is handed out and answered.
        while self.handed == self.level.len() {
            if self.out > 0 {
                return Ok(Ask::Wait);
            }

            if self.next.is_empty() {
                return Ok(Ask::Done);
            }

            std::mem::swap(&mut self.level, &mut self.next);
            std::mem::swap(&mut self.ranks, &mut self.next_ranks);
            self.next.clear();
            self.next_ranks.clear();
            self.answered.clear();
            self.handed = 0;
        }

        let rest = self.level.len().checked_sub(self.handed).ok_or(broken)?;
        let count = rest.min(max_ids.max(1));
        let start = self.handed;
        let end = start.checked_add(count).ok_or(broken)?;
        let words = end.div_ceil(64);

        if let Some(more) = words.checked_sub(self.answered.len()) {
            self.seen.budget().reserve(&mut self.answered, more)?;
            self.answered.resize(words, 0);
        }

        self.handed = end;
        self.out = self.out.checked_add(count).ok_or(broken)?;

        Ok(Ask::Look(self.level.get(start..end).ok_or(broken)?))
    }

    /// Takes the caller's answer for `id`, one the walk handed out. A body is read now: the
    /// ids it names that no level had go into the next level. [`Found::Spent`] stops the
    /// walk; once it is stopped or done, answers for ids it handed out are taken and not
    /// read.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unasked`] for an id not handed out, or answered already;
    /// [`WalkError::BadCommit`], [`WalkError::BadTree`] or [`WalkError::BadTag`] for a body
    /// that cannot be read; [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if what it
    /// names cannot be held.
    pub fn answer(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        self.mark_answered(id)?;
        self.count(1)?;

        if self.finished() {
            return Ok(());
        }

        match found {
            Found::Missing | Found::Whole(_) | Found::Unread(_) => Ok(()),
            Found::Spent => {
                self.spent = true;
                Ok(())
            }
            Found::Body(read, body) => self.read(id, read, body),
        }
    }

    /// Whether the walk has met `id`: a ref's id, or one an object it read names.
    pub fn reached(&self, id: &ObjectId) -> bool {
        self.seen.contains(id)
    }

    /// The work done: ids taken from the refs, answers taken and names read. It grows with
    /// the objects and the names in the graph, not with the paths through it.
    pub fn work(&self) -> u64 {
        self.work
    }

    /// Whether the walk has nothing more to do: its budget is spent, or, looking through
    /// history, every target is met.
    fn finished(&self) -> bool {
        match self.scope {
            Scope::History => self.spent || self.left == 0,
            Scope::Everything => self.spent,
        }
    }

    /// Records the answer for `id`, which must be handed out in this level and not answered.
    fn mark_answered(&mut self, id: ObjectId) -> Result<(), WalkError> {
        let unasked = WalkError::Unasked { id };
        let rank = self.seen.get(&id).ok_or(unasked)?;
        let at = self.ranks.binary_search(&rank).map_err(|_| unasked)?;

        if at >= self.handed {
            return Err(unasked);
        }

        let bit = 1u64 << (at % 64);
        let word = self
            .answered
            .get_mut(at / 64)
            .ok_or(WalkError::Invariant("an id handed out with no bit"))?;

        if *word & bit != 0 {
            return Err(unasked);
        }

        *word |= bit;
        self.out = self
            .out
            .checked_sub(1)
            .ok_or(WalkError::Invariant("more answers than ids out"))?;

        Ok(())
    }

    /// Reads the body of `id` and meets what it names.
    fn read(&mut self, id: ObjectId, read: Read, body: &[u8]) -> Result<(), WalkError> {
        names::names(
            id,
            read,
            body,
            self.scope,
            &mut self.names,
            self.seen.budget(),
        )?;
        self.count(self.names.len())?;
        self.follow.clear();
        self.blobs.clear();
        self.seen
            .budget()
            .reserve(&mut self.follow, self.names.len())?;

        for name in &self.names {
            match (self.scope, name.kind) {
                // Looking through history, a tag's object is asked for whatever its type, as
                // the TypeScript asks.
                (Scope::History, _)
                | (Scope::Everything, ObjectType::Commit | ObjectType::Tree | ObjectType::Tag) => {
                    self.follow.push(name.id)
                }
                (Scope::Everything, ObjectType::Blob) => {
                    self.seen.budget().reserve(&mut self.blobs, 1)?;
                    self.blobs.push(name.id);
                }
            }
        }

        meet(
            &mut self.seen,
            &self.targets,
            &mut self.left,
            &self.follow,
            Some((&mut self.next, &mut self.next_ranks)),
        )?;
        meet(
            &mut self.seen,
            &self.targets,
            &mut self.left,
            &self.blobs,
            None,
        )
    }

    fn count(&mut self, n: usize) -> Result<(), WalkError> {
        // One for each id or name handled: no walk handles 2^64.
        self.work = u64::try_from(n)
            .ok()
            .and_then(|n| self.work.checked_add(n))
            .ok_or(WalkError::Invariant("work past a u64"))?;

        Ok(())
    }
}

/// Meets `ids`: adds those `seen` lacks to it, counts the targets among them, and puts them
/// with their numbers on `queue`, if one is given, in the order met.
fn meet(
    seen: &mut IdMap,
    targets: &[ObjectId],
    left: &mut usize,
    ids: &[ObjectId],
    queue: Option<(&mut Vec<ObjectId>, &mut Vec<u32>)>,
) -> Result<(), WalkError> {
    let broken = WalkError::Invariant("a number past a u32");
    let mut queue = queue;

    // Room for all of them before any is added, so a refusal leaves the queue whole.
    if let Some((ids_out, ranks_out)) = &mut queue {
        seen.budget().reserve(ids_out, ids.len())?;
        seen.budget().reserve(ranks_out, ids.len())?;
    }

    let first = u32::try_from(seen.len()).map_err(|_| broken)?;
    let fresh = seen.insert(ids)?;

    for id in fresh {
        if targets.binary_search(id).is_ok() {
            *left = left
                .checked_sub(1)
                .ok_or(WalkError::Invariant("a target met twice"))?;
        }
    }

    if let Some((ids_out, ranks_out)) = queue {
        let mut rank = first;

        ids_out.extend_from_slice(fresh);

        for _ in fresh {
            ranks_out.push(rank);
            // At most the map's length, which fits a u32.
            rank = rank.checked_add(1).ok_or(broken)?;
        }
    }

    Ok(())
}
