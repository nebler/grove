//! Which ids the refs reach: a breadth-first walk down from the refs' ids, a level at a time.
//!
//! The refs come first, a page at a time ([`Reach::tips`]): they are the first level. Each
//! level is handed out in the order its ids were queued, `max_ids` at a time, and the next
//! level is the ids the answers name to be followed that no level had, in the order the
//! answers came and the objects name them. A level is handed out whole before the next
//! starts, however many ids a step may take. Each id is handed out once at most.
//!
//! A name to be followed is a ref, a commit's tree or parent, a tag's object or a tree's
//! directory; a tree's file or link is only met. An id first met as a file and then named to
//! be followed (a directory of another tree, a commit's tree, a tag's object) is queued then,
//! and handed out: whatever it is, what is below it is reached.
//!
//! In [`Scope::History`] it replaces `reached` in `packages/store/src/select.ts`, and asks for
//! what that asks for, in the same batches and order, and stops where it stops, if the driver
//! does as the TypeScript does:
//!
//! - With no targets it reads no ref (the TypeScript returns before it reads one):
//!   `tips(&[])` returns true, and [`Reach::step`] is then done.
//! - It reads pages of refs until [`Reach::tips`] says every target is among them.
//! - It calls `step` with `max_ids` = 400 (`READ_BATCH`): what one step hands out is one of
//!   the TypeScript's `chunks(frontier, READ_BATCH)`. It looks the ids up as
//!   `lookUpCommitsAndTags` does (commits and tags only), and charges the rows found to the
//!   meter's `reach` in the order the query returned them, as `findIndex` does, up to the
//!   first that does not fit.
//! - It answers the rows charged with their bodies, in the order `d.objects` yields them,
//!   which is the order the next level is made in. That is the query's order: `#objects`
//!   (`packages/store/src/db.ts`) yields first the rows that came with their compressed body,
//!   but `lookUpCommitsAndTags` brings none (`NULL AS zh`), so it yields the rows as given, a
//!   run at a time, and leaves out one gone since the lookup (answered [`Found::Missing`]).
//! - Where a charge failed, it answers that row [`Found::Spent`] after the last body, since
//!   an answer after it is taken and not read; it charges nothing more and need answer
//!   nothing more: the next `step` is [`Ask::Done`], and what was not met is not reached, as
//!   the TypeScript counts it. Otherwise it answers the ids the query did not return (a tree,
//!   a blob, or nothing) [`Found::Missing`]; as they name nothing, where they go among the
//!   answers changes nothing, so long as all come before the next `step`.
//!
//! Once every target is met the level being handed out is still handed out to its end, as
//! the TypeScript's loop over a level's batches goes on to its end before it looks at what is
//! left: the meter is shared by a fetch's two walks (`have`, then `send`), so the second walk
//! must find the same `reach` left as it does in the TypeScript. Its answers are taken and
//! not read. Then the walk is done.
//!
//! Where it differs from select.ts, it refuses: a tag whose `object` and `type` lines cannot
//! be read is [`WalkError::BadTag`], where the TypeScript's `tagTarget` gives nothing and it
//! passes over the tag; and a parent line that is not an id in hex is
//! [`WalkError::BadCommit`], where `parseCommit` takes its text for an id no object has. Both
//! in [`Scope::History`] too, and both only on stored data a push would have refused. And it
//! reads a parent or a tag's object in uppercase hex, as git does, where the TypeScript takes
//! the text for an id no object has: also only on stored data a push would have refused.
//!
//! In [`Scope::Everything`] it replaces `reachable` in `packages/store/src/gc.ts`, which
//! decides what garbage collection deletes: so it never ends [`Ask::Done`] having met less
//! than is reachable, with one case left to gc itself. It goes on to the end whatever the
//! targets, asks for no blob a tree names (it meets it without a lookup) and asks for a
//! tag's object whatever type the tag says. The case left: an id that trees name only as a
//! file is never read, so if the object stored under it is a tree, a commit or a tag (which
//! a push refuses, so only old stored data can hold it), what is below it is not met. The
//! walk says which ids those are ([`Seen::Met`], from [`Reach::seen`] and [`Reach::ids`]),
//! and gc, which pages through the stored objects with their types, must check each stored
//! object that was only met before it deletes anything, and delete nothing if one is not a
//! blob: [`Reach::mark`] (in `mark.rs`) is that check, and the verdict on each object.
//!
//! Where it differs from gc.ts, it reaches more or refuses. An id first met as a file is
//! asked for when something later names it to be followed, where `reachable` has it in
//! `seen` already and never reads it. A directory is told by its mode's type bits
//! (`040000`, `40755`), where `pointsAt` follows the string `40000` alone and keeps the
//! others as files. A missing object a ref or a body names counts as reached. And a tag
//! that cannot be read, a parent line that is not hex and a commit with no tree line are
//! errors, where `pointsAt` passes over them: a walk that fails deletes nothing.
//!
//! Its answers over everything are a body, [`Found::Unread`] of a blob, or
//! [`Found::Missing`]: an object the caller does not have, which is reached and names nothing, as the TypeScript
//! passes over an id its lookup does not return (a store missing an object a ref reaches is
//! broken already, and deleting less is the safe side). Any other answer would stop the walk
//! below an object that is there, and is refused.
//!
//! An id counts as reached once something names it, whether or not the caller has it: a ref
//! at a missing object reaches it, and nothing below it.
//!
//! Any error of [`Reach::tips`], [`Reach::step`] or [`Reach::answer`] breaks the walk for
//! good: every later call is refused with [`WalkError::Broken`], and [`Reach::reached`]
//! answers only once the walk is done and was never broken, so no driver reads a set of ids
//! out of a walk that did not finish. Asking what it reached too soon
//! ([`WalkError::Unfinished`]) changes nothing: the walk goes on.

