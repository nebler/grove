use super::names::{self, How, Name};
use super::{Ask, Budget, Found, IdMap, Limits, Read, Scope, WalkError, idmap};
use crate::object::{ObjectId, ObjectType};

pub struct Reach {
    goal: Goal,
    phase: Phase,
    seen: IdMap,
    marks: Marks,
    level: Vec<ObjectId>,
    ranks: Vec<u32>,
    handed: usize,
    unanswered: usize,
    next: Vec<ObjectId>,
    next_ranks: Vec<u32>,
    names: Vec<Name>,
    follow: Vec<ObjectId>,
    meet: Vec<ObjectId>,
    work: u64,
}

enum Goal {
    Targets { sorted: Vec<ObjectId>, unmet: usize },
    Everything,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Tips,
    Walking,
    Spent,
    Done,
    Broken,
}

enum Next {
    Look { start: usize, end: usize },
    Wait,
    Done,
}

impl Reach {
    pub fn history(targets: &[ObjectId], limits: Limits) -> Result<Self, WalkError> {
        let mut seen = IdMap::new(limits);
        let mut sorted = Vec::new();

        seen.budget().reserve_exact(&mut sorted, targets.len())?;
        sorted.extend_from_slice(targets);
        sorted.sort_unstable();
        sorted.dedup();

        Ok(Self::toward(
            Goal::Targets {
                unmet: sorted.len(),
                sorted,
            },
            seen,
        ))
    }

    pub fn everything(limits: Limits) -> Self {
        Self::toward(Goal::Everything, IdMap::new(limits))
    }

    fn toward(goal: Goal, seen: IdMap) -> Self {
        Self {
            goal,
            phase: Phase::Tips,
            seen,
            marks: Marks(Vec::new()),
            level: Vec::new(),
            ranks: Vec::new(),
            handed: 0,
            unanswered: 0,
            next: Vec::new(),
            next_ranks: Vec::new(),
            names: Vec::new(),
            follow: Vec::new(),
            meet: Vec::new(),
            work: 0,
        }
    }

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

    fn all_met(&self) -> bool {
        match self.goal {
            Goal::Targets { unmet, .. } => unmet == 0,
            Goal::Everything => false,
        }
    }

    pub fn tips(&mut self, page: &[ObjectId]) -> Result<bool, WalkError> {
        let taken = match self.phase {
            Phase::Tips => self.take_tips(page),
            Phase::Done if self.scope() == Scope::Everything => {
                self.level.clear();
                self.ranks.clear();
                self.handed = 0;
                self.phase = Phase::Tips;
                self.take_tips(page)
            }
            Phase::Walking | Phase::Spent | Phase::Done => Err(WalkError::LateTips),
            Phase::Broken => return Err(WalkError::Broken),
        };

        self.broken_by(taken)?;

        Ok(self.all_met())
    }