use super::names::{self, How, Name};
use super::{Ask, Budget, Found, IdMap, Limits, Read, Scope, WalkError, idmap};
use crate::object::{ObjectId, ObjectType};

/// A walk down from the refs, to find which of some targets they reach, or to meet
/// everything they reach. It owns everything it holds; bodies handed in are read during the
/// call and not kept.
pub struct Reach {
    scope: Scope,
    phase: Phase,
    /// Every id met, with the order it was met in: its rank, by which `marks` keeps what
    /// was done with it.
    seen: IdMap,
    /// Where each id met stands, by rank.
    marks: Marks,
    /// The ids asked about, sorted, each once.
    targets: Vec<ObjectId>,
    /// How many of `targets` are not met yet.
    left: usize,
    /// The level being handed out, in the order its ids were queued, and the rank of each.
    /// An id first met as a file and then named to be followed has a rank below those met
    /// before it was queued, so the ranks are not in order.
    level: Vec<ObjectId>,
    ranks: Vec<u32>,
    /// How many of `level` have been handed out.
    handed: usize,
    /// Handed out and not answered yet.
    out: usize,
    /// The level after this one, as the answers make it.
    next: Vec<ObjectId>,
    next_ranks: Vec<u32>,
    /// What the last body named, split into what the walk asks for and what it only meets.
    names: Vec<Name>,
    follow: Vec<ObjectId>,
    meet: Vec<ObjectId>,
    work: u64,
}

/// Where a walk is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// Taking refs: no step yet.
    Tips,
    /// Handing out ids and reading answers.
    Walking,
    /// The caller's budget ran out: answers are taken and not read, and the next step ends it.
    Spent,
    /// A step said [`Ask::Done`]: what was met is what was reached.
    Done,
    /// A call failed: nothing more is done, and nothing is said of what was reached.
    Broken,
}

/// What a step hands out, before it is borrowed from the level.
enum Next {
    Look(usize, usize),
    Wait,
    Done,
}

impl Reach {
    /// A walk that looks for `targets` (any number of times each) in `scope`, holding
    /// between calls at most `limits.max_bytes` bytes of its own (see [`Limits`]).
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
            phase: Phase::Tips,
            seen,
            marks: Marks(Vec::new()),
            left: sorted.len(),
            targets: sorted,
            level: Vec::new(),
            ranks: Vec::new(),
            handed: 0,
            out: 0,
            next: Vec::new(),
            next_ranks: Vec::new(),
            names: Vec::new(),
            follow: Vec::new(),
            meet: Vec::new(),
            work: 0,
        })
    }

    /// [`Reach::new`]'s refusal of `count` targets by their count alone, before they are read:
    /// [`WalkError::TooLarge`] where holding them would take a walk with `limits` past its
    /// limit. For a binding that must copy the targets in before the walk can see them, so that
    /// it refuses as [`Reach::new`] does, and copies nothing, whatever their count.
    ///
    /// # Errors
    ///
    /// [`WalkError::TooLarge`], as [`Reach::new`] gives it for that many targets.
    pub fn check_targets(count: usize, limits: Limits) -> Result<(), WalkError> {
        let fits = count
            .checked_mul(size_of::<ObjectId>())
            .is_some_and(|bytes| bytes <= limits.max_bytes);

        if fits {
            Ok(())
        } else {
            Err(WalkError::TooLarge {
                max: limits.max_bytes,
            })
        }
    }

    /// Whether a driver need read no more refs: in [`Scope::History`], once every target is
    /// among the ids met (with no targets, before the first page). Never in
    /// [`Scope::Everything`]: everything every ref reaches is kept, so every ref is read.
    fn all_met(&self) -> bool {
        match self.scope {
            Scope::History => self.left == 0,
            Scope::Everything => false,
        }
    }

    /// Takes a page of the refs' ids, in the order the refs are listed. True where the driver
    /// may stop reading refs: in [`Scope::History`], once every target is among the ids met,
    /// and with no targets at once, so a driver with none need read no ref (it may call this
    /// with an empty page, or skip the refs). Never in [`Scope::Everything`], whatever the
    /// targets: everything every ref reaches is kept, so a driver reads every page.
    ///
    /// # Errors
    ///
    /// [`WalkError::LateTips`] once [`Reach::step`] has been called, and
    /// [`WalkError::TooLarge`] or [`WalkError::OutOfMemory`] if the ids cannot be held. Any
    /// error breaks the walk.
    pub fn tips(&mut self, page: &[ObjectId]) -> Result<bool, WalkError> {
        let taken = match self.phase {
            Phase::Tips => self.take_tips(page),
            Phase::Walking | Phase::Spent | Phase::Done => Err(WalkError::LateTips),
            Phase::Broken => return Err(WalkError::Broken),
        };

        self.broken_by(taken)?;

        Ok(self.all_met())
    }

    /// What the walk needs next: at most `max_ids` ids to look up (at least one), to wait
    /// for answers, or nothing more.
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error; [`WalkError::TooLarge`] or
    /// [`WalkError::OutOfMemory`] if the walk cannot hold its record of which ids are
    /// answered, which breaks it.
    pub fn step(&mut self, max_ids: usize) -> Result<Ask<'_>, WalkError> {
        let next = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Tips | Phase::Walking | Phase::Spent | Phase::Done => self.advance(max_ids),
        };

        match self.broken_by(next)? {
            Next::Wait => Ok(Ask::Wait),
            Next::Done => Ok(Ask::Done),
            Next::Look(start, end) => {
                if let Some(ids) = self.level.get(start..end) {
                    return Ok(Ask::Look(ids));
                }

                self.phase = Phase::Broken;

                Err(WalkError::Invariant("a level handed out past its end"))
            }
        }
    }

    /// Takes the caller's answer for `id`, one the walk handed out. A body is read now: the
    /// ids it names that no level had go into the next level. In [`Scope::History`],
    /// [`Found::Spent`] stops the walk; once it is stopped, or every target is met, answers
    /// for ids it handed out are taken and not read.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unasked`] for an id not handed out, or answered already;
    /// [`WalkError::Partial`] in [`Scope::Everything`] for an answer that is not a body, a
    /// blob or an absence; [`WalkError::BadCommit`], [`WalkError::BadTree`] or
    /// [`WalkError::BadTag`] for a body that cannot be read; [`WalkError::TooLarge`] or
    /// [`WalkError::OutOfMemory`] if what it names cannot be held. Any of them breaks the
    /// walk, and after one every answer is [`WalkError::Broken`].
    pub fn answer(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        let taken = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Tips | Phase::Walking | Phase::Spent | Phase::Done => self.take(id, found),
        };

        self.broken_by(taken)
    }

    /// Whether the walk reached `id`: a ref's id, or one an object it read names.
    ///
    /// # Errors
    ///
    /// [`WalkError::Unfinished`] before a step has said [`Ask::Done`], and
    /// [`WalkError::Broken`] after an error: a walk that did not finish says nothing of what
    /// it reached, so a driver cannot take what it met so far for all there is.
    pub fn reached(&self, id: &ObjectId) -> Result<bool, WalkError> {
        self.check_finished()?;

        Ok(self.seen.contains(id))
    }

    /// Every id the walk reached, in the order of the ids, each with whether it was handed
    /// out to be looked up or only met. For gc, which pages through the stored objects in
    /// the same order beside it: an id only met ([`Seen::Met`]) was never read, so where
    /// one is stored as a commit, a tree or a tag (a tree that names it as a file, of an
    /// object that is a tree, as only stored data a push would have refused can hold),
    /// what is below it may not have been reached, and gc must delete nothing.
    ///
    /// # Errors
    ///
    /// As [`Reach::reached`]: [`WalkError::Unfinished`] before a step has said
    /// [`Ask::Done`], and [`WalkError::Broken`] after an error.
    pub fn ids(&self) -> Result<Ids<'_>, WalkError> {
        self.check_finished()?;

        Ok(Ids {
            ids: self.seen.iter(),
            marks: &self.marks,
        })
    }

    /// How the walk reached `id`: handed out to be looked up, only met, or not at all
    /// (`None`). What [`Reach::ids`] says of each id, for one id: for a caller that pages
    /// through the stored objects and cannot keep an iterator that borrows the walk between
    /// its pages, as a binding's host cannot.
    ///
    /// # Errors
    ///
    /// As [`Reach::reached`]: [`WalkError::Unfinished`] before a step has said
    /// [`Ask::Done`], and [`WalkError::Broken`] after an error.
    pub fn seen(&self, id: &ObjectId) -> Result<Option<Seen>, WalkError> {
        self.check_finished()?;

        Ok(self.seen.get(id).map(|rank| self.marks.seen(rank)))
    }

    /// That the walk never broke: for a binding, which refuses a call on a broken walk before
    /// it reads what it was handed, though that be nothing the walk would be given (an empty
    /// batch of answers).
    ///
    /// # Errors
    ///
    /// [`WalkError::Broken`] after an error.
    pub fn check_unbroken(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Broken => Err(WalkError::Broken),
            Phase::Tips | Phase::Walking | Phase::Spent | Phase::Done => Ok(()),
        }
    }

    /// That the walk is done and never broke: only then does it say what it reached. For a
    /// binding asked what it reached of no ids, so that it answers as for some.
    ///
    /// # Errors
    ///
    /// As [`Reach::reached`]: [`WalkError::Unfinished`] before a step has said
    /// [`Ask::Done`], and [`WalkError::Broken`] after an error.
    pub fn check_finished(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Done => Ok(()),
            Phase::Broken => Err(WalkError::Broken),
            Phase::Tips | Phase::Walking | Phase::Spent => Err(WalkError::Unfinished),
        }
    }

    /// The work done: ids taken from the refs, answers taken and names read, and gc's verdicts
    /// given ([`Reach::mark`]). It grows with the objects and the names in the graph, not with
    /// the paths through it.
    pub fn work(&self) -> u64 {
        self.work
    }

    /// Which objects the walk goes through.
    pub(super) fn scope(&self) -> Scope {
        self.scope
    }

    /// The bytes the walk holds, as counted against its limit: its ids, its levels and its
    /// scratch space. For a binding to tell its host's collector.
    pub fn bytes(&self) -> usize {
        self.seen.bytes()
    }

    /// Breaks the walk if `r` is an error, and returns it.
    fn broken_by<T>(&mut self, r: Result<T, WalkError>) -> Result<T, WalkError> {
        if r.is_err() {
            self.phase = Phase::Broken;
        }

        r
    }

    fn take_tips(&mut self, page: &[ObjectId]) -> Result<(), WalkError> {
        meet(
            &mut self.seen,
            &mut self.marks,
            &self.targets,
            &mut self.left,
            page,
            Some((&mut self.level, &mut self.ranks)),
        )?;
        self.count(page.len())
    }

    /// The step's work, with what it hands out as a range of the level.
    fn advance(&mut self, max_ids: usize) -> Result<Next, WalkError> {
        let broken = WalkError::Invariant("a level handed out past its end");

        match self.phase {
            Phase::Tips | Phase::Walking => self.phase = Phase::Walking,
            Phase::Spent | Phase::Done | Phase::Broken => {
                self.phase = Phase::Done;
                return Ok(Next::Done);
            }
        }

        loop {
            if self.handed < self.level.len() {
                // A level is begun only while a target is left to find, as the TypeScript's
                // `while` looks at what is left only between levels.
                if self.handed == 0 && self.all_met() {
                    self.phase = Phase::Done;
                    return Ok(Next::Done);
                }

                break;
            }

            if self.out > 0 {
                return Ok(Next::Wait);
            }

            if self.next.is_empty() {
                self.phase = Phase::Done;
                return Ok(Next::Done);
            }

            std::mem::swap(&mut self.level, &mut self.next);
            std::mem::swap(&mut self.ranks, &mut self.next_ranks);
            self.next.clear();
            self.next_ranks.clear();
            self.handed = 0;
        }

        let rest = self.level.len().checked_sub(self.handed).ok_or(broken)?;
        let count = rest.min(max_ids.max(1));
        let start = self.handed;
        let end = start.checked_add(count).ok_or(broken)?;

        for &rank in self.ranks.get(start..end).ok_or(broken)? {
            match self.marks.get(rank)? {
                Mark::Queued => self.marks.set(rank, Mark::Out)?,
                Mark::Met | Mark::Out | Mark::Answered => {
                    return Err(WalkError::Invariant("an id handed out that was not queued"));
                }
            }
        }

        self.handed = end;
        self.out = self.out.checked_add(count).ok_or(broken)?;

        Ok(Next::Look(start, end))
    }

    /// The answer's work.
    fn take(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        self.mark_answered(id)?;
        self.count(1)?;

        // Over everything, an answer that stops below an object that is there would leave
        // what is under it unmet, and gc would delete it.
        match (self.scope, found) {
            (
                Scope::Everything,
                Found::Spent
                | Found::Whole(_)
                | Found::Unread(ObjectType::Commit | ObjectType::Tree | ObjectType::Tag),
            ) => return Err(WalkError::Partial { id }),
            (
                Scope::Everything,
                Found::Missing | Found::Unread(ObjectType::Blob) | Found::Body(..),
            )
            | (
                Scope::History,
                Found::Missing
                | Found::Whole(_)
                | Found::Unread(_)
                | Found::Spent
                | Found::Body(..),
            ) => {}
        }

        // Once spent or done, the answers still out are taken unread.
        match self.phase {
            Phase::Walking => {}
            Phase::Tips | Phase::Spent | Phase::Done | Phase::Broken => return Ok(()),
        }

        match found {
            Found::Missing | Found::Whole(_) | Found::Unread(_) => Ok(()),
            Found::Spent => {
                self.phase = Phase::Spent;
                Ok(())
            }
            // Every target met, in history: the rest of the level is handed out and taken,
            // and not read.
            Found::Body(..) if self.all_met() => Ok(()),
            Found::Body(read, body) => self.read(id, read, body),
        }
    }

    /// Records the answer for `id`, which must be handed out and not answered.
    fn mark_answered(&mut self, id: ObjectId) -> Result<(), WalkError> {
        let unasked = WalkError::Unasked { id };
        let rank = self.seen.get(&id).ok_or(unasked)?;

        match self.marks.get(rank)? {
            Mark::Out => self.marks.set(rank, Mark::Answered)?,
            Mark::Met | Mark::Queued | Mark::Answered => return Err(unasked),
        }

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
        self.meet.clear();
        self.seen
            .budget()
            .reserve(&mut self.follow, self.names.len())?;

        for name in &self.names {
            match name.how {
                How::Ask => self.follow.push(name.id),
                How::Meet => {
                    self.seen.budget().reserve(&mut self.meet, 1)?;
                    self.meet.push(name.id);
                }
            }
        }

        meet(
            &mut self.seen,
            &mut self.marks,
            &self.targets,
            &mut self.left,
            &self.follow,
            Some((&mut self.next, &mut self.next_ranks)),
        )?;
        meet(
            &mut self.seen,
            &mut self.marks,
            &self.targets,
            &mut self.left,
            &self.meet,
            None,
        )
    }

    pub(super) fn count(&mut self, n: usize) -> Result<(), WalkError> {
        // One for each id or name handled: no walk handles 2^64.
        self.work = u64::try_from(n)
            .ok()
            .and_then(|n| self.work.checked_add(n))
            .ok_or(WalkError::Invariant("work past a u64"))?;

        Ok(())
    }
}