    pub fn step(&mut self, max_ids: usize) -> Result<Ask<'_>, WalkError> {
        let next = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Tips | Phase::Walking | Phase::Spent | Phase::Done => self.advance(max_ids),
        };

        match self.broken_by(next)? {
            Next::Wait => Ok(Ask::Wait),
            Next::Done => Ok(Ask::Done),
            Next::Look { start, end } => {
                if let Some(ids) = self.level.get(start..end) {
                    return Ok(Ask::Look(ids));
                }

                self.phase = Phase::Broken;

                Err(WalkError::Invariant("a level handed out past its end"))
            }
        }
    }

    pub fn answer(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        let taken = match self.phase {
            Phase::Broken => return Err(WalkError::Broken),
            Phase::Tips | Phase::Walking | Phase::Spent | Phase::Done => self.take(id, found),
        };

        self.broken_by(taken)
    }

    pub fn reached(&self, id: &ObjectId) -> Result<bool, WalkError> {
        self.check_finished()?;

        Ok(self.seen.contains(id))
    }

    pub fn ids(&self) -> Result<Ids<'_>, WalkError> {
        self.check_finished()?;

        Ok(Ids {
            ids: self.seen.iter(),
            marks: &self.marks,
        })
    }

    pub fn seen(&self, id: &ObjectId) -> Result<Option<Seen>, WalkError> {
        self.check_finished()?;

        Ok(self.seen.get(id).map(|rank| self.marks.seen(rank)))
    }

    pub fn check_unbroken(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Broken => Err(WalkError::Broken),
            Phase::Tips | Phase::Walking | Phase::Spent | Phase::Done => Ok(()),
        }
    }

    pub fn check_finished(&self) -> Result<(), WalkError> {
        match self.phase {
            Phase::Done => Ok(()),
            Phase::Broken => Err(WalkError::Broken),
            Phase::Tips | Phase::Walking | Phase::Spent => Err(WalkError::Unfinished),
        }
    }

    pub fn work(&self) -> u64 {
        self.work
    }

    pub(super) fn scope(&self) -> Scope {
        match self.goal {
            Goal::Targets { .. } => Scope::History,
            Goal::Everything => Scope::Everything,
        }
    }

    pub fn bytes(&self) -> usize {
        self.seen.bytes()
    }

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
            &mut self.goal,
            page,
            Some((&mut self.level, &mut self.ranks)),
        )?;
        self.count(page.len())
    }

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
                if self.handed == 0 && self.all_met() {
                    self.phase = Phase::Done;
                    return Ok(Next::Done);
                }

                break;
            }

            if self.unanswered > 0 {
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
        self.unanswered = self.unanswered.checked_add(count).ok_or(broken)?;

        Ok(Next::Look { start, end })
    }

    fn take(&mut self, id: ObjectId, found: Found<'_>) -> Result<(), WalkError> {
        self.mark_answered(id)?;
        self.count(1)?;

        match (self.scope(), found) {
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
            Found::Body(..) if self.all_met() => Ok(()),
            Found::Body(read, body) => self.read(id, read, body),
        }
    }

    fn mark_answered(&mut self, id: ObjectId) -> Result<(), WalkError> {
        let unasked = WalkError::Unasked { id };
        let rank = self.seen.get(&id).ok_or(unasked)?;

        match self.marks.get(rank)? {
            Mark::Out => self.marks.set(rank, Mark::Answered)?,
            Mark::Met | Mark::Queued | Mark::Answered => return Err(unasked),
        }

        self.unanswered = self
            .unanswered
            .checked_sub(1)
            .ok_or(WalkError::Invariant("more answers than ids out"))?;

        Ok(())
    }

    fn read(&mut self, id: ObjectId, read: Read, body: &[u8]) -> Result<(), WalkError> {
        names::names(
            id,
            read,
            body,
            self.scope(),
            &mut self.names,
            self.seen.budget(),
        )?;
        self.count(self.names.len())?;
        self.follow.clear();
        self.meet.clear();
        let follow = self
            .names
            .iter()
            .filter(|name| name.how == How::Ask)
            .count();
        let met = self
            .names
            .len()
            .checked_sub(follow)
            .ok_or(WalkError::Invariant("more links to follow than names"))?;
        self.seen.budget().reserve(&mut self.follow, follow)?;
        self.seen.budget().reserve(&mut self.meet, met)?;

        for name in &self.names {
            match name.how {
                How::Ask => self.follow.push(name.id),
                How::Meet => self.meet.push(name.id),
            }
        }

        meet(
            &mut self.seen,
            &mut self.marks,
            &mut self.goal,
            &self.follow,
            Some((&mut self.next, &mut self.next_ranks)),
        )?;
        meet(
            &mut self.seen,
            &mut self.marks,
            &mut self.goal,
            &self.meet,
            None,
        )
    }

    pub(super) fn count(&mut self, n: usize) -> Result<(), WalkError> {
        self.work = u64::try_from(n)
            .ok()
            .and_then(|n| self.work.checked_add(n))
            .ok_or(WalkError::Invariant("work past a u64"))?;

        Ok(())
    }
}

fn meet(
    seen: &mut IdMap,
    marks: &mut Marks,
    goal: &mut Goal,
    ids: &[ObjectId],
    queue: Option<(&mut Vec<ObjectId>, &mut Vec<u32>)>,
) -> Result<(), WalkError> {
    let mut queue = queue;

    if let Some((ids_out, ranks_out)) = &mut queue {
        seen.budget().reserve(ids_out, ids.len())?;
        seen.budget().reserve(ranks_out, ids.len())?;
    }

    let fresh = seen.insert(ids)?;

    match goal {
        Goal::Targets { sorted, unmet } => {
            for id in fresh {
                if sorted.binary_search(id).is_ok() {
                    *unmet = unmet
                        .checked_sub(1)
                        .ok_or(WalkError::Invariant("a target met twice"))?;
                }
            }
        }
        Goal::Everything => {}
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seen {
    Asked,
    Met,
}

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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Mark {
    Met,
    Queued,
    Out,
    Answered,
}

struct Marks(Vec<u64>);

impl Marks {
    const BITS: usize = 2;
    const MASK: u64 = 0b11;
    const PER_WORD: usize = 64 / Self::BITS;

    fn grow(&mut self, budget: &mut Budget, len: usize) -> Result<(), WalkError> {
        let words = len.div_ceil(Self::PER_WORD);

        if let Some(more) = words.checked_sub(self.0.len()).filter(|&m| m > 0) {
            budget.reserve(&mut self.0, more)?;
            self.0.resize(words, 0);
        }

        Ok(())
    }

    fn place(rank: u32) -> Result<(usize, u32), WalkError> {
        let broken = WalkError::Invariant("a rank past a usize");
        let rank = usize::try_from(rank).map_err(|_| broken)?;
        let shift = (rank % Self::PER_WORD)
            .checked_mul(Self::BITS)
            .and_then(|s| u32::try_from(s).ok())
            .ok_or(broken)?;

        Ok((rank / Self::PER_WORD, shift))
    }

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
            & Self::MASK;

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

        *word = (*word & !(Self::MASK << shift)) | (bits << shift);

        Ok(())
    }
}