/// Meets `ids`: adds those `seen` lacks to it and counts the targets among them. With a
/// queue, the ids are to be followed: each not yet queued, whether new or so far only met (as
/// a file), is put on it with its rank, in the order of `ids`, once.
fn meet(
    seen: &mut IdMap,
    marks: &mut Marks,
    targets: &[ObjectId],
    left: &mut usize,
    ids: &[ObjectId],
    queue: Option<(&mut Vec<ObjectId>, &mut Vec<u32>)>,
) -> Result<(), WalkError> {
    let mut queue = queue;

    // Room for all of them before any is added, so a refusal leaves the queue whole.
    if let Some((ids_out, ranks_out)) = &mut queue {
        seen.budget().reserve(ids_out, ids.len())?;
        seen.budget().reserve(ranks_out, ids.len())?;
    }

    for id in seen.insert(ids)? {
        if targets.binary_search(id).is_ok() {
            *left = left
                .checked_sub(1)
                .ok_or(WalkError::Invariant("a target met twice"))?;
        }
    }

    let len = seen.len();

    marks.grow(seen.budget(), len)?;

    let Some((ids_out, ranks_out)) = queue else {
        return Ok(());
    };

    for id in ids {
        let rank = seen
            .get(id)
            .ok_or(WalkError::Invariant("an id met and not held"))?;

        match marks.get(rank)? {
            Mark::Met => {
                marks.set(rank, Mark::Queued)?;
                ids_out.push(*id);
                ranks_out.push(rank);
            }
            Mark::Queued | Mark::Out | Mark::Answered => {}
        }
    }

    Ok(())
}

/// How a walk reached an id.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seen {
    /// Handed out to be looked up: named by a ref, or by an object as one to follow. In
    /// [`Scope::History`], once the caller's budget ran out, perhaps not answered.
    Asked,
    /// Only met: named by a tree as a file or a link, and never as one to follow, so never
    /// looked up or read. In [`Scope::History`], also an id queued and not handed out
    /// before the walk stopped.
    Met,
}

/// The ids a finished walk reached, in the order of the ids, each with how: a merge of the
/// walk's runs, which borrows the walk (`'a`). It allocates nothing.
pub struct Ids<'a> {
    ids: idmap::Iter<'a>,
    marks: &'a Marks,
}

impl Iterator for Ids<'_> {
    type Item = (ObjectId, Seen);

    fn next(&mut self) -> Option<(ObjectId, Seen)> {
        let (id, rank) = self.ids.next()?;

        Some((id, self.marks.seen(rank)))
    }
}

/// Where an id met stands. Ids not handed out yet keep their place: an id first met as a file
/// is queued when something names it to be followed, and handed out once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mark {
    /// Met, not queued: a file, so far.
    Met,
    /// On a level, not handed out yet.
    Queued,
    /// Handed out, not answered.
    Out,
    /// Handed out and answered.
    Answered,
}

/// Two bits for each rank: what has been done with the id of that rank. Ranks are dense, so
/// this takes a quarter of a byte an id.
struct Marks(Vec<u64>);

impl Marks {
    const PER_WORD: usize = 32;

    /// Room and a mark ([`Mark::Met`]) for every rank below `len`.
    fn grow(&mut self, budget: &mut Budget, len: usize) -> Result<(), WalkError> {
        let words = len.div_ceil(Self::PER_WORD);

        if let Some(more) = words.checked_sub(self.0.len()).filter(|&m| m > 0) {
            budget.reserve(&mut self.0, more)?;
            self.0.resize(words, 0);
        }

        Ok(())
    }

    /// The word and the shift of `rank`'s mark.
    fn place(rank: u32) -> Result<(usize, u32), WalkError> {
        let broken = WalkError::Invariant("a rank past a usize");
        let rank = usize::try_from(rank).map_err(|_| broken)?;
        // Below 64, two bits a mark.
        let shift = (rank % Self::PER_WORD)
            .checked_mul(2)
            .and_then(|s| u32::try_from(s).ok())
            .ok_or(broken)?;

        Ok((rank / Self::PER_WORD, shift))
    }

    /// Whether the id of `rank` was handed out or only met. Every rank has its mark once the
    /// walk is done (a walk that could not hold one broke). Were one missing, `Met` is the
    /// side that makes gc delete nothing.
    fn seen(&self, rank: u32) -> Seen {
        match self.get(rank) {
            Ok(Mark::Out | Mark::Answered) => Seen::Asked,
            Ok(Mark::Met | Mark::Queued) | Err(_) => Seen::Met,
        }
    }

    fn get(&self, rank: u32) -> Result<Mark, WalkError> {
        let (word, shift) = Self::place(rank)?;
        let bits = self
            .0
            .get(word)
            .ok_or(WalkError::Invariant("a rank with no mark"))?
            .checked_shr(shift)
            .unwrap_or(0)
            & 0b11;

        Ok(match bits {
            0 => Mark::Met,
            1 => Mark::Queued,
            2 => Mark::Out,
            _ => Mark::Answered,
        })
    }

    fn set(&mut self, rank: u32, mark: Mark) -> Result<(), WalkError> {
        let (word, shift) = Self::place(rank)?;
        let bits: u64 = match mark {
            Mark::Met => 0,
            Mark::Queued => 1,
            Mark::Out => 2,
            Mark::Answered => 3,
        };
        let word = self
            .0
            .get_mut(word)
            .ok_or(WalkError::Invariant("a rank with no mark"))?;

        *word = (*word & !(0b11u64 << shift)) | (bits << shift);

        Ok(())
    }
}
